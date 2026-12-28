#!/usr/bin/env bash
# The API pins guv-calcs in api/pyproject.toml, to a git commit or, when that
# commit is a guv-calcs release, to its tag (v0.11.0); CI, Docker and production
# use exactly that. An illuminate release needs a tag pin (scripts/release.sh),
# so the main site only ever runs guv-calcs releases; test deployments may run
# any pushed commit. In dev, a local guv-calcs checkout is put
# on PYTHONPATH ahead of the pinned install, so edits there are live without
# touching api/uv.lock.
#
# Which checkout (first match):
#   GUV_CALCS_DIR=<path>     that checkout
#   GUV_CALCS_DIR=pinned     none: run against the pinned commit, as CI does
#   in an illuminate worktree named <name>, guv-calcs/.claude/worktrees/<name>
#   otherwise the guv-calcs checkout next to the main illuminate checkout
#
# Usage:
#   scripts/guv-calcs.sh status        pinned commit vs the local checkout
#   scripts/guv-calcs.sh exec CMD...   run CMD with the local checkout on PYTHONPATH
#   scripts/guv-calcs.sh pythonpath    print the overlay path (empty if none)
#   scripts/guv-calcs.sh bump [REF]    pin REF (default: local HEAD) and relock
#   scripts/guv-calcs.sh release-tag   print the pinned release tag; fail on a bare commit
set -euo pipefail

REPO_URL="https://github.com/jvbelenky/guv-calcs"
repo_root=$(git rev-parse --show-toplevel)
main_root=$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")
pyproject="$repo_root/api/pyproject.toml"

die() { echo "Error: $*" >&2; exit 1; }

local_dir() {
  if [ -n "${GUV_CALCS_DIR:-}" ]; then
    [ "$GUV_CALCS_DIR" = pinned ] && return 0
    [ -d "$GUV_CALCS_DIR/src/guv_calcs" ] || die "GUV_CALCS_DIR=$GUV_CALCS_DIR has no src/guv_calcs"
    (cd "$GUV_CALCS_DIR" && pwd)
    return 0
  fi
  local sibling paired
  sibling="$(dirname "$main_root")/guv-calcs"
  if [ "$repo_root" != "$main_root" ]; then
    paired="$sibling/.claude/worktrees/$(basename "$repo_root")"
    if [ -d "$paired/src/guv_calcs" ]; then echo "$paired"; return 0; fi
  fi
  if [ -d "$sibling/src/guv_calcs" ]; then echo "$sibling"; fi
}

# What pyproject pins: a 40-hex commit, or a release tag (vX.Y.Z)
pinned_ref() {
  grep -oP "guv-calcs @ git\+\Q$REPO_URL\E@\K([0-9a-f]{40}|v[0-9]+\.[0-9]+\.[0-9]+)(?=\")" "$pyproject" \
    || die "no guv-calcs git pin found in $pyproject"
}

# The commit that pin resolves to (a tag's commit is recorded in uv.lock)
pinned_sha() {
  local ref
  ref=$(pinned_ref)
  if [[ "$ref" =~ ^[0-9a-f]{40}$ ]]; then echo "$ref"; return 0; fi
  grep -oP "\Q$REPO_URL\E\?rev=\Q$ref\E#\K[0-9a-f]{40}" "$repo_root/api/uv.lock" | head -1 \
    | grep . || die "api/uv.lock has no commit for guv-calcs $ref (run 'uv lock' in api/)"
}

