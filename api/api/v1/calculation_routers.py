"""
Calculation Routers - Calculate, report, export, save/load, and safety check endpoints.
"""

import io
import base64
import re
import logging
import asyncio
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from typing import Optional, Dict, List

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
import numpy as np

from fastapi import APIRouter, HTTPException
from fastapi.responses import Response

from guv_calcs import WHOLE_ROOM_FLUENCE, EYE_LIMITS, SKIN_LIMITS
from guv_calcs.safety import PhotStandard
from guv_calcs.project import Project
from .units import is_supported, DEFAULT_UNITS

from .schemas import SimulationZoneResult, ZoneLimit
from .utils import get_theme_colors, serialized_plotting
from .session_helpers import (
    room_geometry,
    zone_outline,
    expand_zone_values,
    SessionDep,
    InitializedSessionDep,
    SessionCreateDep,
    TARGET_SPECIES,
    locked_session,
    async_locked_session,
    _log_and_raise,
    _get_zone_or_404,
    _get_state_hashes,
    _sanitize_filename,
    _standard_to_label,
    _lamp_to_loaded,
    _zone_to_loaded,
    _object_to_state,
    relink_legacy_preset_lamps,
)
from .session_manager import get_session_manager
from .wall_planes import apply_wall_state, wall_state_of
from .session_schemas import (
    ExportRequest,
    SuccessResponse,
    StateHashesResponse,
    CalculateResponse,
    CalculationEstimateResponse,
    DisinfectionRow,
    DisinfectionTableResponse,
    LoadedRoom,
    LoadSessionResponse,
    LampComplianceResultResponse,
    SafetyWarningResponse,
    CheckLampsResponse,
    TlvFraction,
    PositionWarningItem,
    PositionWarningsResponse,
    NudgedLampPosition,
    NudgedZonePosition,
    NudgedObjectPosition,
    NudgeIntoBoundsResponse,
)
from .safety_helpers import limit_level_fields, tlv_fraction as _tlv_fraction, zone_limit_tlvs
from .resource_limits import (
    trim_heap,
    estimate_session_cost,
    check_budget,
    log_calculation_start,
    log_calculation_complete,
    MAX_CONCURRENT_CALCULATIONS,
    MAX_PEAK_MEMORY_MB,
    MAX_CALC_TIME_SECONDS,
    QUEUE_TIMEOUT_SECONDS,
    CALCULATION_TIMEOUT_SECONDS,
)

logger = logging.getLogger(__name__)

router = APIRouter()


# Thread pool for async calculations.
# Use 2x MAX_CONCURRENT_CALCULATIONS so zombie threads from timed-out
# calculations don't exhaust the pool for legitimate new calculations.
_calc_executor = ThreadPoolExecutor(max_workers=MAX_CONCURRENT_CALCULATIONS * 2)

# Semaphore to limit concurrent calculations
_calc_semaphore: asyncio.Semaphore | None = None


def _calculate_and_trim(room) -> None:
    """room.calculate(), drop the cached form factors (most of a calculated
    room's memory with reflectance on: ~380 of ~430 MB at 25 points per axis;
    the next calculation rebuilds them at about a fifth of its cost), then
    return the freed memory to the OS. Runs in the calculation executor, so
    none of it is on the event loop."""
    try:
        room.calculate()
        room.release_form_factors()
    finally:
        trim_heap()


def _get_calc_semaphore() -> asyncio.Semaphore:
    """Get or create the calculation semaphore (must be called from async context)."""
    global _calc_semaphore
    if _calc_semaphore is None:
        _calc_semaphore = asyncio.Semaphore(MAX_CONCURRENT_CALCULATIONS)
    return _calc_semaphore


# ============================================================
# Calculation
# ============================================================

@router.get("/calculate/estimate", response_model=CalculationEstimateResponse)
def get_calculation_estimate(session: InitializedSessionDep):
    """
    Get estimated calculation time and resource usage.

    Call this before /calculate to show a progress indicator.
    """
    estimate = estimate_session_cost(session)
    calc_time = estimate['calc_time_seconds']
    peak_mb = estimate['peak_memory_mb']
    return CalculationEstimateResponse(
        estimated_seconds=calc_time,
        grid_points=estimate['total_grid_points'],
        lamp_count=estimate['lamp_count'],
        reflectance_enabled=estimate['reflectance_enabled'],
        reflectance_passes=estimate['reflectance_passes'],
        memory_percent=round(peak_mb / MAX_PEAK_MEMORY_MB * 100, 1),
        max_seconds=MAX_CALC_TIME_SECONDS,
        time_percent=round(calc_time / MAX_CALC_TIME_SECONDS * 100, 1),
    )


