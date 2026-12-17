"""Shared helpers for session router modules.

Contains dependency injection (session/auth), common helper functions,
and shared constants used across session_core, lamp, zone, and
calculation routers.
"""

import os
import re
import asyncio
import logging
from contextlib import contextmanager, asynccontextmanager

from fastapi import HTTPException, UploadFile, Header, Depends
from typing import Optional, Dict, Any, Annotated

from guv_calcs import WHOLE_ROOM_FLUENCE, EYE_LIMITS, SKIN_LIMITS, Object
from guv_calcs.lamp import Lamp, resolve_keyword
from guv_calcs.room import Room
from guv_calcs import SurfaceGrid, VolumeGrid
from guv_calcs.geometry import Polygon2D
from guv_calcs.calc_zone import CalcPlane, CalcVol, CalcPoint

import numpy as np

from .session_manager import Session, get_session_manager
from .wall_planes import apply_wall_state, build_wall_plane
from .resource_limits import check_surface_axis_counts, check_surface_axis_spacings
from .session_schemas import (
    LoadedLamp, LoadedZone, RoomGeometry, SurfaceGridSize,
    SessionObjectInput, SessionObjectState, FaceOptics,
)

logger = logging.getLogger(__name__)

# Allow skipping auth in development for easier testing
DEV_MODE = os.getenv("DEV_MODE", "false").lower() == "true"

# Target species for disinfection table
TARGET_SPECIES = ["Human coronavirus", "Influenza virus", "Staphylococcus aureus"]

# Map guv_calcs GUVType enum values to frontend lamp type strings.
_GUV_TYPE_MAP = {"krcl": "krcl_222", "lphg": "lp_254"}


def _guv_type_to_frontend(lamp) -> str:
    """Derive the frontend lamp_type string from a guv_calcs Lamp's guv_type."""
    guv_val = getattr(lamp.guv_type, 'value', None) if hasattr(lamp, 'guv_type') else None
    return _GUV_TYPE_MAP.get(guv_val, "other")


# ============================================================
# Dependency Injection
# ============================================================

def get_session_id(
    x_session_id: Annotated[Optional[str], Header(alias="X-Session-ID")] = None
) -> str:
    """Extract session ID from header."""
    if not x_session_id:
        raise HTTPException(
            status_code=400,
            detail="Missing X-Session-ID header. Initialize a session first."
        )
    return x_session_id


SessionIdDep = Annotated[str, Depends(get_session_id)]


def _validate_session_token(session: Session, session_id: str, authorization: Optional[str]) -> None:
    """Validate the Bearer token for an existing session.

    Raises HTTPException on failure.  No-ops in DEV_MODE.
    """
    if DEV_MODE:
        logger.debug(f"DEV_MODE: Skipping token validation for session {session_id[:8]}...")
        return

    if not session.token_hash:
        logger.warning(f"Session {session_id[:8]}... has no token_hash (legacy session)")
        raise HTTPException(
            status_code=401,
            detail="Session requires re-authentication. Please refresh the page."
        )

    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Authorization token required")

    token = authorization.replace("Bearer ", "")
    if not session.verify_token(token):
        raise HTTPException(status_code=401, detail="Invalid session token")


def get_session(
    session_id: SessionIdDep,
    authorization: Annotated[Optional[str], Header()] = None
) -> Session:
    """Get the session for the current request with token validation."""
    manager = get_session_manager()
    session = manager.get_session(session_id, auto_create=False)
    if session is None:
        raise HTTPException(
            status_code=404,
            detail="Session not found. Initialize a session first with POST /session/init"
        )
    _validate_session_token(session, session_id, authorization)
    return session


def get_or_create_session(
    session_id: SessionIdDep,
    authorization: Annotated[Optional[str], Header()] = None
) -> Session:
    """Get or create a session (used by /session/init)."""
    manager = get_session_manager()
    session = manager.get_session(session_id, auto_create=False)
    if session is None:
        raise HTTPException(status_code=401, detail="Session expired. Please create a new session.")
    _validate_session_token(session, session_id, authorization)
    return session


def require_initialized_session(session: Session = Depends(get_session)) -> Session:
    """Require that the session has an initialized Project."""
    if session.project is None:
        raise HTTPException(
            status_code=400,
            detail="No active session. Call POST /session/init first."
        )
    return session


SessionDep = Annotated[Session, Depends(get_session)]
InitializedSessionDep = Annotated[Session, Depends(require_initialized_session)]
SessionCreateDep = Annotated[Session, Depends(get_or_create_session)]


# ============================================================
# Session Locking
# ============================================================

# Max time to wait to acquire a session's lock before returning 423.
LOCK_TIMEOUT_SECONDS = 10


@contextmanager
def locked_session(session: Session):
    """Serialize mutating requests against one session's live Room.

    Read-only endpoints don't take the lock; a long calculation holds it,
    so edits during a calc fail fast instead of corrupting it.
    """
    if not session.lock.acquire(timeout=LOCK_TIMEOUT_SECONDS):
        raise HTTPException(
            status_code=423,
            detail="Session is busy with another operation. Try again shortly.",
        )
    try:
        yield session
    finally:
        session.lock.release()