# The release tag (vX.Y.Z) on origin that names this commit, if any
release_tag_of() {
  # Prints nothing for a commit between releases; that is not an error
  git ls-remote --tags "$REPO_URL" 'v*' \
    | awk -v sha="$1" '$1 == sha { t = $2; sub("^refs/tags/", "", t); sub(/\^\{\}$/, "", t); print t }' \
    | { grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' || true; } | sort -V | tail -1
}

cmd_release_tag() {
  local ref
  ref=$(pinned_ref)
  [[ "$ref" == v* ]] || die "guv-calcs is pinned to commit ${ref:0:7}, not a release. Release guv-calcs, then 'make bump-guv-calcs REF=<tag>'"
  echo "$ref"
}

cmd_status() {
  local pin ref dir head
  ref=$(pinned_ref)
  pin=$(pinned_sha)
  if [[ "$ref" == v* ]]; then
    echo "guv-calcs pinned: release $ref (${pin:0:7})"
  else
    echo "guv-calcs pinned: ${pin:0:7} (a commit, not a release: fine for deploy-test, blocks 'make release')"
  fi
  dir=$(local_dir)
  if [ -z "$dir" ]; then
    echo "guv-calcs in use: pinned commit (no local overlay)"
    return 0
  fi
  head=$(git -C "$dir" rev-parse HEAD)
  echo "guv-calcs in use: $dir ($(git -C "$dir" rev-parse --abbrev-ref HEAD) @ ${head:0:7})"
  if [ "$head" != "$pin" ]; then
    if git -C "$dir" merge-base --is-ancestor "$pin" "$head" 2>/dev/null; then
      echo "  $(git -C "$dir" rev-list --count "$pin..$head") commit(s) ahead of the pin; 'make bump-guv-calcs' to ship them"
    else
      echo "  local HEAD has diverged from the pin (or the pin isn't fetched)"
    fi
  fi
  if [ -n "$(git -C "$dir" status --porcelain --untracked-files=no)" ]; then
    echo "  uncommitted changes in the local checkout"
  fi
}

cmd_exec() {
  local dir
  dir=$(local_dir)
  if [ -n "$dir" ]; then
    export PYTHONPATH="$dir/src${PYTHONPATH:+:$PYTHONPATH}"
  fi
  exec "$@"
}

cmd_bump() {
  local dir ref sha old oldref tag newref
  dir=$(local_dir)
  [ -n "$dir" ] || die "no local guv-calcs checkout (set GUV_CALCS_DIR)"
  ref=${1:-HEAD}
  sha=$(git -C "$dir" rev-parse --verify "$ref^{commit}") || die "unknown ref $ref in $dir"
  oldref=$(pinned_ref)
  old=$(pinned_sha)

  [ -z "$(git -C "$dir" status --porcelain --untracked-files=no)" ] \
    || echo "Warning: $dir has uncommitted changes; they are NOT part of ${sha:0:7}" >&2
  # CI and Docker fetch the pin from GitHub, so it must be pushed
  git -C "$dir" fetch -q origin
  [ -n "$(git -C "$dir" branch -r --contains "$sha")" ] \
    || die "${sha:0:7} is not on origin yet; push guv-calcs first"

  # A released commit is pinned by its tag, so the pin says it is a release
  tag=$(release_tag_of "$sha")
  # guv-calcs' release ends with a commit restoring .zenodo.json after the tag:
  # a commit that differs from its latest release only there is that release
  if [ -z "$tag" ]; then
    local near
    near=$(git -C "$dir" describe --tags --abbrev=0 --match 'v[0-9]*' "$sha" 2>/dev/null || true)
    if [ -n "$near" ] && [ -n "$(release_tag_of "$(git -C "$dir" rev-parse "$near^{commit}")")" ] \
      && [ -z "$(git -C "$dir" diff --name-only "$near" "$sha" -- . ':(exclude).zenodo.json')" ]; then
      tag=$near
      sha=$(git -C "$dir" rev-parse "$near^{commit}")
    fi
  fi
  newref=${tag:-$sha}
  [ "$newref" != "$oldref" ] || { echo "Already pinned to ${tag:-${sha:0:7}}"; return 0; }

  sed -i "s|guv-calcs @ git+$REPO_URL@$oldref\"|guv-calcs @ git+$REPO_URL@$newref\"|" "$pyproject"
  (cd "$repo_root/api" && uv lock)
  echo ""
  echo "Pinned guv-calcs ${old:0:7} -> ${tag:+release $tag, }${sha:0:7}:"
  git -C "$dir" log --oneline "$old..$sha" 2>/dev/null || true
}

case "${1:-}" in
  status) cmd_status ;;
  exec) shift; [ $# -gt 0 ] || die "exec needs a command"; cmd_exec "$@" ;;
  pythonpath) dir=$(local_dir); [ -z "$dir" ] || echo "$dir/src" ;;
  bump) shift; cmd_bump "$@" ;;
  release-tag) cmd_release_tag ;;
  *) sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
