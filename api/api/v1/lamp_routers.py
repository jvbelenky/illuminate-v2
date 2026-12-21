"""
Lamp management endpoints.

Lamp Types:
- "Krypton chloride (222 nm)" (default): Select from built-in presets or upload custom files
- "Low-pressure mercury (254 nm)": Requires custom .ies file upload (monochromatic, no spectrum needed)
"""

from __future__ import annotations

from typing import List, Optional, Dict, Any, Literal
from enum import Enum
import io
import asyncio
import base64
import threading
import urllib.request
from functools import lru_cache
import numpy as np
import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt

from starlette.concurrency import run_in_threadpool
from fastapi import APIRouter, HTTPException, Query, Response, UploadFile, File, status
from pydantic import BaseModel, Field

from guv_calcs.lamp import Lamp, LampUnitType, PhotometricAxis  # type: ignore
from guv_calcs import to_polar  # type: ignore
from guv_calcs.units import convert_length  # type: ignore
from guv_calcs.safety import PhotStandard  # type: ignore
from guv_calcs.lamp.lamp_configs import resolve_keyword  # type: ignore

from .utils import fig_to_base64, get_theme_colors, apply_theme, serialized_plotting
from .utils.lamp_content import lamp_content_hash
from .session_schemas import TlvLimits, PhotometricAxisToken
from .units import LengthUnit, DEFAULT_UNITS
from .session_helpers import _read_and_validate_upload, _log_and_raise
from .lamp_session_routers import (
    MAX_IES_FILE_SIZE,
    MAX_SPECTRUM_FILE_SIZE,
    _validate_ies_content,
    _validate_spectrum_extension,
    _spectrum_from_bytes,
)

try:
    from scipy.spatial import Delaunay
except ImportError:
    Delaunay = None

from guv_calcs.lamp import get_valid_keys  # type: ignore

VALID_LAMPS = get_valid_keys()

import logging
logger = logging.getLogger(__name__)


# ----------------------------
# Report URL Cache (probed once at startup)
# ----------------------------
REPORT_URLS: Dict[str, str] = {}

# Each preset's report on reports.osluv.org, by assay id. Matched to the preset
# by its IES data (each assay's IES is identical to the bundled one), not by
# name. Startup checks each page is still up; one the site removes drops out.
OSLUV_REPORT_BASE = "https://reports.osluv.org/assay"
OSLUV_REPORTS: Dict[str, str] = {
    "aerolamp": "27c4ca60-0da7-4669-8cc7-36746a06fb62",
    "beacon": "b00e6efc-a325-414c-ac2d-85ece848746f",
    "lumenizer_zone": "1e85a0e8-4704-4e11-afd2-8472ced14c89",
    "nukit_torch_v1": "9b03c8ee-745b-467e-a152-e270217ae50b",  # "NuKit Torch R2 3v7" there
    "sterilray": "f512edd9-08a0-4892-9396-bcf375f0d120",
    "uvpro222_b1": "e19b7def-1ae1-47ed-b847-44fb3c231b3f",
    "uvpro222_b2": "73960dbb-abb7-45ed-bd57-5c706636ca15",
    "visium": "1095d225-bc5c-4051-8d4e-338ec263745d",
}

# Reports illuminate serves itself, for fixtures whose report isn't on
# reports.osluv.org. Each file lives in ui/static/reports/; the value is its
# path relative to the app's base path (the UI resolves it against the base,
# so /test deploys link correctly). These take precedence over the probe.
LOCAL_REPORTS: Dict[str, str] = {
    "faruv_krypton_11": "reports/faruv_krypton_11.pdf",
    "faruv_krypton_36": "reports/faruv_krypton_36.pdf",
    "nukit_torch_go": "reports/nukit_torch_go.pdf",
    # One Intertek report covers the whole Cirrus range
    "airia_aa_c_100": "reports/airia_cirrus_intertek.pdf",
    "airia_aa_c_200": "reports/airia_cirrus_intertek.pdf",
    "airia_aa_c_350": "reports/airia_cirrus_intertek.pdf",
    "airia_aa_c_1400": "reports/airia_cirrus_intertek.pdf",
    "airia_aa_c_2300": "reports/airia_cirrus_intertek.pdf",
}


def osluv_report_url(lamp_key: str) -> str:
    return f"{OSLUV_REPORT_BASE}/{OSLUV_REPORTS[lamp_key]}/"


def _init_report_urls():
    """Check once, at startup, which reports.osluv.org reports are up."""
    for lamp_key in OSLUV_REPORTS:
        if lamp_key in LOCAL_REPORTS or lamp_key not in VALID_LAMPS:
            continue
        url = osluv_report_url(lamp_key)
        try:
            req = urllib.request.Request(url, method='HEAD')
            with urllib.request.urlopen(req, timeout=5) as response:
                if response.status == 200:
                    REPORT_URLS[lamp_key] = url
        except Exception:
            pass
    logger.info(f"Report URL probe complete: {len(REPORT_URLS)}/{len(OSLUV_REPORTS)} reports.osluv.org reports available")

