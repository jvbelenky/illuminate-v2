"""Room-level ASHRAE 241 inputs through init, update, save and load."""

import json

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
