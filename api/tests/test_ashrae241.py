"""Room-level ASHRAE 241 inputs through init, update, save and load."""

import json

import pytest

from api.v1.session_manager import get_session_manager
from tests.conftest import API

INPUTS = {
    "space_type": "Office",
    "occupants": 12,
    "sources": [
        {"kind": "outdoor_air"},
        {"kind": "filtration", "ratings": [13, "HEPA"], "recirc_flow": 100.0},
    ],
}


def get_room(headers):
    return get_session_manager().get_session(headers["X-Session-ID"]).room


def test_update_sets_and_clears_inputs(client, initialized_session):
    _, headers, *_ = initialized_session
    url = f"{API}/session/room"
    body = {"ashrae241": {"space_type": "Classrooms (age 9 plus)", "sources": [{"kind": "outdoor_air"}]}}
    assert client.patch(url, json=body, headers=headers).status_code == 200
    assert get_room(headers).ashrae241.space_type == "Classrooms (age 9 plus)"
    client.patch(url, json={"precision": 2}, headers=headers)
    assert get_room(headers).ashrae241 is not None  # absent key leaves it alone
    client.patch(url, json={"ashrae241": None}, headers=headers)
    assert get_room(headers).ashrae241 is None  # explicit null clears


def test_bad_source_kind_rejected(client, initialized_session):
    _, headers, *_ = initialized_session
    body = {"ashrae241": {"space_type": "Office", "sources": [{"kind": "uv"}]}}
    assert client.patch(f"{API}/session/room", json=body, headers=headers).status_code == 422


def test_init_carries_inputs(client, session_headers, minimal_room_config):
    room = {**minimal_room_config, "ashrae241": INPUTS}
    resp = client.post(f"{API}/session/init", json={"room": room, "lamps": [], "zones": []}, headers=session_headers)
    assert resp.status_code == 200, resp.text
    inputs = get_room(session_headers).ashrae241
    assert inputs.space_type == "Office"
    assert inputs.occupants == 12
    assert len(inputs.sources) == 2


def test_save_load_round_trip(client, initialized_session):
    _, headers, *_ = initialized_session
    assert client.patch(f"{API}/session/room", json={"ashrae241": INPUTS}, headers=headers).status_code == 200
    saved = json.loads(client.get(f"{API}/session/save", headers=headers).content)
    new = client.post(f"{API}/session/create").json()
    new_headers = {"X-Session-ID": new["session_id"], "Authorization": f"Bearer {new['token']}"}
    resp = client.post(f"{API}/session/load", json=saved, headers=new_headers)
    assert resp.status_code == 200, resp.text
    loaded = resp.json()["room"]["ashrae241"]
    assert loaded["space_type"] == "Office"
    assert loaded["occupants"] == 12
    assert [s["kind"] for s in loaded["sources"]] == ["outdoor_air", "filtration"]
    assert loaded["sources"][1]["ratings"] == [13, "HEPA"]


def test_load_without_inputs_is_null(client, initialized_session):
    _, headers, *_ = initialized_session
    saved = json.loads(client.get(f"{API}/session/save", headers=headers).content)
    new = client.post(f"{API}/session/create").json()
    new_headers = {"X-Session-ID": new["session_id"], "Authorization": f"Bearer {new['token']}"}
    resp = client.post(f"{API}/session/load", json=saved, headers=new_headers)
    assert resp.json()["room"]["ashrae241"] is None


def test_space_types(client):
    d = client.get(f"{API}/ashrae241/space-types").json()
    assert len(d["categories"]) == 25 and len(d["space_types"]) == 108
    assert set(d["space_types"][0]) == {
        "group", "name", "rp_cfm", "ra_cfm_ft2", "density_per_1000ft2",
        "category", "vocalization", "std170",
    }


def test_result_null_without_inputs(client, initialized_session):
    _, headers, *_ = initialized_session
    r = client.get(f"{API}/session/ashrae241", headers=headers)
    assert r.status_code == 200 and r.json() is None


def test_result_before_calculating(client, initialized_session):
    _, headers, *_ = initialized_session
    body = {"ashrae241": {"space_type": "Classrooms (age 9 plus)", "sources": [{"kind": "outdoor_air"}]}}
    assert client.patch(f"{API}/session/room", json=body, headers=headers).status_code == 200
    r = client.get(f"{API}/session/ashrae241", headers=headers).json()
    assert r["airflow_status"] == "incomplete" and r["incomplete_reason"] == "not_calculated"
    assert r["v_ecai"] == pytest.approx(r["occupants"] * r["ecai"], rel=1e-6)
    assert r["required_each_uv"] == pytest.approx(6.3, abs=0.05)


def test_unknown_space_type_is_client_error(client, initialized_session):
    _, headers, *_ = initialized_session
    client.patch(f"{API}/session/room", json={"ashrae241": {"space_type": "Moon base"}}, headers=headers)
    r = client.get(f"{API}/session/ashrae241", headers=headers)
    assert r.status_code == 422 and "Unknown ASHRAE 62.1 space type" in r.json()["detail"]


def test_internal_error_is_500_with_generic_detail(client, initialized_session, monkeypatch):
    _, headers, *_ = initialized_session
    body = {"ashrae241": {"space_type": "Classrooms (age 9 plus)", "sources": [{"kind": "outdoor_air"}]}}
    client.patch(f"{API}/session/room", json=body, headers=headers)
    room = get_room(headers)

    def boom():
        raise KeyError("internal state")

    monkeypatch.setattr(room, "check_ashrae241", boom)
    r = client.get(f"{API}/session/ashrae241", headers=headers)
    assert r.status_code == 500
    assert r.json()["detail"] == "ASHRAE 241 check failed"


def test_result_after_calculating(client, standard_zones_session):
    _, headers = standard_zones_session
    assert client.post(f"{API}/session/calculate", headers=headers).status_code == 200
    body = {"ashrae241": {"space_type": "Office", "occupants": 10, "sources": [{"kind": "outdoor_air"}]}}
    assert client.patch(f"{API}/session/room", json=body, headers=headers).status_code == 200
    r = client.get(f"{API}/session/ashrae241", headers=headers).json()
    assert r["airflow_status"] in {"compliant", "non_compliant", "incomplete"}
    assert r["v_uv"] is not None
    assert set(r["v_uv_ranges"]["Phage MS2"]) and len(r["v_uv_ranges"]["Phage MS2"]) == 3
    assert r["uv_safety_status"] in {"pass", "fail"}