# Run report URL probe in background thread at module load
threading.Thread(target=_init_report_urls, daemon=True).start()

lamp_router = APIRouter()


# ----------------------------
# Lamp Type Definitions
# ----------------------------

class LampType(str, Enum):
    KRCL_222 = "Krypton chloride (222 nm)"
    LP_254 = "Low-pressure mercury (254 nm)"
    OTHER = "Other (custom wavelength)"


# Human-readable names for the built-in lamps. A preset guv-calcs marks
# legacy (a retired product) says so in its name and sorts last.
LAMP_DISPLAY_NAMES: Dict[str, str] = {
    "aerolamp": "Aerolamp DevKit",
    "airia_aa_c_100": "AiriA Cirrus AA-C-100",
    "airia_aa_c_200": "AiriA Cirrus AA-C-200",
    "airia_aa_c_350": "AiriA Cirrus AA-C-350",
    "airia_aa_c_1400": "AiriA Cirrus AA-C-1400",
    "airia_aa_c_2300": "AiriA Cirrus AA-C-2300",
    "beacon": "Beacon (Legacy)",
    "faruv_krypton_11": "Far UV Krypton-11",
    "faruv_krypton_36": "Far UV Krypton-36",
    "lumenizer_zone": "Lumenizer Zone",
    "nukit_lantern": "NuKit Lantern",
    "nukit_torch_go": "NuKit Torch Go",
    "nukit_torch_v1": "NuKit Torch v1 (Legacy)",
    "sterilray": "Sterilray Germbuster Sabre",
    "ushio_b1": "USHIO B1",
    "ushio_b1.5": "USHIO B1.5",
    "uvpro222_b1": "UVPro222 B1",
    "uvpro222_b2": "UVPro222 B2",
    "visium": "Visium",
}

# Special option for custom file upload
CUSTOM_LAMP_KEY = "custom"


# ----------------------------
# Schemas
# ----------------------------

class LampTypeInfo(BaseModel):
    """Information about a lamp type"""
    id: str
    name: str
    wavelength: int
    requires_custom_ies: bool = Field(description="Whether custom .ies file upload is required")
    has_presets: bool = Field(description="Whether built-in presets are available")


class LampPresetInfo(BaseModel):
    """Information about a built-in lamp preset"""
    id: str = Field(description="Keyword used with Lamp.from_keyword")
    name: str = Field(description="Human-readable display name")
    lamp_type: str = Field(default="Krypton chloride (222 nm)")
    wavelength: int = Field(default=222)
    has_ies: bool = Field(default=True)
    has_spectrum: bool = Field(default=True)
    default_placement_mode: Optional[str] = Field(default=None, description="Default placement mode from lamp config")
    legacy: bool = Field(default=False, description="A retired product, kept so older projects still load")


class LampSelectionOptions(BaseModel):
    """Available options for lamp selection"""
    lamp_types: List[LampTypeInfo]
    presets: List[LampPresetInfo] = Field(description="Built-in presets of every lamp type, legacy ones last")
    presets_222nm: List[LampPresetInfo] = Field(
        description="Deprecated: the 222 nm entries of `presets`, kept so pages loaded before 0.7.0 still list their fixtures",
        deprecated=True,
    )


# ----------------------------
# Pre-built Presets List (computed once at module level)
# ----------------------------
def _preset_wavelength(config: dict) -> int:
    return int(round(config.get("peak_wavelength") or 222))


def _build_presets() -> List[LampPresetInfo]:
    """Build presets list once. Called at module level after schema classes are defined."""
    presets = []
    for lamp_key in VALID_LAMPS:
        _, config = resolve_keyword(lamp_key)
        wavelength = _preset_wavelength(config)
        presets.append(LampPresetInfo(
            id=lamp_key,
            name=LAMP_DISPLAY_NAMES.get(lamp_key, lamp_key.replace("_", " ").title()),
            lamp_type=LampType.LP_254.value if wavelength == 254 else LampType.KRCL_222.value,
            wavelength=wavelength,
            has_ies=True,
            has_spectrum=config.get("spectrum_file") is not None,
            default_placement_mode=config.get("placement", {}).get("mode"),
            legacy=bool(config.get("legacy", False)),
        ))
    # Current products first, retired ones at the bottom; each part keeps the
    # catalog's (alphabetical) order.
    return sorted(presets, key=lambda p: p.legacy)

_PRESETS = _build_presets()


# ----------------------------
# Endpoints
# ----------------------------

