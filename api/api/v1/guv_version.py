"""Which guv-calcs the calculations ran on.

Illuminate pins guv-calcs by git: to a release tag for releases (reported as
the plain release, "0.11.0"), or to a commit between releases, where the
release number alone names the wrong code and the commit goes with it
("0.10.0+a5082d5").
"""
import json
import subprocess
from functools import lru_cache
from importlib import metadata
from pathlib import Path

import guv_calcs


def _installed_commit(dist: metadata.Distribution, version: str) -> str | None:
    """The commit a git install was built from (PEP 610 direct_url.json); none
    when it was installed by that version's release tag."""
    try:
        info = json.loads(dist.read_text("direct_url.json") or "{}")
    except ValueError:
        return None
    vcs = info.get("vcs_info") or {}
    if vcs.get("requested_revision") == f"v{version}":
        return None
    return vcs.get("commit_id")


def _checkout_commit(package_dir: Path) -> str | None:
    """HEAD of the checkout a package is imported from, marked when it has local edits."""
    def git(*args: str) -> str:
        return subprocess.run(["git", "-C", str(package_dir), *args], capture_output=True,
                              text=True, timeout=5, check=True).stdout.strip()
    try:
        head = git("rev-parse", "HEAD")
        dirty = bool(git("status", "--porcelain", "--untracked-files=no"))
    except (OSError, subprocess.SubprocessError):
        return None
    return f"{head[:7]}.dirty" if dirty else head[:7]


@lru_cache(maxsize=1)
def guv_calcs_version() -> str:
    """The guv-calcs release number, with the commit in use when it is not a plain release."""
    version = guv_calcs.__version__
    package_dir = Path(guv_calcs.__file__).resolve().parent
    try:
        dist = metadata.distribution("guv-calcs")
    except metadata.PackageNotFoundError:
        dist = None
    installed_dir = Path(dist.locate_file("guv_calcs")).resolve() if dist else None
    if installed_dir == package_dir:
        commit = _installed_commit(dist, version)
        commit = commit[:7] if commit else None
    else:
        # A local checkout overlaid on PYTHONPATH (scripts/guv-calcs.sh), not the install.
        commit = _checkout_commit(package_dir)
    return f"{version}+{commit}" if commit else version
