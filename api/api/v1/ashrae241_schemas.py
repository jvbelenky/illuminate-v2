"""Pydantic schemas for a room's ASHRAE 241 compliance inputs (flows in L/s)."""

from typing import Annotated, List, Literal, Optional, Union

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