def _zone_limits(room, zone, zone_type: str) -> Optional[Dict[str, ZoneLimit]]:
    """A plane's or volume's safety limits for the mix of lamps lighting it;
    a plane's per-point limits only where they vary (lamps with different limits)."""
    if zone_type not in ("plane", "volume"):
        return None
    try:
        limits = {}
        for key, limit in zone_limit_tlvs(room, zone).items():
            grid = None
            if zone_type == "plane" and limit.tlvs is not None:
                grid = expand_zone_values(zone, limit.tlvs)[1]
            limits[key] = ZoneLimit(ref=limit.ref, grid=grid)
        return limits or None
    except Exception as e:
        # The limits only shape plot levels; never fail a calculation over them
        logger.warning(f"Failed to compute limits for zone {zone.zone_id}: {e}")
        return None


@router.post("/calculate", response_model=CalculateResponse)
async def calculate_session(session: InitializedSessionDep):
    """
    Run calculation on the session Room.

    Uses the existing Room instance with all its lamps and zones.
    No new Room object is created.

    Includes resource protection:
    - Budget check before calculation
    - Queue timeout if server is busy
    - Calculation timeout to prevent runaway computations

    Requires X-Session-ID header.
    """
    # Pre-flight budget check
    check_budget(session)

    # Log calculation start with cost estimate
    estimate = log_calculation_start(session)

    # Get the calculation semaphore
    calc_semaphore = _get_calc_semaphore()

    # Acquire the session lock for the whole calculation so concurrent edits
    # fail fast with 423 instead of racing (and corrupting) the in-progress
    # calculation. async_locked_session acquires in a worker thread so the
    # event loop isn't blocked while waiting.
    async with async_locked_session(session):
        # Wait for a calculation slot (with queue timeout)
        acquired = False
        try:
            try:
                async with asyncio.timeout(QUEUE_TIMEOUT_SECONDS):
                    await calc_semaphore.acquire()
                    acquired = True
            except TimeoutError:
                raise HTTPException(
                    status_code=503,
                    detail=f"Server busy. {MAX_CONCURRENT_CALCULATIONS} calculations running. "
                           f"Please try again in a moment."
                )

            calc_start = time.perf_counter()

            # Run calculation in thread pool with timeout
            loop = asyncio.get_running_loop()
            try:
                await asyncio.wait_for(
                    loop.run_in_executor(
                        _calc_executor, _calculate_and_trim, session.room
                    ),
                    timeout=CALCULATION_TIMEOUT_SECONDS
                )
            except asyncio.TimeoutError:
                est_time = estimate.get('calc_time_seconds', 0)
                logger.error(
                    f"Calculation timed out after {CALCULATION_TIMEOUT_SECONDS}s "
                    f"(estimated {est_time:.1f}s). "
                    f"Destroying session to prevent zombie thread corruption. "
                    f"grid={estimate.get('total_grid_points', '?'):,}, "
                    f"lamps={estimate.get('lamp_count', '?')}"
                )
                # Destroy the session so the zombie thread writes to orphaned objects
                # instead of corrupting a live session. The frontend will detect
                # "Session not found" and automatically reinitialize.
                try:
                    get_session_manager().delete_session(session.id)
                except Exception:
                    pass
                raise HTTPException(
                    status_code=408,
                    detail=f"Calculation timed out after {CALCULATION_TIMEOUT_SECONDS}s. "
                           f"Try reducing grid resolution or disabling reflectance."
                )

            actual_time = time.perf_counter() - calc_start
            log_calculation_complete(estimate, actual_time)

            # Collect results
            zone_results = {}
            mean_fluence = None

            for zone_id, zone in session.room.calc_zones.items():
                values = zone.get_values()
                zone_type = zone.calctype.lower()
                statistics = zone.get_statistics() or {"min": None, "max": None, "mean": None, "std": None}

                if values is not None:
                    # Track WholeRoomFluence mean (raw fluence rate)
                    if zone_id == WHOLE_ROOM_FLUENCE and statistics.get("mean") is not None:
                        mean_fluence = statistics["mean"]

                    # Reshape values for frontend. Polygon-masked grids are
                    # expanded onto the full bounding-box grid with None holes.
                    reshaped_values = None
                    num_points = list(zone.num_points) if hasattr(zone, 'num_points') else None
                    if hasattr(zone, 'num_points'):
                        try:
                            num_points, reshaped_values = expand_zone_values(zone, values)
                        except Exception as e:
                            logger.warning(f"Failed to reshape values for zone {zone_id}: {e}")
                            reshaped_values = values.tolist() if hasattr(values, 'tolist') else None

                    zone_results[zone_id] = SimulationZoneResult(
                        zone_id=zone_id,
                        zone_name=getattr(zone, 'name', None),
                        zone_type=zone_type,
                        statistics=statistics,
                        num_points=num_points,
                        values=reshaped_values,
                        limits=_zone_limits(session.room, zone, zone_type),
                    )
                else:
                    zone_results[zone_id] = SimulationZoneResult(
                        zone_id=zone_id,
                        zone_name=getattr(zone, 'name', None),
                        zone_type=zone_type,
                        statistics=statistics,
                    )

            logger.info("Calculation completed successfully")

            # Include state hashes so frontend can snapshot "last calculated" state
            state_hashes = StateHashesResponse(
                calc_state=session.room.get_calc_state(),
                update_state=session.room.get_update_state(),
            )

            # Compute per-wavelength fluence from WholeRoomFluence zone
            fluence_by_wavelength = None
            try:
                wrf_zone = session.room.calc_zones.get(WHOLE_ROOM_FLUENCE)
                if wrf_zone is not None and wrf_zone.get_values() is not None:
                    fdict = wrf_zone.calculator.cache.by_wavelength(
                        session.room.lamps, reduce=np.mean
                    )
                    if fdict:
                        fluence_by_wavelength = {int(k): round(float(v), 6) for k, v in fdict.items()}
            except Exception as e:
                logger.debug(f"Per-wavelength fluence computation failed: {e}")

            # Estimate ozone increase after calculation
            ozone_increase_ppb = None
            try:
                ozone_increase_ppb = session.room.estimate_ozone_increase()
            except Exception as e:
                logger.debug(f"Ozone estimate failed: {e}")

            return CalculateResponse(
                success=True,
                calculated_at=datetime.utcnow().isoformat(),
                mean_fluence=mean_fluence,
                fluence_by_wavelength=fluence_by_wavelength,
                ozone_increase_ppb=ozone_increase_ppb,
                zones=zone_results,
                state_hashes=state_hashes,
            )

        except HTTPException:
            # Re-raise HTTP exceptions (timeout, budget exceeded)
            raise
        except Exception as e:
            _log_and_raise("Calculation failed", e)
        finally:
            if acquired:
                calc_semaphore.release()
            # async_locked_session releases the session lock on exit even if
            # the calculation timed out and the session was deleted above —
            # the Session object (and its lock) is still alive in memory via
            # this local reference, so releasing it is always safe.