@asynccontextmanager
async def async_locked_session(session: Session):
    """Async counterpart to locked_session for async def route handlers.

    threading.Lock.acquire() blocks, so calling it directly from an async
    handler stalls the whole event loop (every session, not just this one)
    for up to LOCK_TIMEOUT_SECONDS if another request is holding the lock.
    Acquiring it in a worker thread via run_in_executor keeps the wait off
    the event loop.
    """
    loop = asyncio.get_running_loop()
    acquired = await loop.run_in_executor(
        None, lambda: session.lock.acquire(timeout=LOCK_TIMEOUT_SECONDS)
    )
    if not acquired:
        raise HTTPException(
            status_code=423,
            detail="Session is busy with another operation. Try again shortly.",
        )
    try:
        yield session
    finally:
        session.lock.release()


# ============================================================
# Common Helpers
# ============================================================

def _log_and_raise(operation: str, e: Exception, status_code: int = 400) -> None:
    """Log error details server-side and raise a client-safe HTTPException.

    HTTPExceptions re-raise unchanged (structured errors, e.g. budget).
    ValueError messages pass through: guv_calcs uses them for user-facing
    validation ("x2 must be greater than x1"); ValueError subclasses are
    treated as internal and get generic details. Everything else gets a
    generic detail so internal state never reaches the client.
    """
    logger.error(f"{operation}: {e}", exc_info=True)
    if isinstance(e, HTTPException):
        raise e
    if type(e) is ValueError:
        raise HTTPException(status_code=status_code, detail=f"{operation}: {e}")
    raise HTTPException(status_code=status_code, detail=operation)


def _get_lamp_or_404(session: Session, lamp_id: str) -> Lamp:
    """Get a lamp from the session room's lamp registry or raise 404."""
    lamp = session.room.lamps.get(lamp_id)
    if lamp is None:
        raise HTTPException(status_code=404, detail=f"Lamp {lamp_id} not found")
    return lamp


def _get_zone_or_404(session: Session, zone_id: str):
    """Get a zone from the session room's zone registry or raise 404."""
    zone = session.room.calc_zones.get(zone_id)
    if zone is None:
        raise HTTPException(status_code=404, detail=f"Zone {zone_id} not found")
    return zone


def _get_object_or_404(session: Session, object_id: str) -> Object:
    """Get an object from the session room's object registry or raise 404."""
    obj = session.room.objects.get(object_id)
    if obj is None:
        raise HTTPException(status_code=404, detail=f"Object {object_id} not found")
    return obj


async def _read_and_validate_upload(
    file: UploadFile, max_size: int, validator_fn=None
) -> bytes:
    """Read an uploaded file with size validation and optional content validation."""
    if file.size and file.size > max_size:
        raise HTTPException(
            status_code=413,
            detail=f"File too large. Maximum size is {max_size // 1024} KB"
        )
    data = await file.read(max_size + 1)
    if len(data) > max_size:
        raise HTTPException(
            status_code=413,
            detail=f"File too large. Maximum size is {max_size // 1024} KB"
        )
    if validator_fn is not None and not validator_fn(data):
        raise HTTPException(
            status_code=400,
            detail="Invalid file format"
        )
    return data


def _get_state_hashes(session: Session) -> Dict[str, Any]:
    """Compute current state hashes from a session's room."""
    room = session.room
    return {
        "calc_state": room.get_calc_state(),
        "update_state": room.get_update_state(),
    }


def _sanitize_filename(name: str) -> str:
    """Sanitize a string for use in Content-Disposition filename."""
    sanitized = re.sub(r'[^\w\s\-.]', '_', name)
    sanitized = re.sub(r'[_\s]+', '_', sanitized)
    sanitized = sanitized.strip('_ ')
    return sanitized or 'export'


def _standard_to_label(standard) -> str:
    """Convert guv_calcs PhotStandard to its canonical label."""
    return getattr(standard, 'label', str(standard))