@lamp_router.get(
    "/lamps/types",
    summary="Get available lamp types",
    description="Returns the available lamp types and their requirements.",
    response_model=List[LampTypeInfo],
)
def get_lamp_types():
    """Get the available lamp types."""
    return [
        LampTypeInfo(
            id="krcl_222",
            name="Krypton chloride (222 nm)",
            wavelength=222,
            requires_custom_ies=False,
            has_presets=True,
        ),
        LampTypeInfo(
            id="lp_254",
            name="Low-pressure mercury (254 nm)",
            wavelength=254,
            requires_custom_ies=False,
            has_presets=True,
        ),
        LampTypeInfo(
            id="other",
            name="Other (custom wavelength)",
            wavelength=0,
            requires_custom_ies=True,
            has_presets=False,
        ),
    ]


@lamp_router.get(
    "/lamps/presets",
    summary="Get available lamp presets",
    description=(
        "Returns the built-in lamp presets (222 nm KrCl and 254 nm LP Hg) available for selection. "
        "These can be loaded directly using their ID with Lamp.from_keyword."
    ),
    response_model=List[LampPresetInfo],
)
def get_lamp_presets():
    """Get the available built-in lamp presets."""
    return list(_PRESETS)


@lamp_router.get(
    "/lamps/options",
    summary="Get all lamp selection options",
    description=(
        "Returns all available lamp types and presets in a single response. "
        "Use this to populate lamp selection UI components."
    ),
    response_model=LampSelectionOptions,
)
def get_lamp_options():
    """Get all lamp selection options for UI population."""
    presets = get_lamp_presets()
    return LampSelectionOptions(
        lamp_types=get_lamp_types(),
        presets=presets,
        presets_222nm=[p for p in presets if p.wavelength == 222],
    )


@lamp_router.get(
    "/lamps/presets/{preset_id}",
    summary="Get details about a specific preset",
    description="Returns detailed information about a built-in lamp preset.",
)
def get_preset_details(preset_id: str):
    """Get details about a specific lamp preset."""
    if preset_id == CUSTOM_LAMP_KEY:
        return {
            "id": CUSTOM_LAMP_KEY,
            "name": "Custom lamp",
            "description": "Upload your own .ies file and optionally a spectrum .csv file",
            "lamp_type": "Krypton chloride (222 nm)",
            "wavelength": 222,
            "requires_ies_upload": True,
            "requires_spectrum_upload": False,
        }

    if preset_id.lower() not in VALID_LAMPS:
        raise HTTPException(
            status_code=404,
            detail=f"Preset '{preset_id}' not found. Valid presets: {VALID_LAMPS}"
        )

    info = next(p for p in _PRESETS if p.id == preset_id.lower())
    data = "IES and spectrum data" if info.has_spectrum else "IES data"

    return {
        "id": info.id,
        "name": info.name,
        "description": f"Built-in {info.lamp_type} lamp with pre-loaded {data}",
        "lamp_type": info.lamp_type,
        "wavelength": info.wavelength,
        "legacy": info.legacy,
        "load_method": "Lamp.from_keyword",
        "requires_ies_upload": False,
        "requires_spectrum_upload": False,
    }


@lamp_router.get(
    "/lamps/validate-preset/{preset_id}",
    summary="Validate a preset ID",
    description="Check if a preset ID is valid and can be used with Lamp.from_keyword.",
)
def validate_preset(preset_id: str):
    """Validate that a preset ID exists."""
    is_valid = preset_id.lower() in VALID_LAMPS
    return {
        "preset_id": preset_id,
        "valid": is_valid,
        "message": "Valid preset" if is_valid else f"Invalid preset. Valid options: {VALID_LAMPS}",
    }


# ----------------------------
# Photometric Web Data
# ----------------------------

class PhotometricWebRequest(BaseModel):
    """Request parameters for photometric web generation."""
    preset_id: str = Field(..., description="Preset lamp ID (e.g., 'beacon', 'ushio_b1')")
    scaling_factor: float = Field(1.0, ge=0, description="Intensity scaling factor")
    units: LengthUnit = Field(DEFAULT_UNITS, description="Length units of the inputs and outputs")
    # Optional source settings for surface point visualization
    source_density: Optional[int] = Field(None, description="Source discretization density")
    source_width: Optional[float] = Field(None, description="Source width")
    source_length: Optional[float] = Field(None, description="Source length")


class PhotometricWebResponse(BaseModel):
    """Photometric web mesh data for 3D visualization."""
    vertices: List[List[float]] = Field(description="List of [x, y, z] vertex coordinates")
    triangles: List[List[int]] = Field(description="List of [i, j, k] triangle indices")
    aim_line: List[List[float]] = Field(description="[[start_x, start_y, start_z], [end_x, end_y, end_z]]")
    surface_points: List[List[float]] = Field(description="List of [x, y, z] surface point coordinates")
    fixture_bounds: Optional[List[List[float]]] = Field(None, description="List of 8 [x, y, z] corners defining fixture bounding box, or null if no dimensions")
    color: str = Field(description="Suggested color for the lamp mesh")


