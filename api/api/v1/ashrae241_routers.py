"""ASHRAE 241 endpoints: the static space-type tables and a room's result."""

from typing import Optional

from fastapi import APIRouter

from guv_calcs.ashrae241 import categories, space_types

from .ashrae241_schemas import (
    Ashrae241ResultResponse,
    CategoryOut,
    SpaceTypeOut,
    SpaceTypesResponse,
)
from .session_helpers import InitializedSessionDep, _log_and_raise, locked_session

static_router = APIRouter(prefix="/ashrae241")
session_router = APIRouter()


@static_router.get("/space-types", response_model=SpaceTypesResponse)
def get_space_types() -> SpaceTypesResponse:
    """ASHRAE 62.1 / Std 170 space types and their ECAi categories, in table order."""
    return SpaceTypesResponse(
        categories=[
            CategoryOut(group=c.group, name=c.name, ecai_cfm=c.ecai_cfm)
            for c in categories().values()
        ],
        space_types=[
            SpaceTypeOut(
                group=s.group,
                name=s.name,
                rp_cfm=s.rp_cfm,
                ra_cfm_ft2=s.ra_cfm_ft2,
                density_per_1000ft2=s.density_per_1000ft2,
                category=s.category,
                vocalization=s.vocalization,
                std170=s.std170,
            )
            for s in space_types().values()
        ],
    )


@session_router.get("/ashrae241", response_model=Optional[Ashrae241ResultResponse])
def get_ashrae241_result(session: InitializedSessionDep):
    """ASHRAE 241 verdicts for the room, or null if it has no ASHRAE 241 inputs."""
    with locked_session(session):
        if session.room.ashrae241 is None:
            return None
        try:
            return session.room.check_ashrae241().to_dict()
        except Exception as e:
            # guv-calcs input errors are plain ValueErrors (422); anything else is a bug
            _log_and_raise("ASHRAE 241 check failed", e, status_code=422 if type(e) is ValueError else 500)
