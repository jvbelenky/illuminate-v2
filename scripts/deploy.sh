#!/bin/bash
set -e
cd "$(dirname "$0")/.."

CONTAINER_NAME="illuminate-v2"
IMAGE_NAME="illuminate-v2"
KEEP_IMAGES=20

# Throwaway test deployment: a second container from whatever main currently
# is (no release tag required), on its own port, served under a path prefix of
# the production host. nginx strips the prefix (`location /test/ { proxy_pass
# http://127.0.0.1:8001/; }`), so the backend still sees "/" while the
# frontend is built with the prefix baked into its asset and API URLs.
# See README "Test deployment" for the one-time nginx setup.
TEST_CONTAINER_NAME="illuminate-v2-test"
TEST_IMAGE_NAME="illuminate-v2-test"
TEST_PORT=8001
TEST_BASE_PATH="/test"
TEST_URL="https://illuminate.osluv.org${TEST_BASE_PATH}"
TEST_CORS_ORIGIN="https://illuminate.osluv.org"
KEEP_TEST_IMAGES=3

# The host (8 GB, shared with other containers) went into swap when a few
# reflectance calculations ran at once, which slowed every request for every
# user. The cap keeps illuminate from taking the host down with it: past it
# the container is OOM-killed and restarts (sessions are re-created by the
# frontend from sessionStorage). It is sized with the per-calculation budget
# in api/api/v1/resource_limits.py (MAX_PEAK_MEMORY_MB x MAX_CONCURRENT_CALCULATIONS
# plus the ~400 MB baseline and idle sessions' results).
MEMORY_OPTS=(--memory=3g --memory-swap=3g)
TEST_MEMORY_OPTS=(--memory=2g --memory-swap=2g)
# uvicorn logs every request; without a cap the json-file log grows forever
LOG_OPTS=(--log-opt max-size=10m --log-opt max-file=3)

# --- Determine action ---
action="${1:-deploy}"

