"""Which guv-calcs the calculations ran on.

Illuminate pins guv-calcs to a git commit, so the package's release number
alone names the wrong code: the commit goes with it ("0.10.0+a5082d5").
"""
import json
import subprocess
from functools import lru_cache
from importlib import metadata
from pathlib import Path

import guv_calcs


def _installed_commit(dist: metadata.Distribution) -> str | None:
    """The commit a git install was built from (PEP 610 direct_url.json)."""
    try:
        info = json.loads(dist.read_text("direct_url.json") or "{}")
    except ValueError:
        return None
    return (info.get("vcs_info") or {}).get("commit_id")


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
        commit = _installed_commit(dist)
        commit = commit[:7] if commit else None
    else:
        # A local checkout overlaid on PYTHONPATH (scripts/guv-calcs.sh), not the install.
        commit = _checkout_commit(package_dir)
    return f"{version}+{commit}" if commit else version