@lru_cache(maxsize=64)
def _compute_photometric_web(
    preset_id: str,
    scaling_factor: float,
    source_density: Optional[int],
    source_width: Optional[float],
    source_length: Optional[float],
    units: str = "meters",
) -> dict:
    """Compute photometric web data for a preset lamp. Cached by arguments.

    source_width/source_length are expected in the caller's units. Inputs are
    converted to meters for the lamp, and all spatial outputs are converted
    back to the caller's units.
    """
    lamp = Lamp.from_keyword(
        preset_id,
        x=0, y=0, z=0,
        aimx=0, aimy=0, aimz=-1,
        scaling_factor=scaling_factor,
    )

    # Convert input dimensions from caller's units to meters (lamp's native units)
    input_factor = convert_length(units, "meters", 1.0)

    if source_density is not None:
        lamp.surface.source_density = source_density
    if source_width is not None:
        lamp.surface.width = source_width * input_factor
    if source_length is not None:
        lamp.surface.length = source_length * input_factor

    init_scale = lamp.values.max()
    coords = lamp.transform_to_world(lamp.photometric_coords, scale=init_scale)
    power_scale = lamp.get_total_power() / 100.0
    coords = (coords.T - lamp.position) * power_scale
    x, y, z = coords.T

    Theta, Phi, R = to_polar(*lamp.photometric_coords.T)
    tri = Delaunay(np.column_stack((Theta.flatten(), Phi.flatten())))

    # Unit conversion factor: the lamp is always created in meters, so
    # convert all spatial outputs to the requested units.
    uf = convert_length("meters", units, 1.0)

    vertices = [[float(x[i] * uf), float(y[i] * uf), float(z[i] * uf)] for i in range(len(x))]
    triangles = [[int(tri.simplices[i, 0]), int(tri.simplices[i, 1]), int(tri.simplices[i, 2])]
                 for i in range(len(tri.simplices))]
    aim_line = [[0.0, 0.0, 0.0], [0.0, 0.0, -1.0 * uf]]

    try:
        raw_surface_points = lamp.surface.surface_points
        if raw_surface_points is not None and len(raw_surface_points) > 0:
            if raw_surface_points.ndim == 1:
                surface_points = [[float(v * uf) for v in raw_surface_points.tolist()]]
            else:
                surface_points = [[float(p[0] * uf), float(p[1] * uf), float(p[2] * uf)] for p in raw_surface_points]
        else:
            surface_points = [[0.0, 0.0, 0.0]]
    except Exception as e:
        logger.warning(f"Failed to get surface points for {preset_id}: {e}")
        surface_points = [[0.0, 0.0, 0.0]]

    fixture_bounds = None
    try:
        if lamp.fixture.has_dimensions:
            corners = lamp.geometry.get_bounding_box_corners()
            fixture_bounds = [[float(c[0] * uf), float(c[1] * uf), float(c[2] * uf)] for c in corners]
    except Exception as e:
        logger.warning(f"Failed to get fixture bounds for {preset_id}: {e}")

    return {
        "vertices": vertices,
        "triangles": triangles,
        "aim_line": aim_line,
        "surface_points": surface_points,
        "fixture_bounds": fixture_bounds,
        "color": "#cc61ff",
    }


@lamp_router.post(
    "/lamps/photometric-web",
    summary="Get photometric web data for a preset lamp",
    description=(
        "Returns mesh data for rendering a lamp's photometric web in 3D. "
        "The mesh is centered at origin pointing down (-Z). Apply position "
        "and rotation transforms client-side for efficiency. "
        "Only re-fetch when preset_id or scaling_factor changes."
    ),
    response_model=PhotometricWebResponse,
)
def get_preset_photometric_web(request: PhotometricWebRequest):
    """Get photometric web mesh data for a preset lamp (centered at origin)."""
    if Delaunay is None:
        raise HTTPException(
            status_code=500,
            detail="scipy is required for photometric web visualization"
        )

    preset_id = request.preset_id.lower()
    if preset_id not in VALID_LAMPS:
        raise HTTPException(
            status_code=400,
            detail=f"Invalid preset_id '{preset_id}'. Valid options: {VALID_LAMPS}"
        )

    try:
        data = _compute_photometric_web(
            preset_id,
            request.scaling_factor,
            request.source_density,
            request.source_width,
            request.source_length,
            request.units,
        )
        return PhotometricWebResponse(**data)

    except Exception as e:
        logger.error(f"Failed to compute photometric web for preset {preset_id}: {e}")
        raise HTTPException(
            status_code=500,
            detail=f"Failed to compute photometric web: {str(e)}"
        )


# ----------------------------
# Lamp Info Endpoint (for popup)
# ----------------------------

class LampInfoResponse(BaseModel):
    """Complete lamp information for popup display."""
    preset_id: str
    name: str
    total_power_mw: float
    tlv_acgih: TlvLimits
    tlv_icnirp: TlvLimits
    photometric_plot_base64: str  # PNG as base64
    spectrum_plot_base64: Optional[str] = None  # PNG as base64, None if no spectrum
    spectrum_linear_plot_base64: Optional[str] = None
    spectrum_log_plot_base64: Optional[str] = None
    has_spectrum: bool
    report_url: Optional[str] = None  # URL to full report if available
    # Hi-res (300 DPI) versions
    photometric_plot_hires_base64: Optional[str] = None
    spectrum_plot_hires_base64: Optional[str] = None
    spectrum_linear_plot_hires_base64: Optional[str] = None
    spectrum_log_plot_hires_base64: Optional[str] = None