# ============================================================
# Report & Export
# ============================================================

@router.get("/report")
def get_session_report(session: InitializedSessionDep):
    """
    Generate a CSV report from the session Room.

    Uses room.generate_report() on the existing Room instance.
    Works with or without calculated zones — the report includes
    room parameters and luminaire data regardless.

    Requires X-Session-ID header.
    """
    try:
        logger.info("Generating report from session Room...")
        csv_bytes = session.room.generate_report()

        # guv_calcs may emit latin-1 encoded text (e.g. µW/cm²).
        # Re-encode to UTF-8 to match the charset FastAPI auto-appends.
        if isinstance(csv_bytes, bytes):
            csv_bytes = csv_bytes.decode("latin-1").encode("utf-8")

        return Response(
            content=csv_bytes,
            media_type="text/csv",
            headers={
                "Content-Disposition": "attachment; filename=guv_report.csv"
            }
        )

    except Exception as e:
        _log_and_raise("Report generation failed", e)


@router.post("/export")
@serialized_plotting
def export_session_all(session: InitializedSessionDep, request: ExportRequest):
    """
    Export all results as a ZIP file.

    Uses room.export_zip() which includes:
    - room.guv (project file)
    - {zone_name}.csv for each calculated zone
    - {zone_name}.png (optional, if include_plots=True), each plane drawn in
      its plot style from the request (contours, levels, title) when given

    Requires X-Session-ID header.
    """
    include_plots, include_report = request.include_plots, request.include_report
    # Check if room has been calculated
    has_results = any(
        zone.values is not None
        for zone in session.room.calc_zones.values()
    )

    if not has_results:
        raise HTTPException(status_code=400, detail="Room has not been calculated yet. Call POST /session/calculate first.")

    try:
        logger.info(f"Exporting all results as ZIP (include_plots={include_plots}, include_report={include_report})...")
        # Use explicit light theme to prevent dark_background style leakage
        # from concurrent matplotlib usage (e.g. get_zone_plot)
        with plt.style.context('default'):
            plt.rcParams.update({
                'figure.facecolor': 'white',
                'axes.facecolor': 'white',
                'text.color': 'black',
                'axes.labelcolor': 'black',
                'xtick.color': 'black',
                'ytick.color': 'black',
            })
            plot_kwargs, contour_kwargs = {}, {}
            for zone_id, style in request.plot_styles.items():
                # guv_calcs draws the heatmap, and the contour plot beside it when given levels
                heatmap = style.heatmap_kwargs()
                if style.title:
                    heatmap["title"] = style.title
                plot_kwargs[zone_id] = heatmap
                contours = style.contour_kwargs()
                if contours:
                    zone = session.room.calc_zones.get(zone_id)
                    fields = limit_level_fields(session.room, zone, style.level_limits) if zone is not None else None
                    if fields:
                        contours["level_fields"] = fields
                    contour_kwargs[zone_id] = contours
            zip_bytes = session.room.export_zip(
                include_plots=include_plots, include_report=include_report,
                plot_kwargs=plot_kwargs, contour_kwargs=contour_kwargs,
            )

        return Response(
            content=zip_bytes,
            media_type="application/zip",
            headers={
                "Content-Disposition": "attachment; filename=illuminate.zip"
            }
        )

    except Exception as e:
        _log_and_raise("Export failed", e)


