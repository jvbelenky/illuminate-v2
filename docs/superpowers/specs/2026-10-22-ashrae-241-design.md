# ASHRAE 241 compliance check

Date: 2026-10-22
Status: approved design, awaiting implementation plan

## Problem

ASHRAE Standard 241-2023 (Control of Infectious Aerosols) sets a minimum
equivalent clean airflow per person (ECAi) for each space while it is in
Infection Risk Management Mode. A space meets it when the clean air it gets
from outdoor air, filtration, air cleaners (including germicidal UV) and
natural ventilation adds up to at least that requirement.

Illuminate already simulates the UV half: it computes the whole-room fluence
and eACH-UV for a chosen pathogen. It does not know the space's occupancy,
its other clean-air sources, or the 241 requirement, so a user has to do the
241 arithmetic by hand, usually in a spreadsheet, and has to choose the
k-value data and statistic on their own.

## Goals

- From a space type and a handful of inputs, the user sees whether the room's
  simulated GUV plus its other clean-air sources meets ASHRAE 241's ECAi.
- Before calculating, the user already sees how much eACH-UV the room needs.
- Every default (occupant density, outdoor air, vocalization) comes from a
  cited table and is labeled as such. Any value the user changes can be reset.
- UV safety is checked against ACGIH at the 1.8 m planes and reported as a
  separate verdict from airflow.
- The verdict, its inputs and its assumptions are in the PDF report.
- The domain logic lives in guv-calcs so it can be used without Illuminate.
- Old `.guv` files load unchanged.

## Non-goals

- Tables 6-2 and 6-3 (air-cleaner categories and their limits).
- Standard 170 outdoor-air minimums. Std 170 isn't on hand; the two Std 170
  rows (below) have no outdoor-air default.
- Multi-zone and system-level calculations (Ventilation Rate Procedure
  system efficiency, zone air distribution beyond a user-entered zf).
- The 241 planning, commissioning and assessment sections (§§8–10).
- Modeling the Appendix A MS2 chamber test. V_UV is a design prediction.
- Ozone limits from §7.4 beyond what the existing ozone section shows.

## Background: the standard's arithmetic

- **Requirement (Eq. 5-1):** V_ECAi = ECAi × P_z, where ECAi comes from
  Table 5-1 by 241 category, and P_z is the zone population. §5.1.3 doubles
  ECAi for group vocalization (singing, shouting, aerobic exercise).
- **Supply (Eq. 6-1):** zf·(V_OT + V_MVS) + V_ACS + V_NV ≥ V_ECAi, where V_OT is
  outdoor air, V_MVS is clean air from in-duct filtration of recirculated air,
  V_ACS is air cleaners (UV included), V_NV is natural ventilation, and zf is
  the zone fraction of a system's air delivered to this zone.
- **Filtration (Eq. 7-1, 7-2):** V_MVS = PR × V_RC, where PR comes from
  Table 7-1 by MERV rating (below MERV 11, PR = 0 per §4.2.3). Filters in series
  combine as PR = 1 − ∏(1 − PR_j).
- **Air cleaners (Appendix A):** V_ACS = V·(k_td − k_nd), measured with MS2 in
  a chamber. For UV, Illuminate's prediction is V_UV = eACH-UV × V_room.
- **Safety (A1.4.1.3):** UV exposure at or below 1.8 m must stay within the
  ACGIH TLVs.

## Approach

guv-calcs gets an `ashrae241` package holding the tables, the input model,
the clean-air source types and the evaluation. A room carries its 241 inputs
the same way it carries `air_changes`, and `room.ashrae241()` returns a
frozen result. Illuminate syncs the inputs as part of the room, exposes the
result through one GET endpoint, and renders it in a collapsible section of
the zone stats panel and in the PDF report.

Inside guv-calcs everything is SI (L/s, m², m³). The data file keeps the
standard's IP values as published and converts on load.

## 1. Space-type data

Source: the user's mapping workbook
`ashrae_241_62.1_conversions.xlsx`, Sheet3 (identical to the PNNL "62.1-241"
tab of 2024-08-15). Sheet1 is an older mapping and is not used.

- **Table 5-1** (`ashrae241_categories.csv`): 25 rows of
  `group, category, ecai_cfm_per_person`.
