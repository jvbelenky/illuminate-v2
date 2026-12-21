"""The production frontend server: SPA fallback, real 404s, cache headers."""
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.spa_static import IMMUTABLE_CACHE, REVALIDATE_CACHE, SPAStaticFiles


@pytest.fixture
def client(tmp_path):
    (tmp_path / "index.html").write_text("<!doctype html><title>app</title>")
    immutable = tmp_path / "_app" / "immutable" / "entry"
    immutable.mkdir(parents=True)
    (immutable / "app.abc123.js").write_text("export {}")
    (tmp_path / "reports").mkdir()
    (tmp_path / "reports" / "r.pdf").write_bytes(b"%PDF-1.7")
    app = FastAPI()
    app.mount("/", SPAStaticFiles(directory=tmp_path, html=True), name="frontend")
    return TestClient(app)


def test_page_is_revalidated(client):
    r = client.get("/")
    assert r.status_code == 200 and "text/html" in r.headers["content-type"]
    assert r.headers["cache-control"] == REVALIDATE_CACHE


def test_app_route_falls_back_to_page(client):
    r = client.get("/some/client/route")
    assert r.status_code == 200 and "<title>app</title>" in r.text
    assert r.headers["cache-control"] == REVALIDATE_CACHE


def test_hashed_build_files_are_cached_for_good(client):
    r = client.get("/_app/immutable/entry/app.abc123.js")
    assert r.status_code == 200
    assert r.headers["cache-control"] == IMMUTABLE_CACHE


def test_other_files_are_revalidated(client):
    r = client.get("/reports/r.pdf")
    assert r.status_code == 200 and r.content.startswith(b"%PDF")
    assert r.headers["cache-control"] == REVALIDATE_CACHE


@pytest.mark.parametrize("path", ["/_app/immutable/entry/app.gone99.js", "/reports/missing.pdf", "/api/v1/nope"])
def test_missing_files_and_api_paths_are_404(client, path):
    r = client.get(path)
    assert r.status_code == 404
    assert "text/html" not in r.headers.get("content-type", "")