# ============================================================
# Disinfection & Survival
# ============================================================

@router.get("/disinfection-table", response_model=DisinfectionTableResponse)
def get_disinfection_table(session: InitializedSessionDep, zone_id: str = WHOLE_ROOM_FLUENCE, species: str = None):
    """
    Get disinfection time data for key pathogens.

    Returns time to 90%, 99%, and 99.9% inactivation for:
    - Human coronavirus
    - Influenza virus
    - Staphylococcus aureus

    Uses room.average_value() to get inactivation times directly.

    Requires X-Session-ID header.
    """
    zone = session.room.calc_zones.get(zone_id)
    if zone is None:
        raise HTTPException(status_code=404, detail=f"Zone {zone_id} not found")

    if zone.values is None:
        raise HTTPException(status_code=400, detail="Zone has not been calculated yet.")

    try:
        # Get mean fluence for this zone (µW/cm²)
        fluence = float(zone.values.mean()) if zone.values is not None else 0.0

        # Use provided species list or fall back to defaults
        species_list = [s.strip() for s in species.split(",")] if species else TARGET_SPECIES

        # Batch by species - one call per log level (3 calls instead of 9)
        log_results = {
            func: session.room.average_value(zone_id=zone_id, function=func, species=species_list)
            for func in ('log1', 'log2', 'log3')
        }

        def _get_time(func, sp):
            results = log_results.get(func)
            if not results:
                return None
            val = results.get(sp)
            # Return None for NaN, infinity, or None values (can't serialize inf to JSON)
            if val is None or np.isnan(val) or np.isinf(val):
                return None
            return float(val)

        # Build rows from results
        rows = [
            DisinfectionRow(
                species=sp,
                seconds_to_90=_get_time('log1', sp),
                seconds_to_99=_get_time('log2', sp),
                seconds_to_99_9=_get_time('log3', sp),
            )
            for sp in species_list
        ]

        return DisinfectionTableResponse(
            rows=rows,
            air_changes=session.room.air_changes,
            fluence=fluence,
        )

    except Exception as e:
        _log_and_raise("Failed to get disinfection table", e)


