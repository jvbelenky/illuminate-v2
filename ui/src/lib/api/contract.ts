/**
 * Adoption layer for the generated OpenAPI contract.
 *
 * `api-types.ts` (generated from `api/openapi.json` via Task 4) is the source
 * of truth for backend response/request shapes. Rather than importing the
 * verbose `components['schemas'][...]` lookups directly throughout the
 * codebase, this module centralizes a small set of aliases that hand-written
 * types are being migrated to use, one slice at a time.
 *
 * Only alias a schema here once it has been verified to match (or
 * intentionally diverge from, with a comment at the point of use) the
 * hand-written type it is replacing.
 */

import type { components } from './generated/api-types';

/**
 * Photobiological safety standard used for lamp compliance checks.
 * Mirrors `SessionRoomConfig.standard` from the generated schema, which is
 * required (non-nullable) and carries the identical literal union to what
 * was previously hand-written in `ui/src/lib/types/project.ts`.
 */
export type GuvStandard = components['schemas']['SessionRoomConfig']['standard'];

/**
 * Response after adding a zone to the session (`POST /session/zones`), as
 * declared in the OpenAPI schema. See `AddZoneResponse` in
 * `ui/src/lib/api/client.ts` for the frontend-facing alias, which overrides
 * `state_hashes` to a more precise type than this raw generated shape.
 */
export type AddZoneResponse = components['schemas']['AddZoneResponse'];

/**
 * Response after updating a zone in the session (`PATCH /session/zones/{id}`),
 * as declared in the OpenAPI schema. See `SessionZoneUpdateResponse` in
 * `ui/src/lib/api/client.ts` for the frontend-facing alias, which overrides
 * `state_hashes` and `message` relative to this raw generated shape.
 */
export type SessionZoneUpdateResponse = components['schemas']['SessionZoneUpdateResponse'];

/**
 * Response from the stateless content-hash endpoint
 * (`POST /lamps/content-hash`), as declared in the OpenAPI schema.
 */
export type ContentHashResponse = components['schemas']['ContentHashResponse'];

/**
 * Response from the session lamp files endpoint
 * (`GET /session/lamps/{lamp_id}/files`), as declared in the OpenAPI schema.
 */
export type LampFilesResponse = components['schemas']['LampFilesResponse'];

/**
 * Request body for the lamp/zone copy endpoints
 * (`POST /session/{lamps,zones}/{id}/copy`), as declared in the OpenAPI schema.
 * Carries the client-minted id for the copy — IDs are client-authoritative, so
 * the backend registers exactly this id and 409s on a collision.
 */
export type CopyEntityRequest = components['schemas']['CopyEntityRequest'];

/**
 * Authoritative room geometry + per-surface reflectance state, echoed by
 * `PATCH /session/room`, `PATCH /session/units` and (as `LoadedRoom`, a
 * superset) `POST /session/load`. `x`/`y` are bounding-box maxima; `wall_ids`
 * are in edge order and match the keys of `reflectances`.
 */
export type RoomGeometry = components['schemas']['RoomGeometry'];

/**
 * Response from `PATCH /session/room` — a `SuccessResponse` plus the
 * `RoomGeometry` echo. See `updateSessionRoom` in `ui/src/lib/api/client.ts`.
 */
export type RoomUpdateResponse = components['schemas']['RoomUpdateResponse'];

/**
 * Room block of the `POST /session/load` response, as declared in the
 * OpenAPI schema (`shape`, `vertices`, `wall_ids` describe the floor plan).
 */
export type LoadedRoom = components['schemas']['LoadedRoom'];

/**
 * Object (obstacle) definitions for `POST /session/init` and
 * `POST /session/objects`. Position is the centre of the footprint at the
 * object's base; lengths are in the room's current units; angles in degrees.
 */
export type SessionObjectInput = components['schemas']['SessionObjectInput'];

/** Partial object update for `PATCH /session/objects/{id}`. */
export type SessionObjectUpdate = components['schemas']['SessionObjectUpdate'];

/**
 * Authoritative object state, echoed by every `/session/objects` mutation
 * and listed by `GET /session/objects` and `POST /session/load` (`objects`).
 */
export type SessionObjectState = components['schemas']['SessionObjectState'];