@serialized_plotting
def _generate_photometric_plot(lamp, theme, dpi):
    """Generate photometric polar plot for a lamp."""
    # Brighter line colors for dark backgrounds
    DARK_LINE_REMAP = {
        'red': '#ff6b6b',
        'blue': '#6ba3ff',
        'purple': '#c880ff',
    }
    colors = get_theme_colors(theme)
    bg_color = colors['bg_color']
    is_dark = theme != 'light'
    fig = None
    try:
        result = lamp.plot_ies()
        fig = result[0] if isinstance(result, tuple) else result
        apply_theme(fig, theme, grid=True)
        if is_dark:
            for ax in fig.axes:
                for line in ax.get_lines():
                    orig = line.get_color()
                    if orig in DARK_LINE_REMAP:
                        line.set_color(DARK_LINE_REMAP[orig])
        return fig_to_base64(fig, dpi=dpi, facecolor=bg_color,
                             bbox_inches='tight', pad_inches=0.1)
    except Exception as e:
        logger.warning(f"Failed to generate photometric plot: {e}")
        return ""
    finally:
        if fig is not None:
            plt.close(fig)


@serialized_plotting
def _generate_spectrum_plot(lamp, scale, theme, dpi):
    """Generate spectrum plot for a lamp at given scale."""
    colors = get_theme_colors(theme)
    bg_color = colors['bg_color']
    fig = None
    try:
        result = lamp.spectrum.plot(weights=True, yscale=scale)
        fig = result[0] if isinstance(result, tuple) else result
        apply_theme(fig, theme, grid=True)
        return fig_to_base64(fig, dpi=dpi, facecolor=bg_color,
                             bbox_inches='tight', pad_inches=0.1)
    except Exception as e:
        logger.warning(f"Failed to generate spectrum plot ({scale}): {e}")
        return None
    finally:
        if fig is not None:
            plt.close(fig)


@lru_cache(maxsize=128)
def _generate_preset_lamp_info(preset_id: str, theme: str, include_hires: bool) -> dict:
    """Generate and cache preset lamp info. Returns a dict matching LampInfoResponse fields.

    Keyed by (preset_id, theme, include_hires). Both spectrum scales are always
    generated so toggling is instant on the client.
    """
    lamp = Lamp.from_keyword(preset_id)
    display_name = LAMP_DISPLAY_NAMES.get(preset_id, preset_id.replace("_", " ").title())

    total_power = lamp.get_total_power()

    acgih_skin, acgih_eye = lamp.get_tlvs(PhotStandard.ACGIH)
    icnirp_skin, icnirp_eye = lamp.get_tlvs(PhotStandard.ICNIRP)

    # Generate photometric plot at 150 DPI
    photometric_plot = _generate_photometric_plot(lamp, theme, 150)

    # Generate both spectrum scales at 150 DPI
    has_spectrum = lamp.spectrum is not None
    spectrum_linear = None
    spectrum_log = None
    if has_spectrum:
        spectrum_linear = _generate_spectrum_plot(lamp, 'linear', theme, 150)
        spectrum_log = _generate_spectrum_plot(lamp, 'log', theme, 150)

    # Hi-res (300 DPI) versions
    photometric_hires = None
    spectrum_linear_hires = None
    spectrum_log_hires = None
    if include_hires:
        photometric_hires = _generate_photometric_plot(lamp, theme, 300)
        if has_spectrum:
            spectrum_linear_hires = _generate_spectrum_plot(lamp, 'linear', theme, 300)
            spectrum_log_hires = _generate_spectrum_plot(lamp, 'log', theme, 300)

    return {
        "preset_id": preset_id,
        "name": display_name,
        "total_power_mw": float(total_power),
        "tlv_acgih": {
            "skin": float(acgih_skin) if acgih_skin is not None else 0.0,
            "eye": float(acgih_eye) if acgih_eye is not None else 0.0,
        },
        "tlv_icnirp": {
            "skin": float(icnirp_skin) if icnirp_skin is not None else 0.0,
            "eye": float(icnirp_eye) if icnirp_eye is not None else 0.0,
        },
        "photometric_plot_base64": photometric_plot,
        "spectrum_plot_base64": spectrum_log,  # default to log scale
        "spectrum_linear_plot_base64": spectrum_linear,
        "spectrum_log_plot_base64": spectrum_log,
        "has_spectrum": has_spectrum,
        "photometric_plot_hires_base64": photometric_hires,
        "spectrum_plot_hires_base64": spectrum_log_hires,
        "spectrum_linear_plot_hires_base64": spectrum_linear_hires,
        "spectrum_log_plot_hires_base64": spectrum_log_hires,
    }