@router.get("/survival-plot")
@serialized_plotting
def get_survival_plot(
    session: InitializedSessionDep,
    zone_id: str = WHOLE_ROOM_FLUENCE,
    theme: str = "dark",
    dpi: int = 100,
    species: str = None
):
    """
    Get survival plot as PNG image.

    Shows survival fraction over time for key pathogens.

    Requires X-Session-ID header.
    """
    zone = session.room.calc_zones.get(zone_id)
    if zone is None:
        raise HTTPException(status_code=404, detail=f"Zone {zone_id} not found")

    if zone.values is None:
        raise HTTPException(status_code=400, detail="Zone has not been calculated yet.")

    try:
        colors = get_theme_colors(theme)
        bg_color = colors['bg_color']
        text_color = colors['text_color']

        style = 'default' if theme == 'light' else 'dark_background'
        fig = None
        try:
            with plt.style.context(style):
                # Use provided species list or fall back to defaults
                species_list = [s.strip() for s in species.split(",")] if species else TARGET_SPECIES
                # Generate survival plot for target species (larger size)
                fig = session.room.survival_plot(zone_id=zone_id, species=species_list, figsize=(10, 6))

                # Apply base theme
                fig.patch.set_facecolor(bg_color)
                for ax in fig.get_axes():
                    ax.set_facecolor(bg_color)
                    ax.tick_params(colors=text_color, labelsize=16)
                    ax.xaxis.label.set_color(text_color)
                    ax.xaxis.label.set_fontsize(18)
                    ax.yaxis.label.set_color(text_color)
                    ax.yaxis.label.set_fontsize(18)
                    for spine in ax.spines.values():
                        spine.set_edgecolor(text_color)
                    # Move legend inside the plot with larger font
                    legend = ax.get_legend()
                    if legend:
                        legend.set_bbox_to_anchor(None)
                        ax.legend(loc='upper right', fontsize=16)
                    # Round fluence in title to 2 decimal places and wrap before "at"
                    title = ax.get_title()
                    if title:
                        title = re.sub(
                            r'(\d+\.\d{3,})(\s*µW/cm²)',
                            lambda m: f'{float(m.group(1)):.2f}{m.group(2)}',
                            title
                        )
                        if ' at ' in title:
                            title = title.replace(' at ', '\nat ', 1)
                        ax.set_title(title, color=text_color, fontsize=20)

                # Convert to base64
                buf = io.BytesIO()
                fig.savefig(buf, format='png', dpi=dpi, bbox_inches='tight',
                            facecolor=bg_color, edgecolor='none')
                buf.seek(0)

            image_base64 = base64.b64encode(buf.read()).decode('utf-8')

            return {
                "image_base64": image_base64,
                "content_type": "image/png"
            }
        finally:
            if fig is not None:
                plt.close(fig)

    except Exception as e:
        _log_and_raise("Failed to generate survival plot", e)


# ============================================================
# Project Save/Load Endpoints
# ============================================================

@router.get("/save")
def save_session(session: InitializedSessionDep):
    """
    Save the session Project to a .guv file format.

    Uses Project.save() which produces a JSON file with:
    - guv-calcs_version: version of guv_calcs used
    - timestamp: when the file was saved
    - format: "project"
    - data: project configuration including rooms, lamps, zones, and surfaces

    Room is saved in whatever units the session is currently using.

    Returns the .guv file content as JSON.

    Requires X-Session-ID header.
    """
    try:
        logger.info("Saving session Project to .guv format...")
        guv_content = session.project.save()

        return Response(
            content=guv_content,
            media_type="application/json",
            headers={
                "Content-Disposition": "attachment; filename=project.guv"
            }
        )

    except Exception as e:
        _log_and_raise("Save failed", e)


