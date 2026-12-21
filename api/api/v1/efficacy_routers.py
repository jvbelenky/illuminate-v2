"""
Efficacy router for pathogen susceptibility data from guv-calcs.

Provides endpoints for:
- Available filter options (categories, mediums, wavelengths)
- Quick summary for key pathogens (coronavirus, influenza)
- Filtered pathogen data table
- eACH-UV statistics
- Consolidated explore data
"""

from functools import lru_cache

import numpy as np
import pandas as pd

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field
from typing import Optional, List
import logging

from guv_calcs.efficacy import InactivationData
from guv_calcs.efficacy.constants import COL_F_MODEL, COL_K2_MODEL
from guv_calcs.efficacy.math import log1, log2, log3, eACH_UV

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/efficacy", tags=["Efficacy"])


# === Request/Response Models ===

class EfficacySummaryRequest(BaseModel):
    """Request for quick summary of key pathogens"""
    fluence: float = Field(..., description="Average fluence rate in µW/cm²")
    wavelength: Optional[int] = Field(222, description="UV wavelength (222 or 254)")


class PathogenSummary(BaseModel):
    """Summary for a single pathogen"""
    species: str
    log1_seconds: Optional[float] = Field(None, description="Time to 90% inactivation (1-log)")
    log2_seconds: Optional[float] = Field(None, description="Time to 99% inactivation (2-log)")
    log3_seconds: Optional[float] = Field(None, description="Time to 99.9% inactivation (3-log)")


class EfficacySummaryResponse(BaseModel):
    """Response with inactivation times for key pathogens"""
    pathogens: List[PathogenSummary]
    wavelength: int
    fluence: float


class EfficacyTableRequest(BaseModel):
    """Request for filtered pathogen data table"""
    fluence: float = Field(..., description="Average fluence rate in µW/cm²")
    wavelength: Optional[int] = Field(None, description="Filter by wavelength (222 or 254)")
    medium: Optional[str] = Field(None, description="Filter by medium (Aerosol, Surface, Liquid)")
    category: Optional[str] = Field(None, description="Filter by category (Bacteria, Viruses, etc.)")


class EfficacyTableResponse(BaseModel):
    """Response with filtered pathogen data"""
    columns: List[str]
    rows: List[List]
    count: int


class EfficacyStatsRequest(BaseModel):
    """Request for eACH-UV statistics across pathogens"""
    fluence: float = Field(..., description="Average fluence rate in µW/cm²")
    wavelength: Optional[int] = Field(None, description="Filter by wavelength")
    medium: str = Field("Aerosol", description="Medium filter")


class EfficacyStatsResponse(BaseModel):
    """Response with eACH-UV statistics"""
    each_uv_median: float
    each_uv_min: float
    each_uv_max: float
    pathogen_count: int
    wavelength: Optional[int]
    medium: str


class EfficacyExploreRequest(BaseModel):
    """Request for consolidated explore data"""
    fluence: Optional[float] = Field(None, description="Average fluence rate in µW/cm²")


class EfficacyExploreResponse(BaseModel):
    """Consolidated response for Explore Data modal"""
    categories: List[str]
    mediums: List[str]
    wavelengths: List[int]
    table: EfficacyTableResponse


# === Cached InactivationData ===

@lru_cache(maxsize=16)
def _get_inactivation_data(fluence: float):
    """Cache the expensive InactivationData construction keyed by fluence.

    Since subset() is non-mutating (returns a new instance), callers can
    safely call .subset() on the cached instance without side effects.
    """
    return InactivationData(fluence=fluence)


def _build_table_df(data):
    """Extract the table DataFrame with desired columns from an InactivationData instance."""
    df = data.full_df

    desired_cols = [
        "Category", "Species", "Strain", "wavelength [nm]",
        "k1 [cm2/mJ]", "k2 [cm2/mJ]", "% resistant", COL_K2_MODEL, COL_F_MODEL,
        "Medium", "Condition", "Reference", "Link",
        "eACH-UV", "Seconds to 99% inactivation",
    ]
    available_cols = [c for c in desired_cols if c in df.columns]
    df = df[available_cols]
    df = df.where(df.notna(), None)
    return df


@lru_cache(maxsize=1)
def _get_base_inactivation_data():
    """Cache the no-fluence InactivationData instance.

    The base table (without fluence-dependent columns) never changes,
    so we cache it to avoid reconstructing it on every /explore call.
    """
    return InactivationData()