/**
 * Response after adding or copying an object (`POST /session/objects`,
 * `POST /session/objects/{id}/copy`). See `AddObjectResponse` in
 * `ui/src/lib/api/client.ts` for the frontend alias with a typed
 * `state_hashes`.
 */
export type AddObjectResponse = components['schemas']['AddObjectResponse'];

/**
 * Response after updating an object (`PATCH /session/objects/{id}`). See
 * `SessionObjectUpdateResponse` in `ui/src/lib/api/client.ts`.
 */
export type SessionObjectUpdateResponse = components['schemas']['SessionObjectUpdateResponse'];

/** Converted object position, dimensions and footprint after `PATCH /session/units`. */
export type SetUnitsObjectCoords = components['schemas']['SetUnitsObjectCoords'];

/**
 * Response from the stateless IES analysis endpoint (`POST /lamps/analyze-ies`):
 * axis scores + suggestion, file-frame web, and per-axis surface extents.
 */
export type IesAnalysisResponse = components['schemas']['IesAnalysisResponse'];

/** Photometric polar plot of a freshly chosen IES file (`POST /lamps/ies-plot`). */
export type IesPlotResponse = components['schemas']['IesPlotResponse'];

/**
 * Where a lamp's beam points in its IES file's frame
 * (`SessionLampUpdate.photometric_axis`). Six axis-aligned tokens.
 */
export type PhotometricAxisToken = NonNullable<components['schemas']['SessionLampUpdate']['photometric_axis']>;

/** Housing face against the wall or ceiling; the beam points away from it (`SessionLampUpdate.mount_face`). */
export type HousingFaceToken = NonNullable<components['schemas']['SessionLampUpdate']['mount_face']>;

/** Emitter roll about the beam relative to the housing, degrees. */
export type HousingRoll = NonNullable<components['schemas']['SessionLampUpdate']['housing_roll']>;

/** Emitter position from the mounting point (mount face center) in housing axes; null = on the front face. */
export type EmitterOffset = NonNullable<components['schemas']['SessionLampUpdate']['emitter_offset']>;

/**
 * Body of `POST /session/report/pdf`: title/client/notes, options, the species
 * to include, and the PNG captures keyed `cover`, `plan`, `volume:<zone_id>`.
 */
export type ReportRequest = components['schemas']['ReportRequest'];

/** How a plane is drawn in Export All and the PDF report: its view, resolved levels, colors, names and title. */
export type PlotStyle = components['schemas']['PlotStyle'];

/** Body of `POST /session/export`. */
export type ExportRequest = components['schemas']['ExportRequest'];

/**
 * A safety limit across a zone for the mix of lamps lighting it (part of each
 * zone in `POST /session/calculate`): the dose at which it is reached,
 * weighed over the zone, and, for a plane whose lamps have different limits,
 * the limit at each point.
 */
export type ZoneLimit = components['schemas']['ZoneLimit'];

/**
 * A room's ASHRAE 241 compliance inputs (`room.ashrae241` on init, load and
 * `PATCH /session/room`): space type, occupants, vocalization, clean-air
 * sources and the UV reference organism.
 */
export type Ashrae241Inputs = components['schemas']['Ashrae241InputsSchema'];

/**
 * One clean-air source in `Ashrae241Inputs.sources`, a union discriminated by
 * `kind` (outdoor air, filtration, air cleaner, natural ventilation).
 */
export type CleanAirSource = NonNullable<Ashrae241Inputs['sources']>[number];

/**
 * ASHRAE 241 airflow and UV-safety verdicts for the room
 * (`GET /session/ashrae241`, null when the room has no inputs). Flows in L/s.
 */
export type Ashrae241Result = components['schemas']['Ashrae241ResultResponse'];

/**
 * Static space-type and ECAi category tables (`GET /ashrae241/space-types`),
 * in table order.
 */
export type Ashrae241SpaceTypes = components['schemas']['SpaceTypesResponse'];

/** One ASHRAE 62.1 / Std 170 space type from `Ashrae241SpaceTypes`. */
export type Ashrae241SpaceType = components['schemas']['SpaceTypeOut'];

/** One ECAi category from `Ashrae241SpaceTypes`. */
export type Ashrae241Category = components['schemas']['CategoryOut'];