@router.post("/load", response_model=LoadSessionResponse)
def load_session(request: dict, session: SessionCreateDep):
    """
    Load a session Project from .guv file data.

    Uses Project.load() to parse the file and create a Project instance.
    Handles both new project format and legacy single-room format files.
    The loaded Project replaces the current session (auto-creates session if needed).

    Returns the full room state so the frontend can update its store.

    Requires X-Session-ID header.
    """
    with locked_session(session):
        try:
            logger.info(f"Loading session {session.id[:8]}... Project from .guv file...")

            # Project.load() accepts the raw file content (dict or JSON string)
            # and handles both project-format and legacy room-format files
            session.project = Project.load(request)
            if not is_supported(session.room.units):
                # guv_calcs knows more units (yards) than the app exposes
                logger.info(f"Converting loaded room from {session.room.units} to {DEFAULT_UNITS}")
                session.room.set_units(DEFAULT_UNITS)
                session.project.units = DEFAULT_UNITS
            loaded_units = str(session.room.units)
            logger.info(f"Project.load() succeeded: {session.room.x}x{session.room.y}x{session.room.z} ({loaded_units})")

            # Legacy files store preset lamps by display name only (e.g.
            # 'USHIO B1.5 (PREVIEW)'); re-link them to the real presets so
            # they aren't reported as custom lamps
            relink_legacy_preset_lamps(session.room, request)

            # Build lamp list with IDs (use .items() since lamps is a dict-like Registry)
            loaded_lamps = []
            for lamp_id, lamp in session.room.lamps.items():
                loaded_lamps.append(_lamp_to_loaded(lamp, lamp_id))

            # Build zone list with IDs
            loaded_zones = []
            for zone_id, zone in session.room.calc_zones.items():
                loaded_zones.append(_zone_to_loaded(zone, zone_id, session.room))

            loaded_objects = [_object_to_state(obj) for obj in session.room.objects.values()]

            # Build room config
            # Get reflectances from room surfaces (each Surface has an .R value)
            reflectances = None
            if hasattr(session.room, 'surfaces') and session.room.surfaces:
                reflectances = {name: surf.R for name, surf in session.room.surfaces.items()}

            ref_manager = session.room.ref_manager if hasattr(session.room, 'ref_manager') else None

            geometry = room_geometry(session.room)
            loaded_room = LoadedRoom(
                x=geometry.x,
                y=geometry.y,
                z=geometry.z,
                shape=geometry.shape,
                vertices=geometry.vertices,
                wall_ids=geometry.wall_ids,
                units=loaded_units,
                standard=_standard_to_label(session.room.standard),
                precision=session.room.precision,
                # Use ref_manager.enabled (room.enable_reflectance is a method, not property)
                enable_reflectance=ref_manager.enabled if ref_manager else False,
                reflectances=reflectances,
                air_changes=getattr(session.room, 'air_changes', 1.0),
                ozone_decay_constant=getattr(session.room, 'ozone_decay_constant', 2.5),
                colormap=getattr(session.room, 'colormap', None),
            )

            logger.info(f"Session loaded: {len(loaded_lamps)} lamps, {len(loaded_zones)} zones")

            return LoadSessionResponse(
                success=True,
                message="Session loaded from file",
                room=loaded_room,
                lamps=loaded_lamps,
                zones=loaded_zones,
                objects=loaded_objects,
            )

        except Exception as e:
            _log_and_raise("Load failed", e)


# ============================================================
# Safety Compliance Check (check_lamps)
# ============================================================