# === Endpoints ===

@router.get("/species")
def get_species(
    wavelength: Optional[int] = None,
    medium: Optional[str] = None,
) -> dict[str, list[str]]:
    """Return all species grouped by category, optionally filtered by wavelength and medium."""
    try:
        data = InactivationData()
        if wavelength is not None:
            data = data.subset(wavelength=wavelength)
        if medium is not None:
            data = data.subset(medium=medium)
        df = data.full_df
        grouped: dict[str, list[str]] = {}
        for category in sorted(df["Category"].dropna().unique()):
            species_list = sorted(
                df.loc[df["Category"] == category, "Species"].dropna().unique()
            )
            if species_list:
                grouped[category] = list(species_list)
        return grouped
    except Exception as e:
        logger.error(f"Failed to get species: {e}")
        raise HTTPException(status_code=500, detail=f"Failed to get species: {str(e)}")


@router.get("/categories")
def get_categories() -> List[str]:
    """Get available organism categories from the efficacy database"""
    try:
        return InactivationData.get_valid_categories()
    except Exception as e:
        logger.error(f"Failed to get categories: {e}")
        raise HTTPException(status_code=500, detail=f"Failed to get categories: {str(e)}")


@router.get("/mediums")
def get_mediums() -> List[str]:
    """Get available test mediums from the efficacy database"""
    try:
        return InactivationData.get_valid_mediums()
    except Exception as e:
        logger.error(f"Failed to get mediums: {e}")
        raise HTTPException(status_code=500, detail=f"Failed to get mediums: {str(e)}")


@router.get("/wavelengths")
def get_wavelengths(medium: Optional[str] = None) -> List[int]:
    """Get available wavelengths from the efficacy database, optionally filtered by medium."""
    try:
        if medium is not None:
            data = InactivationData().subset(medium=medium)
            return sorted(int(w) for w in data.full_df["wavelength [nm]"].dropna().unique())
        return [int(w) for w in InactivationData.get_valid_wavelengths()]
    except Exception as e:
        logger.error(f"Failed to get wavelengths: {e}")
        raise HTTPException(status_code=500, detail=f"Failed to get wavelengths: {str(e)}")


@router.post("/summary", response_model=EfficacySummaryResponse)
def get_efficacy_summary(request: EfficacySummaryRequest):
    """
    Get quick summary: inactivation times for coronavirus and influenza.

    Returns time to 90%, 99%, and 99.9% inactivation for key respiratory pathogens.
    """
    try:
        data = InactivationData(fluence=request.fluence)

        # Subset to aerosol data at specified wavelength
        if request.wavelength:
            data = data.subset(wavelength=request.wavelength)
        data = data.subset(medium="Aerosol")

        df = data.full_df

        results = []
        target_species = ["Human coronavirus", "Influenza"]

        for species in target_species:
            # Search for matching species (case-insensitive partial match)
            mask = df["Species"].str.contains(species, case=False, na=False)
            rows = df[mask]

            if not rows.empty:
                # Use the first matching row
                row = rows.iloc[0]

                # Get k values
                k1 = row.get("k1 [cm2/mJ]", 0) or 0
                # Model tail: a record with none reported takes its species' measured tail
                k2 = row.get(COL_K2_MODEL, k1) or k1
                f = row.get(COL_F_MODEL, 0) or 0

                if k1 > 0:
                    try:
                        results.append(PathogenSummary(
                            species=row.get("Species", species),
                            log1_seconds=log1(request.fluence, k1, k2, f),
                            log2_seconds=log2(request.fluence, k1, k2, f),
                            log3_seconds=log3(request.fluence, k1, k2, f),
                        ))
                    except Exception as calc_err:
                        logger.warning(f"Failed to calculate inactivation times for {species}: {calc_err}")
                        results.append(PathogenSummary(species=species))
                else:
                    results.append(PathogenSummary(species=species))
            else:
                # Species not found in database
                results.append(PathogenSummary(species=species))

        return EfficacySummaryResponse(
            pathogens=results,
            wavelength=request.wavelength or 222,
            fluence=request.fluence
        )

    except ImportError as e:
        logger.error(f"guv_calcs efficacy module not available: {e}")
        raise HTTPException(status_code=500, detail="Efficacy module not available")
    except Exception as e:
        logger.error(f"Failed to get efficacy summary: {e}")
        raise HTTPException(status_code=500, detail=f"Failed to get efficacy summary: {str(e)}")