- **Space types** (`ashrae241_space_types.csv`): one row per 62.1 space type,
  with `group, space_type, rp_cfm_per_person, ra_cfm_per_ft2,
  density_per_1000ft2, category, vocalization`. 106 rows, after excluding
  those mapped to "Not Applicable".
  - The outpatient rows come from 62.1-2022 Normative Appendix D (checked).
  - `vocalization` is true for Music/theater/dance (→ Auditorium) and
    Stages, studios (→ Gym). Religious worship, disco and bars are not flagged.
  - Two rows are added in a **"Health Care (Std 170)"** group: *Waiting room*
    and *Resident room*, mapped to the 241 categories of the same names, with
    no density and no Rp/Ra. 62.1 §6.2.1 defers these spaces to Std 170, so
    without them a clinic waiting room could only be chosen as Reception →
    Office (30 cfm/p), a third of its requirement (90).
- **Table 7-1** (in code): MERV → PR, transcribed from the PDF and checked
  against it in a test.

A test asserts that every space type maps to a Table 5-1 category.

## 2. guv-calcs model (`guv_calcs/ashrae241/`)

### Inputs

```python
@dataclass
class Reference:
    organism: Literal["MS2", "Human coronavirus"] = "MS2"
    statistic: Literal["low", "median", "high"] = "median"

@dataclass
class Ashrae241Inputs:
    space_type: str                      # required; a row of the space-types table
    occupants: float | None = None       # None → 62.1 density × floor area
    vocalization: bool | None = None     # None → the row's flag
    sources: list[CleanAirSource] = field(default_factory=list)
    reference: Reference = field(default_factory=Reference)
```

- The 241 category is **derived** from `space_type` and is not stored.
- The occupant count is stored, not the density, so a resize doesn't change
  it once the user has set it. While `occupants is None`, it follows the
  floor area.
- An unknown `space_type` raises `ValueError` (user-facing; the API returns
  422).

### Clean-air sources

Each source has a `kind` and `.v_acs(room) -> float` (L/s).

| kind | fields | contribution |
|---|---|---|
| `outdoor_air` | `basis: "std621_min" \| "flow" \| "ach"`, `value: float \| None`, `zf = 1.0` | zf × V_OT. `std621_min`: Rp·P_z + Ra·A_z, recomputed live. `flow`: value in L/s. `ach`: value × V_room (value None → `room.air_changes`). |
| `filtration` | `ratings: list[int]` (MERV, in series), `recirc_flow` (L/s), `zf = 1.0` | zf × PR × V_RC (Eq. 7-1, 7-2) |
| `air_cleaner` | `v_acs` (L/s), `label` | the tested V_ACS as entered |
| `natural_ventilation` | `flow` (L/s) | V_NV |

GUV is not a source in this list; it is always present and computed from the
room's fluence.

`Room.air_changes` (used for ozone) stays a separate field. The outdoor-air
`ach` basis only borrows it as a default.

A space type with no Rp (the Std 170 rows) has no `std621_min` basis;
outdoor air there must be entered as a flow or ACH.

### Room

- `Room.ashrae241: Ashrae241Inputs | None`, default `None`.
- Serialized in `Room.to_dict`/`from_dict` under the `"ashrae241"` key, sources
  as a list of dicts tagged by `kind`. A file without the key loads as `None`.
- `room.ashrae241()` → `Ashrae241Result` (raises if the inputs are `None`).

### V_UV

For each lamp wavelength in the room:

1. Take the whole-room average fluence at that wavelength.
2. Select the inactivation data rows for the reference organism in the
   aerosol medium at that wavelength.
3. For each row, compute eACH from its (k1, k2, f) with the existing formula
   (`efficacy/math.py`).
4. Take the min, median or max over the rows (low / median / high).

V_UV = Σ_wavelengths eACH × V_room. All three statistics are always returned
so the UI and report can show the range.

`InactivationData.average_value` only computes the mean, so the per-row
statistic is new code, in the efficacy package next to it.

### Result