@router.post("/check-lamps", response_model=CheckLampsResponse)
def check_lamps_session(session: InitializedSessionDep):
    """
    Run safety compliance check on all lamps in the session.

    Uses room.check_lamps() which performs:
    1. Individual lamp compliance - checks if each lamp exceeds skin/eye TLVs
    2. Combined dose compliance - checks if all lamps together exceed limits
    3. Dimmed installation compliance - checks if applying dimming achieves compliance
    4. Missing spectrum warnings - warns if non-LPHG lamps lack spectral data

    Returns comprehensive compliance status, per-lamp results, and warnings.

    Requires X-Session-ID header.
    """
    room = session.room
    skin = room.calc_zones.get(SKIN_LIMITS)
    eye = room.calc_zones.get(EYE_LIMITS)
    if not skin or not eye or skin.get_values() is None or eye.get_values() is None:
        raise HTTPException(status_code=409, detail="Safety zones not yet calculated")

    try:
        logger.info(f"Running check_lamps on session {session.id[:8]}... Room...")
        # Left unlocked: check_lamps() is read-only (returns a result object,
        # mutates nothing). If guv_calcs ever makes it mutate, wrap in locked_session.
        result = room.check_lamps()

        # guv_calcs lamp ids are the frontend ids (Session no longer maintains
        # a separate id-mapping layer), so results can be keyed directly.
        lamp_results_response: Dict[str, LampComplianceResultResponse] = {}
        for guv_lamp_id, lamp_result in result.lamp_results.items():
            frontend_id = guv_lamp_id
            lamp_results_response[frontend_id] = LampComplianceResultResponse(
                lamp_id=frontend_id,
                lamp_name=lamp_result.lamp_name,
                skin_dose_max=lamp_result.skin_dose_max,
                eye_dose_max=lamp_result.eye_dose_max,
                skin_tlv=lamp_result.skin_tlv,
                eye_tlv=lamp_result.eye_tlv,
                skin_dimming_required=lamp_result.skin_dimming_required,
                eye_dimming_required=lamp_result.eye_dimming_required,
                is_skin_compliant=lamp_result.is_skin_compliant,
                is_eye_compliant=lamp_result.is_eye_compliant,
                skin_near_limit=getattr(lamp_result, 'skin_near_limit', False),
                eye_near_limit=getattr(lamp_result, 'eye_near_limit', False),
                missing_spectrum=lamp_result.missing_spectrum,
            )

        # Convert warnings to response format with frontend IDs
        warnings_response: List[SafetyWarningResponse] = []
        for warning in result.warnings:
            frontend_lamp_id = warning.lamp_id or None
            warnings_response.append(SafetyWarningResponse(
                level=str(warning.level),
                message=warning.message,
                lamp_id=frontend_lamp_id,
            ))

        # Weighted exposure under each standard, for hours-to-limit under both at once
        tlv_fraction_by_standard: Dict[str, TlvFraction] = {}
        for key, standard in (("ACGIH", PhotStandard.ACGIH), ("ICNIRP", PhotStandard.ICNIRP)):
            fraction = _tlv_fraction(room, standard)
            if fraction is not None:
                tlv_fraction_by_standard[key] = fraction

        logger.info(f"check_lamps completed: status={result.status}, "
                     f"lamps_checked={len(room.lamps)}")

        return CheckLampsResponse(
            status=str(result.status),
            lamp_results=lamp_results_response,
            warnings=warnings_response,
            max_skin_dose=result.max_skin_dose,
            max_eye_dose=result.max_eye_dose,
            is_skin_compliant=getattr(result, 'is_skin_compliant', True),
            is_eye_compliant=getattr(result, 'is_eye_compliant', True),
            skin_near_limit=getattr(result, 'skin_near_limit', False),
            eye_near_limit=getattr(result, 'eye_near_limit', False),
            skin_dimming_for_compliance=result.skin_dimming_for_compliance,
            eye_dimming_for_compliance=result.eye_dimming_for_compliance,
            tlv_fraction_by_standard=tlv_fraction_by_standard,
        )

    except Exception as e:
        _log_and_raise("check_lamps failed", e)


# ============================================================
# Position Check / Nudge Endpoints
# ============================================================

@router.post("/check-positions", response_model=PositionWarningsResponse)
def check_positions_session(session: InitializedSessionDep):
    """
    Check lamp and zone positions against room boundaries.

    Lightweight pre-calculation check — does not require calculated zones.
    Returns warnings for any items that extend outside the room.
    """
    room = session.room
    warnings: List[PositionWarningItem] = []

    try:
        # guv_calcs registry ids are the frontend ids, so warnings can be
        # keyed directly without a reverse id lookup.
        # Check lamp positions
        lamp_warnings = room.lamps.get_position_warnings()
        for lamp_id, msg in lamp_warnings.items():
            if msg is not None:
                display_name = getattr(
                    session.room.lamps.get(lamp_id), 'name', None
                ) or lamp_id
                warnings.append(PositionWarningItem(
                    id=lamp_id,
                    name=display_name,
                    message=f"{display_name} fixture exceeds room boundaries.",
                ))

        # Check zone positions
        zone_warnings = room.calc_zones.get_position_warnings()
        for zone_id, msg in zone_warnings.items():
            if msg is not None:
                zone = session.room.calc_zones.get(zone_id)
                display_name = getattr(zone, 'name', None) or zone_id
                warnings.append(PositionWarningItem(
                    id=zone_id,
                    name=display_name,
                    message=f"{display_name} extends outside the room.",
                ))

        # Check object positions
        object_warnings = room.objects.get_position_warnings()
        for object_id, msg in object_warnings.items():
            if msg is not None:
                obj = session.room.objects.get(object_id)
                display_name = getattr(obj, 'name', None) or object_id
                warnings.append(PositionWarningItem(
                    id=object_id,
                    name=display_name,
                    message=f"{display_name} extends outside the room.",
                ))

        logger.info(f"check_positions: {len(warnings)} warnings")
        return PositionWarningsResponse(warnings=warnings)

    except Exception as e:
        _log_and_raise("check_positions failed", e)


