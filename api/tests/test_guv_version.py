"""The guv-calcs version string names the commit in use, not only the release."""
import json
import re
from pathlib import Path

import guv_calcs
import pytest

from api.v1 import guv_version
from api.v1.guv_version import guv_calcs_version


class FakeDist:
    def __init__(self, package_dir, direct_url):
        self._dir, self._direct_url = package_dir, direct_url

    def locate_file(self, name):
        return self._dir

    def read_text(self, name):
        return self._direct_url


@pytest.fixture(autouse=True)
def fresh():
    guv_calcs_version.cache_clear()
    yield
    guv_calcs_version.cache_clear()


PACKAGE_DIR = Path(guv_calcs.__file__).resolve().parent


def test_reads_as_a_release_or_a_commit_here():
    # A release-tag pin reads as the plain release; a commit pin or an overlaid checkout names its commit.
    assert re.fullmatch(re.escape(guv_calcs.__version__) + r"(\+[0-9a-f]{7}(\.dirty)?)?", guv_calcs_version())


def test_release_tag_install_reports_the_release_alone(monkeypatch):
    direct_url = json.dumps({"vcs_info": {"commit_id": "948ee67387f6", "requested_revision": f"v{guv_calcs.__version__}"}})
    monkeypatch.setattr(guv_version.metadata, "distribution", lambda name: FakeDist(PACKAGE_DIR, direct_url))
    assert guv_calcs_version() == guv_calcs.__version__


def test_git_install_reports_its_pinned_commit(monkeypatch):
    direct_url = json.dumps({"url": "x", "vcs_info": {"vcs": "git", "commit_id": "a5082d58c04b2154"}})
    monkeypatch.setattr(guv_version.metadata, "distribution", lambda name: FakeDist(PACKAGE_DIR, direct_url))
    assert guv_calcs_version() == f"{guv_calcs.__version__}+a5082d5"


def test_release_install_reports_the_release_alone(monkeypatch):
    monkeypatch.setattr(guv_version.metadata, "distribution", lambda name: FakeDist(PACKAGE_DIR, None))
    assert guv_calcs_version() == guv_calcs.__version__


def test_overlaid_checkout_reports_its_own_head(monkeypatch):
    direct_url = json.dumps({"vcs_info": {"commit_id": "a5082d58c04b2154"}})
    monkeypatch.setattr(guv_version.metadata, "distribution", lambda name: FakeDist(Path("/elsewhere"), direct_url))
    monkeypatch.setattr(guv_version, "_checkout_commit", lambda d: "1234567.dirty")
    assert guv_calcs_version() == f"{guv_calcs.__version__}+1234567.dirty"
