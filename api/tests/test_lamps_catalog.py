"""Lamp catalog endpoint tests (no session needed)."""

import re
from pathlib import Path

from api.v1 import lamp_routers
from api.v1.lamp_routers import LOCAL_REPORTS, OSLUV_REPORTS, VALID_LAMPS, osluv_report_url
from tests.conftest import API


class TestLampOptions:
    def test_returns_lamp_types(self, client):
        resp = client.get(f"{API}/lamps/options")
        assert resp.status_code == 200
        data = resp.json()
        assert "lamp_types" in data
        assert len(data["lamp_types"]) >= 2
        ids = [t["id"] for t in data["lamp_types"]]
        assert "krcl_222" in ids

    def test_returns_presets(self, client):
        resp = client.get(f"{API}/lamps/options")
        assert resp.status_code == 200
        data = resp.json()
        presets = data["presets"]
        assert len(presets) >= 1
        # All presets should have an id and name
        for p in presets:
            assert "id" in p
            assert "name" in p

    def test_presets_contain_only_real_lamps(self, client):
        """The 'custom' pseudo-preset (a UI affordance) must not appear in the
        preset list — the upload entry point lives in the frontend dropdown."""
        resp = client.get(f"{API}/lamps/options")
        assert resp.status_code == 200
        presets = resp.json()["presets"]
        ids = [p["id"] for p in presets]
        assert "custom" not in ids
        assert all(p["has_ies"] for p in presets)


class TestLampPresetDetails:
    def test_valid_preset_returns_details(self, client):
        resp = client.get(f"{API}/lamps/presets/ushio_b1")
        assert resp.status_code == 200
        data = resp.json()
        assert data["id"] == "ushio_b1"
        assert data["wavelength"] == 222

    def test_invalid_preset_returns_404(self, client):
        resp = client.get(f"{API}/lamps/presets/nonexistent_lamp")
        assert resp.status_code == 404


class TestValidatePreset:
    def test_valid_returns_true(self, client):
        resp = client.get(f"{API}/lamps/validate-preset/ushio_b1")
        assert resp.status_code == 200
        assert resp.json()["valid"] is True

    def test_invalid_returns_false(self, client):
        resp = client.get(f"{API}/lamps/validate-preset/nonexistent_lamp")
        assert resp.status_code == 200
        assert resp.json()["valid"] is False


class TestLampInfo:
    def test_returns_plots_and_power(self, client):
        resp = client.get(f"{API}/lamps/info/ushio_b1")
        assert resp.status_code == 200
        data = resp.json()
        assert data["total_power_mw"] > 0
        assert len(data["photometric_plot_base64"]) > 0
        assert data["has_spectrum"] is True

    def test_invalid_returns_404(self, client):
        resp = client.get(f"{API}/lamps/info/nonexistent_lamp")
        assert resp.status_code == 404


class TestCatalogPhotometricWeb:
    def test_returns_mesh_data(self, client):
        resp = client.post(
            f"{API}/lamps/photometric-web",
            json={"preset_id": "ushio_b1"},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert "vertices" in data
        assert "triangles" in data
        assert len(data["vertices"]) > 0

    def test_invalid_returns_400(self, client):
        resp = client.post(
            f"{API}/lamps/photometric-web",
            json={"preset_id": "nonexistent_lamp"},
        )
        assert resp.status_code == 400


class TestDownloadIES:
    def test_returns_file(self, client):
        resp = client.get(f"{API}/lamps/download/ies/ushio_b1")
        assert resp.status_code == 200
        assert "application/octet-stream" in resp.headers["content-type"]

    def test_starts_with_iesna_marker(self, client):
        resp = client.get(f"{API}/lamps/download/ies/ushio_b1")
        content = resp.content
        first_line = content.split(b"\n")[0].strip().upper()
        assert b"IESNA" in first_line

    def test_invalid_returns_404(self, client):
        resp = client.get(f"{API}/lamps/download/ies/nonexistent_lamp")
        assert resp.status_code == 404


class TestDownloadSpectrum:
    def test_returns_csv(self, client):
        resp = client.get(f"{API}/lamps/download/spectrum/ushio_b1")
        assert resp.status_code == 200
        assert "text/csv" in resp.headers["content-type"]

    def test_invalid_returns_404(self, client):
        resp = client.get(f"{API}/lamps/download/spectrum/nonexistent_lamp")
        assert resp.status_code == 404


class TestLocalReports:
    """Reports illuminate hosts itself (ui/static/reports/)."""

    def test_every_local_report_file_exists_and_names_a_preset(self):
        static = Path(__file__).resolve().parents[2] / "ui" / "static"
        for key, rel in LOCAL_REPORTS.items():
            assert key in VALID_LAMPS, f"{key} is not a guv-calcs preset"
            assert not rel.startswith(("/", "http")), f"{rel} must be base-relative"
            assert (static / rel).is_file(), f"missing {static / rel}"

    def test_local_report_wins_over_probe(self, client, monkeypatch):
        monkeypatch.setitem(lamp_routers.LOCAL_REPORTS, "ushio_b1", "reports/x.pdf")
        monkeypatch.setitem(lamp_routers.REPORT_URLS, "ushio_b1", "https://example.org/r.html")
        resp = client.get(f"{API}/lamps/info/ushio_b1")
        assert resp.status_code == 200
        assert resp.json()["report_url"] == "reports/x.pdf"


class TestOsluvReports:
    """Presets' reports on reports.osluv.org, by assay id."""

    def test_every_mapped_preset_exists_and_ids_are_assay_ids(self):
        for key, assay in OSLUV_REPORTS.items():
            assert key in VALID_LAMPS, f"{key} is not a guv-calcs preset"
            assert re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", assay), key

    def test_report_url_is_the_assay_page(self):
        assert osluv_report_url("aerolamp") == "https://reports.osluv.org/assay/27c4ca60-0da7-4669-8cc7-36746a06fb62/"

    def test_a_preset_has_a_hosted_or_an_osluv_report_not_both(self):
        assert not set(OSLUV_REPORTS) & set(LOCAL_REPORTS)