@router.post("/table", response_model=EfficacyTableResponse)
def get_efficacy_table(request: EfficacyTableRequest):
    """
    Get filtered pathogen data table.

    Returns all base columns plus computed columns from the efficacy database,
    filtered by wavelength, medium, and/or category. Uses full_df to avoid
    the display column selection that table() performs.
    """
    try:
        data = _get_inactivation_data(request.fluence)

        # Apply filters (subset is non-mutating, returns new instance)
        if request.wavelength:
            data = data.subset(wavelength=request.wavelength)
        if request.medium:
            data = data.subset(medium=request.medium)
        if request.category:
            data = data.subset(category=request.category)

        df = _build_table_df(data)

        return EfficacyTableResponse(
            columns=df.columns.tolist(),
            rows=df.values.tolist(),
            count=len(df)
        )

    except ImportError as e:
        logger.error(f"guv_calcs efficacy module not available: {e}")
        raise HTTPException(status_code=500, detail="Efficacy module not available")
    except Exception as e:
        logger.error(f"Failed to get efficacy table: {e}")
        raise HTTPException(status_code=500, detail=f"Failed to get efficacy table: {str(e)}")


@router.post("/stats", response_model=EfficacyStatsResponse)
def get_efficacy_stats(request: EfficacyStatsRequest):
    """
    Get eACH-UV statistics across pathogens.

    Returns median, min, and max eACH-UV values for the filtered dataset.
    """
    try:
        data = _get_inactivation_data(request.fluence)

        # Apply filters (subset is non-mutating, returns new instance)
        if request.wavelength:
            data = data.subset(wavelength=request.wavelength)
        data = data.subset(medium=request.medium)

        df = data.table()

        # Calculate eACH-UV for each pathogen using guv_calcs formula
        k_col = "k1 [cm2/mJ]"
        if k_col in df.columns:
            k_values = df[k_col].dropna()
            if len(k_values) > 0:
                each_values = eACH_UV(request.fluence, k_values)

                return EfficacyStatsResponse(
                    each_uv_median=float(np.median(each_values)),
                    each_uv_min=float(np.min(each_values)),
                    each_uv_max=float(np.max(each_values)),
                    pathogen_count=len(k_values),
                    wavelength=request.wavelength,
                    medium=request.medium
                )

        # No data found
        return EfficacyStatsResponse(
            each_uv_median=0,
            each_uv_min=0,
            each_uv_max=0,
            pathogen_count=0,
            wavelength=request.wavelength,
            medium=request.medium
        )

    except ImportError as e:
        logger.error(f"guv_calcs efficacy module not available: {e}")
        raise HTTPException(status_code=500, detail="Efficacy module not available")
    except Exception as e:
        logger.error(f"Failed to get efficacy stats: {e}")
        raise HTTPException(status_code=500, detail=f"Failed to get efficacy stats: {str(e)}")


@router.post("/explore", response_model=EfficacyExploreResponse)
def get_explore_data(request: EfficacyExploreRequest):
    """
    Consolidated endpoint for the Explore Data modal.

    Returns metadata (categories, mediums, wavelengths) and the full table
    in a single response, avoiding 4 separate round-trips.
    """
    try:
        # Metadata via lightweight classmethods (no instantiation)
        categories = InactivationData.get_valid_categories()
        mediums = InactivationData.get_valid_mediums()
        wavelengths = [int(w) for w in InactivationData.get_valid_wavelengths()]

        # Table data via cached InactivationData (or base data without fluence)
        if request.fluence is not None:
            data = _get_inactivation_data(request.fluence)
        else:
            data = _get_base_inactivation_data()
        df = _build_table_df(data)

        table = EfficacyTableResponse(
            columns=df.columns.tolist(),
            rows=df.values.tolist(),
            count=len(df)
        )

        return EfficacyExploreResponse(
            categories=categories,
            mediums=mediums,
            wavelengths=wavelengths,
            table=table
        )

    except ImportError as e:
        logger.error(f"guv_calcs efficacy module not available: {e}")
        raise HTTPException(status_code=500, detail="Efficacy module not available")
    except Exception as e:
        logger.error(f"Failed to get explore data: {e}")
        raise HTTPException(status_code=500, detail=f"Failed to get explore data: {str(e)}")