def _prewarm_cache():
    """Pre-generate all preset lamp info combinations in background."""
    for preset_id in VALID_LAMPS:
        for t in ('dark', 'light'):
            try:
                _generate_preset_lamp_info(preset_id, t, True)
            except Exception as e:
                logger.warning(f"Cache pre-warm failed for {preset_id}/{t}: {e}")
    logger.info("Preset lamp info cache pre-warm complete")

# Pre-warm cache in background thread at module load
threading.Thread(target=_prewarm_cache, daemon=True).start()


@lamp_router.get(
    "/lamps/info/{preset_id}",
    summary="Get complete lamp information for popup display",
    description=(
        "Returns comprehensive lamp information including photometric plot, "
        "spectrum plot, total power, and safety dose limits. "
        "Both spectrum scales and hi-res images are included by default."
    ),
    response_model=LampInfoResponse,
)
def get_lamp_info(
    preset_id: str,
    spectrum_scale: str = Query("log", description="Y-axis scale for spectrum plot: 'linear' or 'log' (sets spectrum_plot_base64)"),
    theme: str = Query("dark", description="Color theme for plots: 'light' or 'dark'"),
    dpi: int = Query(150, description="Ignored (kept for backward compat). Both 150 and 300 DPI are always returned."),
    include_hires: bool = Query(True, description="Include 300 DPI hi-res versions"),
) -> LampInfoResponse:
    """Get complete lamp information including plots."""
    preset_id_lower = preset_id.lower()
    if preset_id_lower not in VALID_LAMPS:
        raise HTTPException(
            status_code=404,
            detail=f"Preset '{preset_id}' not found. Valid presets: {VALID_LAMPS}"
        )

    try:
        data = _generate_preset_lamp_info(preset_id_lower, theme, include_hires)
        # Set spectrum_plot_base64 based on requested scale for backward compat
        result = dict(data)
        # Looked up per request, not cached: the reports.osluv.org probe runs
        # in the background and may finish after the cache is warmed.
        result['report_url'] = LOCAL_REPORTS.get(preset_id_lower) or REPORT_URLS.get(preset_id_lower)
        if spectrum_scale == 'linear' and result.get('spectrum_linear_plot_base64'):
            result['spectrum_plot_base64'] = result['spectrum_linear_plot_base64']
            result['spectrum_plot_hires_base64'] = result.get('spectrum_linear_plot_hires_base64')
        return LampInfoResponse(**result)
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Failed to get lamp info for {preset_id}: {e}")
        raise HTTPException(
            status_code=500,
            detail=f"Failed to get lamp info: {str(e)}"
        )


@lamp_router.get(
    "/lamps/download/ies/{preset_id}",
    summary="Download IES file for a preset lamp",
    description="Returns the IES photometric data file for the specified lamp preset.",
)
def download_lamp_ies(preset_id: str) -> Response:
    """Download IES file for a preset lamp."""
    preset_id_lower = preset_id.lower()
    if preset_id_lower not in VALID_LAMPS:
        raise HTTPException(
            status_code=404,
            detail=f"Preset '{preset_id}' not found. Valid presets: {VALID_LAMPS}"
        )

    try:
        lamp = Lamp.from_keyword(preset_id_lower)
        ies_bytes = lamp.save_ies(original=True)

        return Response(
            content=ies_bytes,
            media_type="application/octet-stream",
            headers={"Content-Disposition": f"attachment; filename={preset_id_lower}.ies"}
        )
    except Exception as e:
        logger.error(f"Failed to download IES for {preset_id}: {e}")
        raise HTTPException(
            status_code=500,
            detail=f"Failed to download IES file: {str(e)}"
        )


@lamp_router.get(
    "/lamps/download/spectrum/{preset_id}",
    summary="Download spectrum CSV for a preset lamp",
    description="Returns the spectral data as a CSV file for the specified lamp preset.",
)
def download_lamp_spectrum(preset_id: str) -> Response:
    """Download spectrum CSV for a preset lamp."""
    preset_id_lower = preset_id.lower()
    if preset_id_lower not in VALID_LAMPS:
        raise HTTPException(
            status_code=404,
            detail=f"Preset '{preset_id}' not found. Valid presets: {VALID_LAMPS}"
        )

    try:
        lamp = Lamp.from_keyword(preset_id_lower)

        if lamp.spectrum is None:
            raise HTTPException(
                status_code=404,
                detail=f"No spectrum data available for lamp '{preset_id}'"
            )

        csv_bytes = lamp.spectrum.to_csv()

        return Response(
            content=csv_bytes,
            media_type="text/csv",
            headers={"Content-Disposition": f"attachment; filename={preset_id_lower}_spectrum.csv"}
        )
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Failed to download spectrum for {preset_id}: {e}")
        raise HTTPException(
            status_code=500,
            detail=f"Failed to download spectrum file: {str(e)}"
        )


