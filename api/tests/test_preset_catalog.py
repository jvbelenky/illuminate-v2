"""Built-in preset catalog: 222 and 254 nm presets, legacy ordering, renamed keys, hosted reports."""

import json

from tests.conftest import API


def _new_session(client):
    data = client.post(f"{API}/session/create").json()
    return {"X-Session-ID": data["session_id"], "Authorization": f"Bearer {data['token']}"}


def _loaded_lamp(client, preset_id):
    """Init a session with one preset lamp, save it, load it fresh; the loaded lamp."""
    headers = _new_session(client)
    resp = client.post(
        f"{API}/session/init",
        json={
            "room": {"x": 4.0, "y": 6.0, "z": 2.7, "units": "meters"},
            "lamps": [{"id": "L1", "preset_id": preset_id, "lamp_type": "krcl_222",
                       "x": 2.0, "y": 3.0, "z": 2.6, "aimx": 2.0, "aimy": 3.0, "aimz": 0.0}],
            "zones": [],
        },
        headers=headers,
    )
    assert resp.status_code == 200, resp.text
    saved = json.loads(client.get(f"{API}/session/save", headers=headers).content)
    loaded = client.post(f"{API}/session/load", json=saved, headers=_new_session(client))
    assert loaded.status_code == 200, loaded.text
    return next(l for l in loaded.json()["lamps"] if l["id"] == "L1")


class TestCatalog:
    def test_presets_carry_their_own_wavelength(self, client):
        presets = {p["id"]: p for p in client.get(f"{API}/lamps/options").json()["presets"]}
        assert presets["airia_aa_c_350"]["wavelength"] == 254
        assert presets["airia_aa_c_350"]["lamp_type"] == "Low-pressure mercury (254 nm)"
        assert presets["airia_aa_c_350"]["has_spectrum"] is False
        assert presets["faruv_krypton_36"]["wavelength"] == 222
        assert presets["faruv_krypton_36"]["has_spectrum"] is True

    def test_old_field_still_lists_the_222nm_presets(self, client):
        # Pages loaded before 0.7.0 read presets_222nm; they treat every entry as 222 nm.
        body = client.get(f"{API}/lamps/options").json()
        old = body["presets_222nm"]
        assert old == [p for p in body["presets"] if p["wavelength"] == 222]
        assert "aerolamp" in {p["id"] for p in old}

    def test_254nm_type_offers_presets(self, client):
        types = {t["id"]: t for t in client.get(f"{API}/lamps/options").json()["lamp_types"]}
        assert types["lp_254"]["has_presets"] is True
        assert types["lp_254"]["requires_custom_ies"] is False

    def test_legacy_presets_are_named_so_and_listed_last(self, client):
        presets = client.get(f"{API}/lamps/options").json()["presets"]
        legacy = [p for p in presets if p["legacy"]]
        assert {p["id"] for p in legacy} == {"beacon", "nukit_torch_v1"}
        assert all(p["name"].endswith("(Legacy)") for p in legacy)
        assert presets[-len(legacy):] == legacy
        assert "nukit_torch" not in {p["id"] for p in presets}


class TestPresetLamps:
    def test_254nm_preset_makes_a_low_pressure_mercury_lamp(self, client):
        lamp = _loaded_lamp(client, "airia_aa_c_100")
        assert lamp["preset_id"] == "airia_aa_c_100"
        assert lamp["lamp_type"] == "lp_254"

    def test_old_torch_key_becomes_the_new_one(self, client):
        lamp = _loaded_lamp(client, "nukit_torch")
        assert lamp["preset_id"] == "nukit_torch_v1"


class TestHostedReports:
    def test_new_fixtures_link_their_hosted_report(self, client):
        for key, path in [("faruv_krypton_11", "reports/faruv_krypton_11.pdf"),
                          ("airia_aa_c_2300", "reports/airia_cirrus_intertek.pdf"),
                          ("nukit_torch_go", "reports/nukit_torch_go.pdf")]:
            resp = client.get(f"{API}/lamps/info/{key}", params={"include_hires": False})
            assert resp.status_code == 200, resp.text
            assert resp.json()["report_url"] == path


class TestFloorPlacement:
    def _session(self, client, preset_id="nukit_torch_go"):
        headers = _new_session(client)
        resp = client.post(
            f"{API}/session/init",
            json={
                "room": {"x": 4.0, "y": 6.0, "z": 2.7, "units": "meters"},
                "lamps": [{"id": "L1", "preset_id": preset_id, "lamp_type": "krcl_222",
                           "x": 2.0, "y": 3.0, "z": 2.6, "aimx": 2.0, "aimy": 3.0, "aimz": 0.0}],
                "zones": [],
            },
            headers=headers,
        )
        assert resp.status_code == 200, resp.text
        return headers

    def test_torches_default_to_the_floor(self, client):
        presets = {p["id"]: p for p in client.get(f"{API}/lamps/options").json()["presets"]}
        assert presets["nukit_torch_go"]["default_placement_mode"] == "floor"
        assert presets["nukit_torch_v1"]["default_placement_mode"] == "floor"

    def test_default_placement_stands_the_torch_on_the_floor_aimed_up(self, client):
        headers = self._session(client)
        r = client.post(f"{API}/session/lamps/L1/place", json={}, headers=headers).json()
        assert r["mode"] == "floor"
        assert 0.1 < r["z"] < 0.17
        assert (r["aimx"], r["aimy"], r["aimz"]) == (r["x"], r["y"], 2.7)

    def test_any_lamp_can_be_placed_on_the_floor(self, client):
        headers = self._session(client, "aerolamp")
        r = client.post(f"{API}/session/lamps/L1/place", json={"mode": "floor"}, headers=headers).json()
        assert r["z"] < 0.2 and r["aimz"] == 2.7

    def test_mass_placement_accepts_floor(self, client):
        headers = self._session(client)
        r = client.post(f"{API}/session/lamps/place-all", json={"lamps_by_mode": {"floor": ["L1"]}}, headers=headers)
        assert r.status_code == 200, r.text
        assert r.json()["placements"]["L1"]["z"] < 0.2
