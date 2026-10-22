"""Pydantic schemas for a room's ASHRAE 241 compliance inputs (flows in L/s)."""

from typing import Annotated, Dict, List, Literal, Optional, Union

from pydantic import BaseModel, Field

from guv_calcs.ashrae241 import Ashrae241Inputs


class OutdoorAirSchema(BaseModel):
    kind: Literal["outdoor_air"]
    basis: Literal["std621_min", "flow", "ach"] = "std621_min"
    value: Optional[float] = Field(None, ge=0)
    zf: float = Field(1.0, gt=0, le=1)


class FiltrationSchema(BaseModel):
    kind: Literal["filtration"]
    ratings: List[Union[Annotated[int, Field(ge=1, le=16)], Literal["HEPA"]]] = Field(min_length=1)
    recirc_flow: float = Field(ge=0)
    zf: float = Field(1.0, gt=0, le=1)


class AirCleanerSchema(BaseModel):
    kind: Literal["air_cleaner"]
    v_acs_lps: float = Field(ge=0)
    label: str = Field("", max_length=80)


class NaturalVentilationSchema(BaseModel):
    kind: Literal["natural_ventilation"]
    flow: float = Field(ge=0)


CleanAirSourceSchema = Annotated[
    Union[OutdoorAirSchema, FiltrationSchema, AirCleanerSchema, NaturalVentilationSchema],
    Field(discriminator="kind"),
]


class ReferenceSchema(BaseModel):
    organism: Literal["Phage MS2", "Human coronavirus"] = "Phage MS2"
    statistic: Literal["low", "median", "high"] = "median"


class Ashrae241InputsSchema(BaseModel):
    space_type: str = Field(min_length=1, max_length=200)
    occupants: Optional[float] = Field(None, ge=0)
    vocalization: Optional[bool] = None
    sources: List[CleanAirSourceSchema] = Field(default_factory=list, max_length=20)
    reference: ReferenceSchema = Field(default_factory=ReferenceSchema)


def to_inputs(schema: Ashrae241InputsSchema) -> Ashrae241Inputs:
    return Ashrae241Inputs.from_dict(schema.model_dump())


def from_inputs(inputs: Ashrae241Inputs) -> Ashrae241InputsSchema:
    return Ashrae241InputsSchema.model_validate(inputs.to_dict())


class CategoryOut(BaseModel):
    group: str
    name: str
    ecai_cfm: float


class SpaceTypeOut(BaseModel):
    group: str
    name: str
    rp_cfm: Optional[float] = None
    ra_cfm_ft2: Optional[float] = None
    density_per_1000ft2: Optional[float] = None
    category: str
    vocalization: bool
    std170: bool


class SpaceTypesResponse(BaseModel):
    categories: List[CategoryOut]
    space_types: List[SpaceTypeOut]


class SourceResultOut(BaseModel):
    kind: str
    label: str
    v_acs: float
    origin: Literal["default_62_1", "user"]


class AssumptionOut(BaseModel):
    code: str
    params: Dict[str, Union[float, str]] = Field(default_factory=dict)


class Ashrae241ResultResponse(BaseModel):
    """Mirrors guv_calcs Ashrae241Result.to_dict(); flows in L/s, eACH in 1/h."""

    space_type: str
    category: str
    ecai: float
    vocalization_factor: int
    occupants: Optional[float] = None
    occupants_origin: Literal["default_62_1", "user"]
    v_ecai: Optional[float] = None
    sources: List[SourceResultOut]
    v_uv: Optional[float] = None
    v_uv_ranges: Optional[Dict[str, List[float]]] = None
    v_supplied: float
    margin: Optional[float] = None
    required_each_uv: Optional[float] = None
    airflow_status: Literal["compliant", "non_compliant", "incomplete"]
    incomplete_reason: Optional[Literal["not_calculated", "occupants_required", "missing_kdata"]] = None
    uv_safety_status: Literal["pass", "fail", "not_calculated"]
    assumptions: List[AssumptionOut]