case "$action" in
  deploy)
    # Preflight checks
    git diff --quiet && git diff --cached --quiet \
        || { echo "Error: Working tree is dirty. Commit or stash changes first."; exit 1; }
    [ "$(git rev-parse --abbrev-ref HEAD)" = "main" ] \
        || { echo "Error: Must be on main branch (currently on $(git rev-parse --abbrev-ref HEAD))."; exit 1; }

    echo "=== Pulling latest code ==="
    git pull --rebase

    # Deploy ships the latest version release.sh tagged — it never creates one.
    # It builds from the tag, not from HEAD: commits pushed to main after the
    # release wait for the next one.
    RELEASE_TAG=$(git describe --tags --abbrev=0 --match 'v[0-9]*' HEAD 2>/dev/null) || {
      echo "Error: no release tag on main — nothing to deploy." >&2
      echo "       Cut a release first (bumps VERSION, dates the changelog, tags):" >&2
      echo "           make release VERSION=<patch|minor|major>" >&2
      exit 1
    }
    VERSION=$(git show "${RELEASE_TAG}:VERSION")
    [ "v${VERSION}" = "${RELEASE_TAG}" ] \
        || { echo "Error: ${RELEASE_TAG}'s VERSION file says ${VERSION}." >&2; exit 1; }
    AHEAD=$(git rev-list --count "${RELEASE_TAG}..HEAD")
    echo "=== Deploying ${IMAGE_NAME} v${VERSION} ==="
    [ "$AHEAD" = 0 ] || echo "    (main is ${AHEAD} commit(s) past ${RELEASE_TAG}; they ship with the next release)"

    echo "=== Building Docker image from ${RELEASE_TAG} ==="
    git archive --format=tar "${RELEASE_TAG}" \
      | docker build -t "${IMAGE_NAME}:v${VERSION}" -t "${IMAGE_NAME}:latest" -

    echo "=== Restarting container ==="
    docker stop "${CONTAINER_NAME}" || true
    docker rm "${CONTAINER_NAME}" || true
    docker run --name "${CONTAINER_NAME}" --detach \
      -p 127.0.0.1:8000:8000 \
      -e CORS_ORIGINS=https://illuminate.osluv.org \
      --restart=unless-stopped \
      "${MEMORY_OPTS[@]}" "${LOG_OPTS[@]}" \
      "${IMAGE_NAME}:v${VERSION}"

    echo "=== Cleaning up old images (keeping last ${KEEP_IMAGES}) ==="
    # List version-tagged images oldest first, skip pinned, skip recent, remove the rest
    docker images "${IMAGE_NAME}" --format '{{.Tag}} {{.ID}}' \
      | grep '^v' \
      | sort -V \
      | head -n -"${KEEP_IMAGES}" \
      | while read -r tag id; do
          # Skip pinned versions
          if docker image inspect "${IMAGE_NAME}:pinned-${tag}" &>/dev/null; then
            echo "  Keeping pinned ${tag}"
          else
            docker rmi "${IMAGE_NAME}:${tag}" 2>/dev/null || true
          fi
        done
    # Clean up any dangling images
    docker image prune -f

    echo ""
    echo "=== Done ==="
    echo "Deployed: ${IMAGE_NAME} v${VERSION}"
    echo "Logs:     docker logs ${CONTAINER_NAME}"
    echo "URL:      https://illuminate.osluv.org/"
    echo "Rollback: bash deploy.sh rollback <version>"
    ;;

  deploy-test)
    git diff --quiet && git diff --cached --quiet \
        || { echo "Error: Working tree is dirty. Commit or stash changes first."; exit 1; }

    echo "=== Pulling latest code ==="
    git pull --rebase

    # Unlike deploy, HEAD needs no release tag: the point is to let test users
    # try unreleased work. The image is tagged by commit, and the in-app
    # version string gets a "-test.<sha>" suffix so testers can tell the two
    # deployments apart when reporting bugs.
    SHA=$(git rev-parse --short HEAD)
    VERSION=$(cat VERSION)
    echo "=== Deploying ${TEST_IMAGE_NAME} v${VERSION}-test.${SHA} ==="

    echo "=== Building Docker image ==="
    docker build \
      --build-arg BASE_PATH="${TEST_BASE_PATH}" \
      --build-arg VITE_API_URL="${TEST_BASE_PATH}/api/v1" \
      --build-arg VERSION_SUFFIX="-test.${SHA}" \
      -t "${TEST_IMAGE_NAME}:${SHA}" -t "${TEST_IMAGE_NAME}:latest" .

    echo "=== Restarting test container ==="
    docker stop "${TEST_CONTAINER_NAME}" || true
    docker rm "${TEST_CONTAINER_NAME}" || true
    docker run --name "${TEST_CONTAINER_NAME}" --detach \
      -p "127.0.0.1:${TEST_PORT}:8000" \
      -e CORS_ORIGINS="${TEST_CORS_ORIGIN}" \
      --restart=unless-stopped \
      "${TEST_MEMORY_OPTS[@]}" "${LOG_OPTS[@]}" \
      "${TEST_IMAGE_NAME}:${SHA}"

    echo "=== Cleaning up old test images (keeping last ${KEEP_TEST_IMAGES}) ==="
    # Newest first by creation time; drop everything past the keep count.
    docker images "${TEST_IMAGE_NAME}" --format '{{.Tag}}' \
      | grep -v '^latest$' \
      | tail -n +"$((KEEP_TEST_IMAGES + 1))" \
      | while read -r tag; do
          docker rmi "${TEST_IMAGE_NAME}:${tag}" 2>/dev/null || true
        done
    docker image prune -f

    echo ""
    echo "=== Done ==="
    echo "Deployed: ${TEST_IMAGE_NAME} ${SHA} (v${VERSION}-test.${SHA})"
    echo "Logs:     docker logs ${TEST_CONTAINER_NAME}"
    echo "URL:      ${TEST_URL}/"
    echo "Stop:     bash deploy.sh stop-test"
    ;;

  stop-test)
    echo "=== Stopping test container ==="
    docker stop "${TEST_CONTAINER_NAME}" || true
    docker rm "${TEST_CONTAINER_NAME}" || true
    echo "Stopped ${TEST_CONTAINER_NAME} (images kept; make deploy-test brings it back)"
    ;;

  rollback)
    target="${2:-}"
    if [ -z "$target" ]; then
      echo "Usage: bash deploy.sh rollback <version>"
      echo ""
      echo "Available versions:"
      docker images "${IMAGE_NAME}" --format '  {{.Tag}}  ({{.CreatedSince}})' \
        | grep '^  v' \
        | sort -Vr
      exit 1
    fi

    # Normalize: accept both "0.1.0" and "v0.1.0"
    target="v${target#v}"

    # Verify image exists
    if ! docker image inspect "${IMAGE_NAME}:${target}" &>/dev/null; then
      echo "Error: No image found for ${IMAGE_NAME}:${target}"
      echo ""
      echo "Available versions:"
      docker images "${IMAGE_NAME}" --format '  {{.Tag}}  ({{.CreatedSince}})' \
        | grep '^  v' \
        | sort -Vr
      exit 1
    fi

    echo "=== Rolling back to ${IMAGE_NAME}:${target} ==="
    docker stop "${CONTAINER_NAME}" || true
    docker rm "${CONTAINER_NAME}" || true
    docker run --name "${CONTAINER_NAME}" --detach \
      -p 127.0.0.1:8000:8000 \
      -e CORS_ORIGINS=https://illuminate.osluv.org \
      --restart=unless-stopped \
      "${MEMORY_OPTS[@]}" "${LOG_OPTS[@]}" \
      "${IMAGE_NAME}:${target}"

    echo ""
    echo "=== Done ==="
    echo "Rolled back to: ${IMAGE_NAME}:${target}"
    echo "Logs: docker logs ${CONTAINER_NAME}"
    ;;

  pin)
    target="${2:-}"
    if [ -z "$target" ]; then
      echo "Usage: bash deploy.sh pin <version>"
      exit 1
    fi
    target="v${target#v}"

    if ! docker image inspect "${IMAGE_NAME}:${target}" &>/dev/null; then
      echo "Error: No image found for ${IMAGE_NAME}:${target}"
      exit 1
    fi

    docker tag "${IMAGE_NAME}:${target}" "${IMAGE_NAME}:pinned-${target}"
    echo "Pinned ${IMAGE_NAME}:${target} (will not be pruned)"
    ;;

  unpin)
    target="${2:-}"
    if [ -z "$target" ]; then
      echo "Usage: bash deploy.sh unpin <version>"
      exit 1
    fi
    target="v${target#v}"

    if ! docker image inspect "${IMAGE_NAME}:pinned-${target}" &>/dev/null; then
      echo "Error: No pinned image found for ${target}"
      exit 1
    fi

    docker rmi "${IMAGE_NAME}:pinned-${target}"
    echo "Unpinned ${target} (eligible for pruning)"
    ;;

  versions)
    echo "Available versions:"
    # Collect pinned tags into a set for lookup
    pinned=$(docker images "${IMAGE_NAME}" --format '{{.Tag}}' | grep '^pinned-' | sed 's/^pinned-//')
    docker images "${IMAGE_NAME}" --format '{{.Tag}}\t{{.Size}}\t{{.CreatedSince}}' \
      | grep '^v' \
      | sort -Vr \
      | while IFS=$'\t' read -r tag size age; do
          if echo "$pinned" | grep -qx "$tag"; then
            echo "  ${tag}  (${size}, ${age}) [pinned]"
          else
            echo "  ${tag}  (${size}, ${age})"
          fi
        done
    ;;

  *)
    echo "Usage: bash deploy.sh [deploy|deploy-test|stop-test|rollback|pin|unpin|versions]"
    echo ""
    echo "Commands:"
    echo "  deploy              Build and deploy the current version (default)"
    echo "  deploy-test         Build and run main HEAD (no tag needed) under /test on the prod host"
    echo "  stop-test           Stop the test container"
    echo "  rollback <version>  Revert to a previously deployed version"
    echo "  pin <version>       Pin a version (never pruned)"
    echo "  unpin <version>     Unpin a version (eligible for pruning)"
    echo "  versions            List available versions"
    exit 1
    ;;
esac