@router.post("/nudge-into-bounds", response_model=NudgeIntoBoundsResponse)
def nudge_into_bounds_session(session: InitializedSessionDep):
    """
    Nudge all out-of-bounds lamps and zones into the room.

    Returns new positions for every item that moved, plus state hashes.
    """
    room = session.room

    with locked_session(session):
        try:
            # guv_calcs registry ids are the frontend ids, so moved items can
            # be keyed directly without a reverse id lookup.
            # Nudge lamps
            moved_lamps = room.lamps.nudge_into_bounds()
            lamps_response: List[NudgedLampPosition] = []
            for lamp_id, lamp in moved_lamps.items():
                lamps_response.append(NudgedLampPosition(
                    id=lamp_id,
                    x=lamp.x, y=lamp.y, z=lamp.z,
                    aimx=lamp.aimx, aimy=lamp.aimy, aimz=lamp.aimz,
                ))

            # Nudge zones. A wall plane is left alone: a drawn outline that no
            # longer fits its wall is kept (and flagged by the client), and a
            # floor-plane shift would push a plane on an angled wall off it.
            registry = room.calc_zones
            room_dims = registry.dims() if registry.dims is not None else None
            moved_zones = {}
            if room_dims is not None:
                for zone_id, zone in registry.items():
                    if not hasattr(zone, 'nudge_into_bounds') or wall_state_of(zone, room) is not None:
                        continue
                    if zone.nudge_into_bounds(room_dims):
                        moved_zones[zone_id] = zone
            zones_response: List[NudgedZonePosition] = []
            for zone_id, zone in moved_zones.items():
                zone_type = zone.calctype.lower()
                nudged = NudgedZonePosition(id=zone_id, type=zone_type)

                if zone_type == "plane":
                    nudged.x1 = getattr(zone, 'x1', None)
                    nudged.x2 = getattr(zone, 'x2', None)
                    nudged.y1 = getattr(zone, 'y1', None)
                    nudged.y2 = getattr(zone, 'y2', None)
                    nudged.height = getattr(zone, 'height', None)
                elif zone_type == "point":
                    nudged.x = zone.position[0]
                    nudged.y = zone.position[1]
                    nudged.z = zone.position[2]
                    nudged.aim_x = zone.aim_point[0]
                    nudged.aim_y = zone.aim_point[1]
                    nudged.aim_z = zone.aim_point[2]
                else:  # volume
                    nudged.x1 = getattr(zone, 'x1', None)
                    nudged.x2 = getattr(zone, 'x2', None)
                    nudged.y1 = getattr(zone, 'y1', None)
                    nudged.y2 = getattr(zone, 'y2', None)
                    nudged.z_min = getattr(zone, 'z1', None)
                    nudged.z_max = getattr(zone, 'z2', None)
                nudged.vertices = zone_outline(zone)
                apply_wall_state(nudged, zone, room)

                zones_response.append(nudged)

            # Nudge objects
            moved_objects = room.objects.nudge_into_bounds()
            objects_response: List[NudgedObjectPosition] = []
            for object_id, obj in moved_objects.items():
                objects_response.append(NudgedObjectPosition(
                    id=object_id, x=obj.x, y=obj.y, z=obj.z,
                ))

            state_hashes = StateHashesResponse(
                calc_state=room.get_calc_state(),
                update_state=room.get_update_state(),
            )

            logger.info(f"nudge_into_bounds: {len(lamps_response)} lamps, "
                         f"{len(zones_response)} zones, {len(objects_response)} objects moved")

            return NudgeIntoBoundsResponse(
                lamps=lamps_response,
                zones=zones_response,
                objects=objects_response,
                state_hashes=state_hashes,
            )

        except Exception as e:
            _log_and_raise("nudge_into_bounds failed", e)