```python
@dataclass(frozen=True)
class Ashrae241Result:
    space_type: str
    category: str
    ecai: float                 # L/s per person, after the vocalization factor
    vocalization_factor: int    # 1 or 2
    occupants: float
    occupants_origin: Origin    # "default_62_1" | "user"
    v_ecai: float               # L/s
    sources: list[SourceResult] # kind, label, v_acs, origin
    v_uv: float | None          # None before calculating
    v_uv_range: tuple[float, float, float] | None  # low, median, high
    v_supplied: float
    margin: float | None        # supplied − required
    required_each_uv: float     # max(0, V_ECAi − Σ non-UV) / V_room, in 1/h
    airflow_status: Literal["compliant", "non_compliant", "incomplete"]
    incomplete_reason: str | None   # "not_calculated" | "occupants_required" | "missing_kdata"
    uv_safety_status: Literal["pass", "fail", "not_calculated"]
    assumptions: list[Assumption]   # (code, params)
```

`required_each_uv` and everything about the requirement are available before
calculating.

### Status rules

- Occupants needed but unavailable (no override and the row's density is 0
  or missing) → `incomplete` / `occupants_required`.
- Not calculated → `incomplete` / `not_calculated`.
- A lamp wavelength with no inactivation data for the reference organism
  makes V_UV a lower bound:
  - supplied ≥ required → `compliant`, with a `no_kdata` assumption for that
    wavelength.
  - supplied < required → `incomplete` / `missing_kdata`.
- Otherwise `compliant` if supplied ≥ required, else `non_compliant`.

**UV safety** uses the existing `check_lamps` against ACGIH, whatever the
room's selected photobiological standard, on the 1.8 m skin and eye planes.

### Assumption codes

| code | when |
|---|---|
| `uv_simulated` | always: V_UV is a simulation, not an Appendix A MS2 test |
| `safety_planes_1_8m` | always: safety evaluated at the 1.8 m planes |
| `occupants_from_density` | occupants not set by the user |
| `outdoor_air_621_min` | an outdoor-air source uses the `std621_min` basis |
| `no_kdata` (wavelength) | a lamp wavelength has no data for the organism |
| `std170_space` | the space type is in the Std 170 group |

### Release

The illuminate API pins guv-calcs by commit. Work happens in a same-named
worktree in both repos (`.claude/worktrees/ashrae-241`); the guv-calcs branch
is pushed before `make bump-guv-calcs`, and before merge the pin is bumped to
the commit that landed on guv-calcs `main`.

## 3. API

- `RoomSchema` / `RoomUpdate` gain `ashrae241: Ashrae241InputsSchema | None`.
  Sources are a Pydantic discriminated union on `kind`. Updates replace the
  whole object and run under `locked_session`.
- `GET /session/ashrae241` → the result for the session's room (inside
  `locked_session`). Returns `null` when the room has no 241 inputs.
  An unknown space type → 422 via `_log_and_raise`.
- `GET /ashrae241/space-types` → the static tables (space types grouped by
  62.1 group, Table 5-1), for the picker. Cached by the UI.
- Request and response types are generated with `make generate-api` and
  aliased in `ui/src/lib/api/contract.ts`.

## 4. UI

### Store (`ui/src/lib/stores/ashrae241.ts`)

Modeled on `compliance.ts`: fetches `GET /session/ashrae241` 300 ms after the
room's 241 inputs or geometry change, and again after each calculation.
Input edits go through `project.updateRoom({ ashrae241 })` and so through the
sync queue. Editors read the store directly or through `$derived`, with no
local mirror of store state.

### Placement

- A collapsible **ASHRAE 241** section in `ZoneStatsPanel`, after Pathogen
  Reduction (same pattern as the Ozone section, which edits `air_changes`
  inline).
- A one-line 241 status row in the panel's Summary.

### Section content

Validated in the interactive prototype (artifact RWZfCvpo57Sjcyvx8q8LJj).

- **Space type (ASHRAE 62.1 Category):** a combobox with a chevron dropdown
  *and* type-to-filter, keyboard navigation, grouped by 62.1 group, each item
  showing its 241 category. Choosing one creates the inputs. Below it, a
  read-only chip: `241: <category> · <ECAi> cfm/p`.
- **Occupants:** a number with a live density chip (`35 / 1000 ft²`, or
  `/ 100 m²` for metric units via `UNIT_INFO`) that updates as the count
  changes. Amber `required` chip when there is no density.