# ----------------------------
# Content Hash (stateless)
# ----------------------------

class ContentHashResponse(BaseModel):
    """Sha256 content hash for uploaded lamp photometry + spectrum."""
    content_hash: str


@lamp_router.post(
    "/lamps/content-hash",
    summary="Compute a content hash for uploaded lamp files",
    description=(
        "Computes a canonical sha256 content hash from an uploaded IES file "
        "and optional spectrum file, without persisting anything server-side. "
        "Used by the frontend to detect duplicate custom lamps before upload."
    ),
    response_model=ContentHashResponse,
)
async def get_lamp_content_hash(
    ies_file: UploadFile = File(...),
    spectrum_file: Optional[UploadFile] = File(None),
    column: int = Query(0, ge=0, description="Column index to use from a multi-column spectrum file (0-based, default first data column)"),
):
    """Compute a content hash for uploaded lamp photometry + spectrum, stateless."""
    try:
        ies_bytes = await _read_and_validate_upload(ies_file, MAX_IES_FILE_SIZE, _validate_ies_content)

        lamp = Lamp(filedata=ies_bytes)

        if spectrum_file is not None:
            filename = spectrum_file.filename or ""
            file_ext = _validate_spectrum_extension(filename)
            spectrum_bytes = await _read_and_validate_upload(spectrum_file, MAX_SPECTRUM_FILE_SIZE)
            new_spectrum = _spectrum_from_bytes(spectrum_bytes, file_ext, column)
            lamp.lamp_type = lamp.lamp_type.update(spectrum=new_spectrum)

        content_hash = lamp_content_hash(lamp)
        if content_hash is None:
            raise HTTPException(status_code=400, detail="Could not compute content hash: no photometric data")

        return ContentHashResponse(content_hash=content_hash)

    except Exception as e:
        _log_and_raise("Failed to compute content hash", e)


class IesFileFigures(BaseModel):
    """The file's own (unscaled) power figures, read in one intensity unit."""
    units: Literal["mw/sr", "uw/cm2"]
    total_power_mw: float = Field(description="Total emitted power, mW")
    max_irradiance: float = Field(description="Max irradiance at 1 m, as in advanced lamp settings")
    center_irradiance: float = Field(description="Center irradiance at 1 m, as in advanced lamp settings")


class IesAnalysisResponse(BaseModel):
    """Stateless analysis of an uploaded IES file for the orientation picker."""
    suggested_axis: PhotometricAxisToken
    axis_scores: Dict[str, float] = Field(description="Fraction of emitted power within 45 degrees of each axis")
    ies_dimensions: Dict[str, float] = Field(description="width/length/height as the file states them, meters")
    vertices: List[List[float]] = Field(description="Photometric web in the file's own frame, meters")
    triangles: List[List[int]]
    extents_by_axis: Dict[str, Dict[str, float]] = Field(description="Surface length/width/height in the aim frame for each axis, meters")
    file_figures: List[IesFileFigures] = Field(
        description="The file's figures for each intensity unit the values could be in; the form shows the chosen one"
    )


# Stateless polar plots need no session, so cap how many render at once (they
# share the global plot lock) and answer "busy" rather than queueing behind it.
MAX_CONCURRENT_IES_PLOTS = 2
_IES_PLOT_SLOTS = asyncio.Semaphore(MAX_CONCURRENT_IES_PLOTS)


class IesPlotResponse(BaseModel):
    """Photometric polar plot of an uploaded IES file."""
    photometric_plot_base64: str


def _axis_scores(lamp) -> Dict[str, float]:
    """Fraction of emitted power within 45 degrees of each photometric axis."""
    phot = lamp.ies.photometry.expanded()
    thetas = np.radians(np.asarray(phot.thetas, dtype=float))
    phis = np.radians(np.asarray(phot.phis, dtype=float))
    values = np.asarray(phot.values, dtype=float)  # (n_phi, n_theta)
    T, P = np.meshgrid(thetas, phis)
    dT = np.gradient(thetas) if len(thetas) > 1 else np.array([1.0])
    dP = np.gradient(phis) if len(phis) > 1 else np.array([1.0])
    if len(phis) > 1 and np.isclose(phis[-1] - phis[0], 2 * np.pi):
        # phi=0 and phi=360 are the same column: split their weight
        dP = dP.copy()
        dP[0] /= 2
        dP[-1] /= 2
    weight = values * np.sin(T) * dT[None, :] * dP[:, None]
    # ies frame: theta=0 is -z, theta=90/phi=0 is +x
    dirs = np.stack([np.sin(T) * np.cos(P), np.sin(T) * np.sin(P), -np.cos(T)], axis=-1)
    total = float(weight.sum())
    cos45 = np.cos(np.radians(45))
    scores = {}
    for axis in PhotometricAxis:
        inside = (dirs @ axis.direction) >= cos45
        scores[axis.value] = float(weight[inside].sum() / total) if total > 0 else 0.0
    return scores