def _decompose_time(zone):
    """Decompose zone exposure_time timedelta into h/m/s."""
    total = zone.exposure_time.total_seconds()
    h = int(total // 3600)
    remaining = total - h * 3600
    m = int(remaining // 60)
    s = remaining - m * 60
    s = round(s, 6)
    return h, m, s


def fixture_layout_kwargs(lamp) -> dict:
    """Lamp constructor kwargs that carry the photometric frame and housing layout."""
    f = lamp.fixture
    return {
        "photometric_axis": lamp.photometric_axis,
        "mount_face": f.mount_face,
        "housing_roll": f.roll,
        "emitter_offset": f.emitter_offset,
    }


def fixture_layout_fields(lamp) -> dict:
    """Response fields for the housing layout."""
    f = lamp.fixture
    return {
        "photometric_depth": float(f.photometric_depth),
        "mount_face": f.mount_face.value,
        "housing_roll": f.roll,
        "emitter_offset": tuple(float(v) for v in f.emitter_offset) if f.emitter_offset is not None else None,
    }


def _create_lamp_from_input(lamp_input, units=None) -> Lamp:
    """Create a guv_calcs Lamp from session input"""
    id_kwarg = {"lamp_id": lamp_input.id} if lamp_input.id is not None else {}
    units_kwarg = {"units": units} if units is not None else {}
    axis_kwargs = {}
    if getattr(lamp_input, "photometric_axis", None) is not None:
        axis_kwargs["photometric_axis"] = lamp_input.photometric_axis
    if getattr(lamp_input, "photometric_depth", None) is not None:
        axis_kwargs["photometric_depth"] = lamp_input.photometric_depth
    for key in ("mount_face", "housing_roll", "emitter_offset"):
        if getattr(lamp_input, key, None) is not None:
            axis_kwargs[key] = getattr(lamp_input, key)

    logger.info(f"Creating lamp: id={lamp_input.id}, preset_id={lamp_input.preset_id!r}, lamp_type={lamp_input.lamp_type}")

    if lamp_input.preset_id and lamp_input.preset_id != "custom" and lamp_input.preset_id != "":
        logger.info(f"Using Lamp.from_keyword with preset: {lamp_input.preset_id}")
        lamp = Lamp.from_keyword(
            lamp_input.preset_id,
            **id_kwarg,
            **units_kwarg,
            **axis_kwargs,
            x=lamp_input.x,
            y=lamp_input.y,
            z=lamp_input.z,
            angle=lamp_input.angle,
            aimx=lamp_input.aimx,
            aimy=lamp_input.aimy,
            aimz=lamp_input.aimz,
            scaling_factor=lamp_input.scaling_factor,
        )
        # The current key, also for an old one that is now an alias (nukit_torch)
        lamp.preset_id = resolve_keyword(lamp_input.preset_id)[0]
        logger.info(f"Created preset lamp: has_ies={lamp.ies is not None}")
    elif lamp_input.lamp_type == "other":
        # No wavelength is a valid state: the user hasn't entered one yet, or it
        # will come from an uploaded spectrum. Rejecting it here failed the whole
        # session init/reinit over one unfinished lamp.
        wavelength = lamp_input.wavelength
        logger.info(f"Using plain Lamp() constructor for 'other' type (wavelength={wavelength})")
        lamp = Lamp(
            **id_kwarg,
            **units_kwarg,
            **axis_kwargs,
            x=lamp_input.x,
            y=lamp_input.y,
            z=lamp_input.z,
            wavelength=wavelength,
            angle=lamp_input.angle,
            aimx=lamp_input.aimx,
            aimy=lamp_input.aimy,
            aimz=lamp_input.aimz,
            scaling_factor=lamp_input.scaling_factor,
        )
        logger.info(f"Created 'other' lamp: wavelength={wavelength}, has_ies={lamp.ies is not None}")
    else:
        wavelength = 222 if lamp_input.lamp_type == "krcl_222" else 254
        guv_type = "KRCL" if lamp_input.lamp_type == "krcl_222" else "LPHG"
        logger.info(f"Using plain Lamp() constructor (no preset)")
        lamp = Lamp(
            **id_kwarg,
            **units_kwarg,
            **axis_kwargs,
            x=lamp_input.x,
            y=lamp_input.y,
            z=lamp_input.z,
            wavelength=wavelength,
            guv_type=guv_type,
            angle=lamp_input.angle,
            aimx=lamp_input.aimx,
            aimy=lamp_input.aimy,
            aimz=lamp_input.aimz,
            scaling_factor=lamp_input.scaling_factor,
        )
        logger.info(f"Created custom lamp: has_ies={lamp.ies is not None}")

    lamp.enabled = lamp_input.enabled
    if lamp_input.name is not None:
        lamp.name = lamp_input.name
    # Persist "custom" so it survives save/load (guv_calcs serializes preset_id)
    if lamp_input.preset_id == "custom":
        lamp.preset_id = "custom"
    return lamp


def _create_zone_from_input(zone_input, room: Room):
    """Create a guv_calcs CalcPlane or CalcVol from session input."""
    if zone_input.id in (EYE_LIMITS, SKIN_LIMITS, WHOLE_ROOM_FLUENCE):
        # add_standard_zones() recreates ALL three standard zones, so only call
        # it when this one is missing. Calling it per zone reset the enabled /
        # display_mode already applied to a sibling earlier in the same request
        # (session init sends all three in a row).
        if zone_input.id not in room.calc_zones:
            room.add_standard_zones(on_collision="overwrite")
        zone = room.calc_zones.get(zone_input.id)
        if zone is not None:
            zone.enabled = zone_input.enabled
            if hasattr(zone_input, 'display_mode') and zone_input.display_mode is not None:
                zone.display_mode = zone_input.display_mode
            return zone
        logger.warning(f"add_standard_zones() did not create {zone_input.id}, falling back to manual creation")

    if zone_input.type == "plane":
        x1_val = zone_input.x1 if zone_input.x1 is not None else 0
        x2_val = zone_input.x2 if zone_input.x2 is not None else room.x
        x1_val, x2_val = min(x1_val, x2_val), max(x1_val, x2_val)
        y1_val = zone_input.y1 if zone_input.y1 is not None else 0
        y2_val = zone_input.y2 if zone_input.y2 is not None else room.y
        y1_val, y2_val = min(y1_val, y2_val), max(y1_val, y2_val)

        grid_kwargs = {}
        if zone_input.num_x is not None and zone_input.num_y is not None:
            grid_kwargs["num_points_init"] = (zone_input.num_x, zone_input.num_y)
        elif zone_input.x_spacing is not None and zone_input.y_spacing is not None:
            grid_kwargs["spacing_init"] = (zone_input.x_spacing, zone_input.y_spacing)
        if zone_input.offset is not None:
            grid_kwargs["offset"] = zone_input.offset

        if zone_input.wall is not None:
            geometry = build_wall_plane(room, zone_input.wall, zone_input.vertices, grid_kwargs)
        else:
            geometry = SurfaceGrid.from_legacy(
                mins=(x1_val, y1_val),
                maxs=(x2_val, y2_val),
                height=zone_input.height if zone_input.height is not None else 1.0,
                ref_surface=zone_input.ref_surface if zone_input.ref_surface is not None else "xy",
                direction=zone_input.direction if zone_input.direction not in (None, 0) else 1,
                **grid_kwargs,
            )
        # view_direction and view_target are mutually exclusive in guv_calcs.
        # The frontend store may carry both (stale value from a previous mode),
        # so only pass the one that matches the current calc_mode.
        vd = zone_input.view_direction
        vt = zone_input.view_target
        if vd is not None and vt is not None:
            # Resolve conflict: keep the one matching calc_mode, clear the other
            if zone_input.calc_mode == "eye_target":
                vd = None
            else:
                vt = None

        zone = CalcPlane(
            zone_id=zone_input.id,
            name=zone_input.name,
            geometry=geometry,
            calc_mode=zone_input.calc_mode,
            horiz=zone_input.horiz,
            vert=zone_input.vert,
            fov_vert=zone_input.fov_vert,
            fov_horiz=zone_input.fov_horiz,
            use_normal=zone_input.use_normal if zone_input.use_normal is not None else (zone_input.direction != 0 if zone_input.direction is not None else None),
            view_direction=vd,
            view_target=vt,
            dose=zone_input.dose,
            hours=zone_input.hours, minutes=zone_input.minutes, seconds=zone_input.seconds,
        )
    elif zone_input.type == "point":
        position = (
            zone_input.x if zone_input.x is not None else room.x / 2,
            zone_input.y if zone_input.y is not None else room.y / 2,
            zone_input.z if zone_input.z is not None else 1.0,
        )
        aim_point = (
            zone_input.aim_x if zone_input.aim_x is not None else position[0],
            zone_input.aim_y if zone_input.aim_y is not None else position[1],
            zone_input.aim_z if zone_input.aim_z is not None else position[2] + 1.0,
        )
        zone = CalcPoint.at(
            position=position,
            aim_point=aim_point,
            zone_id=zone_input.id,
            name=zone_input.name,
            horiz=zone_input.horiz if zone_input.horiz is not None else True,
            vert=zone_input.vert if zone_input.vert is not None else False,
            use_normal=True,
            fov_vert=zone_input.fov_vert if zone_input.fov_vert is not None else 180,
            fov_horiz=zone_input.fov_horiz if zone_input.fov_horiz is not None else 360,
            dose=zone_input.dose,
            hours=zone_input.hours, minutes=zone_input.minutes, seconds=zone_input.seconds,
        )
    elif zone_input.type == "volume":
        x1_val = zone_input.x_min if zone_input.x_min is not None else 0
        x2_val = zone_input.x_max if zone_input.x_max is not None else room.x
        x1_val, x2_val = min(x1_val, x2_val), max(x1_val, x2_val)
        y1_val = zone_input.y_min if zone_input.y_min is not None else 0
        y2_val = zone_input.y_max if zone_input.y_max is not None else room.y
        y1_val, y2_val = min(y1_val, y2_val), max(y1_val, y2_val)
        z1_val = zone_input.z_min if zone_input.z_min is not None else 0
        z2_val = zone_input.z_max if zone_input.z_max is not None else room.z
        z1_val, z2_val = min(z1_val, z2_val), max(z1_val, z2_val)

        grid_kwargs = {}
        if zone_input.num_x is not None and zone_input.num_y is not None and zone_input.num_z is not None:
            grid_kwargs["num_points_init"] = (zone_input.num_x, zone_input.num_y, zone_input.num_z)
        elif zone_input.x_spacing is not None and zone_input.y_spacing is not None and zone_input.z_spacing is not None:
            grid_kwargs["spacing_init"] = (zone_input.x_spacing, zone_input.y_spacing, zone_input.z_spacing)
        if zone_input.offset is not None:
            grid_kwargs["offset"] = zone_input.offset

        geometry = VolumeGrid.from_legacy(
            mins=(x1_val, y1_val, z1_val),
            maxs=(x2_val, y2_val, z2_val),
            **grid_kwargs,
        )
        zone = CalcVol(
            zone_id=zone_input.id, name=zone_input.name,
            geometry=geometry,
            dose=zone_input.dose,
            hours=zone_input.hours, minutes=zone_input.minutes, seconds=zone_input.seconds,
        )
    else:
        raise HTTPException(status_code=400, detail=f"Unknown zone type: {zone_input.type}")

    if getattr(zone_input, 'vertices', None) and _is_footprint_zone(zone):
        set_zone_outline(zone, zone_input.vertices)

    zone.enabled = zone_input.enabled
    if hasattr(zone_input, 'display_mode') and zone_input.display_mode is not None:
        zone.display_mode = zone_input.display_mode
    return zone


# ============================================================
# Polygon zone footprints
# ============================================================
#
# A horizontal plane or a volume can have any polygon footprint (guv_calcs
# grids are polygon-based). The API speaks world x/y corners; guv_calcs keeps
# the polygon in the grid's local frame about an origin. Several guv_calcs
# setters (set_height, set_dimensions) rebuild a rectangle, so polygon zones
# are moved with geometry.update() here instead.

def _is_footprint_zone(zone) -> bool:
    """Horizontal planes and volumes: the zones with a floor-plan footprint.

    A plane on a wall is vertical (its ref_surface is never "xy"), so its
    outline goes through build_wall_plane, not set_zone_outline.
    """
    if isinstance(zone, CalcVol):
        return zone.geometry is not None
    if isinstance(zone, CalcPlane):
        return zone.geometry is not None and getattr(zone, "ref_surface", None) == "xy"
    return False


def zone_outline(zone) -> Optional[list]:
    """World x/y corners of a zone's footprint when it is not an axis-aligned rectangle."""
    if not _is_footprint_zone(zone) or zone.geometry.is_rectangular:
        return None
    g = zone.geometry
    origin = np.asarray(g.origin, float)
    return [
        [float(p[0]), float(p[1])]
        for p in (origin + s * g.u_hat + t * g.v_hat for s, t in g.polygon.vertices)
    ]


def _require_custom(zone) -> None:
    """Standard zones follow the room; writing their geometry directly would skip guv_calcs' own check."""
    if getattr(zone, "is_standard", False):
        zone._require_custom()


def set_zone_outline(zone, vertices) -> None:
    """Give a horizontal plane or a volume a new footprint (world x/y corners).

    Keeps the plane's height and direction, the volume's z range, and the
    grid's resolution settings. Raises ValueError for an invalid polygon.
    """
    _require_custom(zone)
    if not _is_footprint_zone(zone):
        raise ValueError("Only horizontal planes and volumes can have a drawn footprint")
    poly = Polygon2D(vertices=tuple((float(x), float(y)) for x, y in vertices))
    if isinstance(zone, CalcPlane):
        new = SurfaceGrid.from_polygon(poly, height=zone.height, direction=zone.direction or 1)
        zone.geometry = zone.geometry.update(
            polygon=new.polygon, origin=new.origin, u_vec=new.u_vec, v_vec=new.v_vec,
        )
    else:
        x_min, y_min, _, _ = poly.bounding_box
        z0 = float(zone.geometry.origin[2])
        zone.geometry = zone.geometry.update(
            polygon=poly.translate(-x_min, -y_min), origin=(x_min, y_min, z0),
        )


def set_plane_height(zone, height: float) -> None:
    """Move a plane to a new height without flattening a polygon footprint."""
    _require_custom(zone)
    if zone.geometry.is_rectangular:
        zone.set_height(height)
        return
    o = zone.geometry.origin
    zone.geometry = zone.geometry.update(origin=(o[0], o[1], float(height)))


def set_volume_z(zone, z_min: Optional[float], z_max: Optional[float]) -> None:
    """Change a polygon volume's z range (guv_calcs set_dimensions only moves its top)."""
    _require_custom(zone)
    g = zone.geometry
    lo = float(g.origin[2]) if z_min is None else float(z_min)
    hi = float(g.origin[2] + g.depth) if z_max is None else float(z_max)
    lo, hi = min(lo, hi), max(lo, hi)
    zone.geometry = g.update(origin=(g.origin[0], g.origin[1], lo), depth=hi - lo)


# Legacy OSLUV display names that don't resolve through guv_calcs's keyword
# aliases. resolve_keyword covers the rest (e.g. "USHIO B1.5", "Lumenizer
# Zone", "Sterilray GermBuster Sabre").
_LEGACY_PRESET_NAMES = {
    "visium 1": "visium",
}


def _legacy_filename_to_preset(filename) -> Optional[str]:
    """Resolve a legacy .guv lamp `filename` (an old OSLUV reporting name,
    possibly suffixed like 'USHIO B1.5 (PREVIEW)') to a current preset keyword.

    Tries the raw name first, then the name with any trailing parenthetical
    stripped, so every preset matches both its plain display name and the
    "(PREVIEW)"-suffixed variant. Returns None for anything that doesn't
    confidently match a preset — user-uploaded files keep their extension in
    `filename`, so they miss.
    """
    if not filename or not isinstance(filename, str):
        return None
    stripped = re.sub(r"\s*\([^)]*\)\s*$", "", filename)
    for token in (filename, stripped):
        token = " ".join(token.split())
        if not token:
            continue
        mapped = _LEGACY_PRESET_NAMES.get(token.lower())
        if mapped is not None:
            return mapped
        try:
            return resolve_keyword(token)[0]
        except KeyError:
            continue
    return None


def _legacy_lamp_filenames(raw: dict) -> Dict[str, str]:
    """Map lamp_id -> saved `filename` for lamp dicts in a raw .guv payload
    that were saved without a preset_id. Handles both legacy room-format
    (lamps at data.lamps) and project-format (lamps under data.rooms.*)."""
    if not isinstance(raw, dict):
        return {}
    data = raw.get("data", raw)
    if not isinstance(data, dict):
        return {}
    rooms = data.get("rooms")
    room_dicts = (
        [r for r in rooms.values() if isinstance(r, dict)]
        if isinstance(rooms, dict) else [data]
    )
    filenames: Dict[str, str] = {}
    for room_dict in room_dicts:
        lamp_dicts = room_dict.get("lamps")
        if not isinstance(lamp_dicts, dict):
            continue
        for key, lamp_dict in lamp_dicts.items():
            if not isinstance(lamp_dict, dict) or lamp_dict.get("preset_id"):
                continue
            filename = lamp_dict.get("filename")
            if filename:
                filenames[str(lamp_dict.get("lamp_id") or key)] = filename
    return filenames


def relink_legacy_preset_lamps(room: Room, raw_request: dict) -> int:
    """Re-link lamps loaded from legacy .guv files to current presets.

    Old files store a preset lamp only by its display name ('USHIO B1.5
    (PREVIEW)') with embedded preview-era photometry; guv_calcs's content-based
    preset identification (header keywords, photometry fingerprint) can't match
    that data against current preset files, so the saved filename is the only
    remaining identity signal. Each matched lamp is replaced with the canonical
    preset lamp — placement, scaling, name and enabled state preserved.
    Returns the number of relinked lamps.
    """
    filenames = _legacy_lamp_filenames(raw_request)
    if not filenames:
        return 0
    relinked = 0
    for lamp_id in list(room.lamps.keys()):
        lamp = room.lamps[lamp_id]
        if getattr(lamp, "preset_id", None) is not None:
            continue
        preset_key = _legacy_filename_to_preset(filenames.get(lamp_id))
        if preset_key is None:
            continue
        units_kwarg = {"units": lamp.units} if getattr(lamp, "units", None) else {}
        new_lamp = Lamp.from_keyword(
            preset_key,
            **units_kwarg,
            x=lamp.x,
            y=lamp.y,
            z=lamp.z,
            angle=lamp.angle,
            aimx=lamp.aimx,
            aimy=lamp.aimy,
            aimz=lamp.aimz,
            scaling_factor=lamp.scaling_factor,
        )
        new_lamp.enabled = getattr(lamp, "enabled", True)
        new_lamp.name = lamp.name
        new_lamp.preset_id = preset_key
        room.lamps.pop(lamp_id)
        new_lamp._assign_id(lamp_id)
        room.lamps.add(new_lamp)
        relinked += 1
        logger.info(
            f"Relinked legacy lamp {lamp_id} ({filenames[lamp_id]!r}) to preset {preset_key}"
        )
    return relinked


def _lamp_to_loaded(lamp, lamp_id: str):
    """Convert a guv_calcs Lamp to LoadedLamp response"""

    lamp_type = _guv_type_to_frontend(lamp)

    has_ies = lamp.ies is not None
    has_spectrum = lamp.spectrum is not None

    # Detect custom lamps: has IES data but no recognized preset.
    # Handles .guv files saved before preset_id="custom" was stored.
    preset_id = getattr(lamp, 'preset_id', None)
    if preset_id is None and has_ies:
        preset_id = "custom"

    return LoadedLamp(
        id=lamp_id,
        lamp_type=lamp_type,
        preset_id=preset_id,
        name=getattr(lamp, 'name', None),
        x=lamp.x, y=lamp.y, z=lamp.z,
        angle=getattr(lamp, 'angle', 0.0),
        aimx=lamp.aimx, aimy=lamp.aimy, aimz=lamp.aimz,
        tilt=getattr(lamp, 'bank', 0.0),
        orientation=getattr(lamp, 'heading', 0.0),
        scaling_factor=lamp.scaling_factor,
        enabled=getattr(lamp, 'enabled', True),
        has_ies_file=has_ies,
        photometric_axis=lamp.photometric_axis.value,
        **fixture_layout_fields(lamp),
        has_spectrum_file=has_spectrum,
    )



# ============================================================
# Object (obstacle) helpers
# ============================================================

def _create_object_from_input(inp: SessionObjectInput) -> Object:
    """Build a guv_calcs Object from a SessionObjectInput.

    Lengths are taken as already being in the room's units. Optical
    properties are validated by guv_calcs (R, T in [0, 1], R + T <= 1) and
    surface as plain ValueErrors so their message reaches the client.
    """
    common = dict(
        object_id=inp.id,
        name=inp.name,
        position=(inp.x, inp.y, inp.z),
        yaw=inp.yaw,
        pitch=inp.pitch,
        roll=inp.roll,
        enabled=inp.enabled,
    )
    if inp.shape == "extrusion":
        if not inp.vertices:
            raise ValueError("An extrusion needs a footprint with at least 3 vertices")
        obj = Object.extrusion([tuple(v) for v in inp.vertices], inp.height, **common)
    else:
        obj = Object.box(inp.width, inp.length, inp.height, **common)
    # set_face_properties validates the pair atomically (R + T <= 1)
    obj.set_face_properties(inp.reflectance, inp.transmittance)
    apply_face_updates(
        obj,
        face_properties=inp.face_properties,
        x_spacings=inp.face_x_spacings,
        y_spacings=inp.face_y_spacings,
        x_num_points=inp.face_x_num_points,
        y_num_points=inp.face_y_num_points,
    )
    return obj


def _check_face_ids(obj: Object, face_ids) -> None:
    """Raise a user-facing ValueError for face ids the object doesn't have."""
    unknown = sorted(set(face_ids) - set(obj.face_ids))
    if unknown:
        raise ValueError(
            f"Unknown face id(s) {unknown} for object {obj.id!r}; "
            f"available: {obj.face_ids}"
        )


def apply_face_updates(
    obj: Object,
    *,
    face_properties=None,
    x_spacings=None,
    y_spacings=None,
    x_num_points=None,
    y_num_points=None,
) -> None:
    """Apply per-face optics and grid resolution to a guv_calcs Object.

    Face ids are validated up front so a bad request leaves the object
    untouched; the R/T pair of each face is validated by guv_calcs.
    """
    face_properties = face_properties or {}
    x_spacings = x_spacings or {}
    y_spacings = y_spacings or {}
    x_num_points = x_num_points or {}
    y_num_points = y_num_points or {}
    _check_face_ids(
        obj,
        set(face_properties) | set(x_spacings) | set(y_spacings)
        | set(x_num_points) | set(y_num_points),
    )
    check_surface_axis_counts(x_num_points, "Face")
    check_surface_axis_counts(y_num_points, "Face")
    check_surface_axis_spacings(object_faces(obj), x_spacings, y_spacings, "Face")
    for face_id, optics in face_properties.items():
        if optics.R + optics.T > 1:
            raise ValueError(f"R + T must be <= 1 (face {face_id!r})")
    for face_id, optics in face_properties.items():
        obj.set_face_properties(optics.R, optics.T, face=face_id)
    for face_id in set(x_spacings) | set(y_spacings):
        obj.set_spacing(
            x_spacing=x_spacings.get(face_id),
            y_spacing=y_spacings.get(face_id),
            face=face_id,
        )
    for face_id in set(x_num_points) | set(y_num_points):
        obj.set_num_points(
            num_x=x_num_points.get(face_id),
            num_y=y_num_points.get(face_id),
            face=face_id,
        )


def object_faces(obj: Object):
    """``{face_id: Surface}`` for an object (``obj.surfaces`` is keyed ``id:face``)."""
    prefix = f"{obj.id}:"
    return {k[len(prefix):]: surf for k, surf in obj.surfaces.items()}


def _object_to_state(obj: Object) -> SessionObjectState:
    """Serialize a guv_calcs Object into the API's state shape."""
    data = obj.to_dict()
    shape = data["shape"]
    vertices = None
    if shape["type"] == "extrusion":
        vertices = [tuple(float(c) for c in v) for v in shape["polygon"]["vertices"]]
    x, y, z = data["position"]
    return SessionObjectState(
        id=obj.id,
        name=obj.name,
        shape=shape["type"],
        width=float(obj.width),
        length=float(obj.length),
        height=float(obj.height),
        vertices=vertices,
        x=float(x), y=float(y), z=float(z),
        yaw=float(data["yaw"]), pitch=float(data["pitch"]), roll=float(data["roll"]),
        reflectance=float(obj.R),
        transmittance=float(obj.T),
        face_properties={
            fid: FaceOptics(R=float(p["R"]), T=float(p["T"]))
            for fid, p in data["face_properties"].items()
        },
        face_spacings={
            fid: SurfaceGridSize(x=float(surf.x_spacing), y=float(surf.y_spacing))
            for fid, surf in object_faces(obj).items()
        },
        face_num_points={
            fid: SurfaceGridSize(x=int(surf.num_x), y=int(surf.num_y))
            for fid, surf in object_faces(obj).items()
        },
        enabled=bool(obj.enabled),
    )


def _zone_to_loaded(zone, zone_id: str, room: Room):
    """Convert a guv_calcs CalcPlane/CalcVol to LoadedZone response"""

    zone_type = zone.calctype.lower()

    h, m, s = _decompose_time(zone)
    loaded = LoadedZone(
        id=zone_id,
        name=getattr(zone, 'name', None),
        type=zone_type,
        enabled=getattr(zone, 'enabled', True),
        is_standard=zone_id in (EYE_LIMITS, SKIN_LIMITS, WHOLE_ROOM_FLUENCE),
        num_x=getattr(zone, 'num_x', None),
        num_y=getattr(zone, 'num_y', None),
        x_spacing=getattr(zone, 'x_spacing', None),
        y_spacing=getattr(zone, 'y_spacing', None),
        offset=getattr(zone, 'offset', None),
        dose=getattr(zone, 'dose', None),
        hours=h, minutes=m, seconds=s,
        display_mode=getattr(zone, 'display_mode', 'heatmap'),
    )

    if zone_type == "plane":
        loaded.calc_mode = zone.calc_mode
        loaded.height = getattr(zone, 'height', None)
        loaded.x1 = getattr(zone, 'x1', None)
        loaded.x2 = getattr(zone, 'x2', None)
        loaded.y1 = getattr(zone, 'y1', None)
        loaded.y2 = getattr(zone, 'y2', None)
        loaded.ref_surface = getattr(zone, 'ref_surface', None)
        loaded.direction = getattr(zone, 'direction', None)
        loaded.horiz = getattr(zone, 'horiz', None)
        loaded.vert = getattr(zone, 'vert', None)
        loaded.use_normal = getattr(zone, 'use_normal', None)
        loaded.fov_vert = getattr(zone, 'fov_vert', None)
        loaded.fov_horiz = getattr(zone, 'fov_horiz', None)
        loaded.view_direction = getattr(zone, 'view_direction', None)
        loaded.view_target = getattr(zone, 'view_target', None)
        v_hat = getattr(zone.geometry, 'v_hat', None)
        if v_hat is not None:
            abs_v = np.abs(v_hat)
            v_idx = int(np.argmax(abs_v))
            loaded.v_positive_direction = bool(v_hat[v_idx] > 0)
        loaded.vertices = zone_outline(zone)
        apply_wall_state(loaded, zone, room)
    elif zone_type == "point":
        loaded.x = zone.position[0]
        loaded.y = zone.position[1]
        loaded.z = zone.position[2]
        loaded.aim_x = zone.aim_point[0]
        loaded.aim_y = zone.aim_point[1]
        loaded.aim_z = zone.aim_point[2]
        loaded.horiz = getattr(zone, 'horiz', None)
        loaded.vert = getattr(zone, 'vert', None)
        loaded.fov_vert = getattr(zone, 'fov_vert', None)
        loaded.fov_horiz = getattr(zone, 'fov_horiz', None)
        loaded.calc_mode = getattr(zone, 'calc_mode', None)
    else:
        loaded.num_z = getattr(zone, 'num_z', None)
        loaded.z_spacing = getattr(zone, 'z_spacing', None)
        loaded.x_min = getattr(zone, 'x1', None)
        loaded.x_max = getattr(zone, 'x2', None)
        loaded.y_min = getattr(zone, 'y1', None)
        loaded.y_max = getattr(zone, 'y2', None)
        loaded.z_min = getattr(zone, 'z1', None)
        loaded.z_max = getattr(zone, 'z2', None)
        loaded.vertices = zone_outline(zone)

    return loaded




# ============================================================
# Room geometry echo + masked-grid helpers
# ============================================================

def room_geometry(room: Room) -> RoomGeometry:
    """Snapshot the room's floor plan and per-surface reflectance state.

    ``x``/``y`` are the bounding-box maxima so the frontend can keep treating
    them as extents from the origin for both rectangular and polygon rooms.
    """
    polygon = room.dim.polygon
    _x_min, _y_min, x_max, y_max = polygon.bounding_box
    surfaces = room.surfaces
    return RoomGeometry(
        x=float(x_max),
        y=float(y_max),
        z=float(room.dim.z),
        shape="polygon" if room.is_polygon else "rectangle",
        vertices=[[float(vx), float(vy)] for vx, vy in polygon.vertices],
        wall_ids=[key for key in room.dim.faces.keys() if key not in ("floor", "ceiling")],
        reflectances={name: float(surf.R) for name, surf in surfaces.items()},
        reflectance_spacings={
            name: SurfaceGridSize(x=surf.x_spacing, y=surf.y_spacing)
            for name, surf in surfaces.items()
        },
        reflectance_num_points={
            name: SurfaceGridSize(x=surf.num_x, y=surf.num_y)
            for name, surf in surfaces.items()
        },
    )


def masked_grid(zone, values: np.ndarray) -> np.ndarray:
    """``values`` on the zone's full bounding-box grid, NaN outside the outline.

    guv_calcs computes a polygon-masked grid only at the points inside the
    outline, as a flat array; rectangular grids map onto the full grid as is.
    """
    geometry = getattr(zone, "geometry", None)
    if not hasattr(geometry, "values_to_full_grid"):  # a single point
        return np.asarray(values, dtype=float).reshape(list(zone.num_points))
    shape = [len(axis.points) for axis in geometry.axes]
    return geometry.values_to_full_grid(values, fill=np.nan).reshape(shape)


def expand_zone_values(zone, values: np.ndarray):
    """Return ``(num_points, values)`` shaped for the frontend: the full
    bounding-box grid with ``None`` outside a polygon outline, so the frontend
    can render a regular grid with holes."""
    full = masked_grid(zone, values)
    out = full.astype(object)
    out[np.isnan(full)] = None
    return list(full.shape), out.tolist()