- **Group vocalization:** a toggle, ×1 / ×2.
- **Clean air sources:** a GUV row (always present) with an organism chip
  that opens a six-way menu {Human coronavirus, Phage MS2} × {low, median,
  high} showing each value, default **MS2 · median**. Then one row per
  source with its V_ACS; a row expands in place for editing; ✕ removes it.
  Outdoor air has a cfm/ACH (L/s/ACH for metric) unit select and an amber
  `62.1 min` chip while on the default basis. Add buttons: Outdoor air ·
  Filter · Air cleaner · Natural vent.
- **Verdict box:** Required / Supplied, a stacked bar with the requirement
  marker, and the verdict (Meets / Does not meet / Not calculated /
  Incomplete) with margin, UV safety (ACGIH), eACH-UV needed and the
  low–high range. eACH-UV needed shows before calculating.

### Layout rules (from review)

- Labels, values and chips only; no explanatory text.
- Each row is a grid `label | value | ↺ | unit | tag` with fixed-width columns
  (prototype: `minmax(0,1fr) 72px 16px 58px 108px`), so chips and resets never
  shift other elements.
- A changed default shows only a ↺ next to the changed value, which resets
  it to the default (`occupants → None`, `vocalization → None`, outdoor air
  → `std621_min`). There is no "edited" label.
- Airflow display unit follows the room's length units (cfm for ft/in, L/s
  for metric), added to `unitConversion.ts`.

## 5. PDF report

Filled from the same result as the panel, and only when the room has 241
inputs.

- **§1 Summary:** a one-line 241 row next to the ACGIH box: airflow verdict,
  margin, UV safety.
- **New §4b ASHRAE 241**, after Pathogen Reduction:
  - Requirement: space type, 241 category, ECAi, vocalization factor,
    occupants with density, V_ECAi; each default labeled `62.1 default` or
    `user`.
  - Sources table (Eq. 6-1): one row per source with V_ACS. Default outdoor
    air prints as "62.1 minimum (assumed)". The UV row names the organism and
    statistic and the low / median / high range.
  - Verdicts: airflow (with margin) and UV safety, separately, plus eACH-UV
    needed.
  - Assumptions, printed in full from the result's list.

## Testing

- **guv-calcs (pytest)**
  - Data: every space type maps to a Table 5-1 category; outpatient rows
    match 62.1 Table D-1; Table 7-1 values match the PDF.
  - Worked examples, by hand from the standard's formulas:
    - Classroom (age 9 plus), 13 × 20 × 9 ft: 9.1 people, V_ECAi 364 cfm,
      62.1 outdoor air 122 cfm, eACH-UV needed 6.2.
    - Music/theater/dance, 25 people: ×2, V_ECAi 2,500 cfm.
  - MERV < 11 → 0; filters in series; low/median/high including two-phase
    rows; both branches of the missing-data rule; density 0 → occupants
    required; ACH outdoor air follows a room resize; no `std621_min` for Std
    170 rows.
  - `.guv` round trip with inputs; an old `.guv` without the key loads as
    `None`.
- **API (pytest):** result before calculating (`not_calculated`, requirement
  filled); unknown space type → 422; inputs sync through the room update;
  report section rendered, and omitted without inputs.
- **UI (vitest):** store debounce and refetch after calculation; reset logic;
  density chip follows occupants. `pnpm check` at zero errors.
- **e2e:** example room → choose Classroom → calculate → verdict shown →
  report contains §4b.

## Open item: Std 170 outdoor-air default

v1 requires outdoor air to be entered for the two Std 170 rows. If the user
supplies the Std 170 values (minimum outdoor ACH and total ACH for the
general waiting room and the nursing-home resident room, with the edition),
add an outdoor-air basis `std170_min` holding a per-row outdoor ACH, an amber
`170 min` chip and an `outdoor_air_170_min` assumption code. That only adds a
basis value, so it can come before or after v1 without breaking saved files.
Public sources checked on 2026-10-22 gave only nearby rows (radiology waiting
2/12, patient room 2/6 in 170-2008), not these two.

## Changelog

One `[Unreleased]` entry: "ASHRAE 241 compliance check in the zone stats panel
and the PDF report."