def _suggest_axis(scores: Dict[str, float]) -> str:
    down, up = scores["down"], scores["up"]
    horizontals = sorted(
        ((scores[a.value], a.value) for a in PhotometricAxis if a.is_horizontal), reverse=True
    )
    best, second = horizontals[0], horizontals[1]
    # a horizontal axis wins only when one direction clearly dominates the
    # others: four-way or omnidirectional sheets are correct as "down"
    if best[0] > max(down, up) and best[0] >= 2 * second[0]:
        return best[1]
    # "up" needs the same dominance margin: a bare tube reflecting a little
    # more upward than downward is still a "down" file
    if up > down and up >= 2 * max(down, best[0]):
        return "up"
    return "down"


@lamp_router.post(
    "/lamps/analyze-ies",
    summary="Analyze an IES file's beam direction and dimensions",
    description=(
        "Stateless. Scores the six photometric axes by emitted power, suggests one, "
        "and returns the file-frame photometric web plus the surface extents each axis "
        "would produce, for the custom-lamp orientation picker."
    ),
    response_model=IesAnalysisResponse,
)
async def analyze_lamp_ies(ies_file: UploadFile = File(...)):
    """Score the six photometric axes for an uploaded IES file, stateless."""
    if Delaunay is None:
        raise HTTPException(status_code=500, detail="scipy is required for photometric web visualization")
    try:
        ies_bytes = await _read_and_validate_upload(ies_file, MAX_IES_FILE_SIZE, _validate_ies_content)
        lamp = Lamp(filedata=ies_bytes, x=0, y=0, z=0, aimx=0, aimy=0, aimz=-1)
        if lamp.ies is None:
            raise HTTPException(status_code=400, detail="No photometric data in file")

        scores = _axis_scores(lamp)

        init_scale = lamp.values.max()
        power_scale = lamp.get_total_power() / 100.0
        coords = lamp.photometric_coords / init_scale * power_scale  # file frame, meters
        Theta, Phi, _ = to_polar(*lamp.photometric_coords.T)
        tri = Delaunay(np.column_stack((Theta.flatten(), Phi.flatten())))

        header = lamp.ies.header
        to_m = convert_length("feet" if int(header.units) == 1 else "meters", "meters", 1.0)
        dims = {
            "width": abs(header.width) * to_m,
            "length": abs(header.length) * to_m,
            "height": abs(header.height) * to_m,
        }
        extents = {}
        for axis in PhotometricAxis:
            length, width, height = axis.permute_extents(dims["length"], dims["width"], dims["height"])
            extents[axis.value] = {"length": length, "width": width, "height": height}

        return IesAnalysisResponse(
            suggested_axis=_suggest_axis(scores),
            axis_scores=scores,
            ies_dimensions=dims,
            vertices=[[float(c[0]), float(c[1]), float(c[2])] for c in coords],
            triangles=[[int(t[0]), int(t[1]), int(t[2])] for t in tri.simplices],
            extents_by_axis=extents,
            file_figures=_file_figures(lamp),
        )
    except Exception as e:
        _log_and_raise("Failed to analyze IES file", e)


def _file_figures(lamp: Lamp) -> List[IesFileFigures]:
    """The file's power figures as guv-calcs reads them in each intensity unit."""
    figures = []
    for units in LampUnitType:
        lamp.intensity_units = units
        figures.append(IesFileFigures(
            units=units.value,
            total_power_mw=float(lamp.get_total_power()),
            max_irradiance=float(lamp.max()),
            center_irradiance=float(lamp.center()),
        ))
    return figures


@lamp_router.post(
    "/lamps/ies-plot",
    summary="Render the photometric polar plot of an IES file",
    description="Stateless. Previews a custom lamp's photometric distribution before it is placed.",
    response_model=IesPlotResponse,
)
async def plot_lamp_ies(
    ies_file: UploadFile = File(...),
    theme: str = Query("dark", description="Color theme for the plot: 'light' or 'dark'"),
):
    """Photometric polar plot for an uploaded IES file, stateless."""
    if _IES_PLOT_SLOTS.locked():
        raise HTTPException(status_code=503, detail="Server busy rendering plots; try again shortly")
    async with _IES_PLOT_SLOTS:
        try:
            ies_bytes = await _read_and_validate_upload(ies_file, MAX_IES_FILE_SIZE, _validate_ies_content)

            def render():
                lamp = Lamp(filedata=ies_bytes, x=0, y=0, z=0, aimx=0, aimy=0, aimz=-1)
                if lamp.ies is None:
                    raise HTTPException(status_code=400, detail="No photometric data in file")
                return _generate_photometric_plot(lamp, theme, 150)

            # off the event loop: rendering is CPU-bound and holds the plot lock
            plot = await run_in_threadpool(render)
            if not plot:
                raise HTTPException(status_code=500, detail="Failed to render photometric plot")
            return IesPlotResponse(photometric_plot_base64=plot)
        except Exception as e:
            _log_and_raise("Failed to plot IES file", e)
