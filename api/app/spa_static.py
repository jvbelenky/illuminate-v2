"""Serving the built SvelteKit frontend (Docker/production).

Unknown routes fall back to index.html so client-side routing works, but a
missing file (anything with an extension, e.g. a script from an older build)
is a real 404, as is an unknown /api path: answering it with the page breaks the old page's module load
with a confusing error instead of a clear one.

Caching: the page and other unhashed files must be revalidated on every load
(`no-cache`), or a browser may keep running an old build against a newer API.
Files under `_app/immutable/` have content hashes in their names, so they can
be cached for a year.
"""
import os

from starlette.exceptions import HTTPException
from starlette.responses import FileResponse, Response
from starlette.staticfiles import StaticFiles
from starlette.types import Scope

IMMUTABLE_PREFIX = "_app/immutable/"
IMMUTABLE_CACHE = "public, max-age=31536000, immutable"
REVALIDATE_CACHE = "no-cache"


def _is_file_path(path: str) -> bool:
    """A path naming a file (has an extension), as opposed to an app route."""
    return bool(os.path.splitext(path)[1])


class SPAStaticFiles(StaticFiles):
    """StaticFiles with SPA fallback for routes and cache headers per build asset."""

    async def get_response(self, path: str, scope: Scope) -> Response:
        try:
            response = await super().get_response(path, scope)
        except HTTPException as exc:
            if exc.status_code != 404 or _is_file_path(path) or scope["path"].startswith("/api"):
                raise
            response = FileResponse(os.path.join(self.directory, "index.html"), media_type="text/html")
        if response.status_code < 400:
            immutable = path.replace(os.sep, "/").startswith(IMMUTABLE_PREFIX)
            response.headers["Cache-Control"] = IMMUTABLE_CACHE if immutable else REVALIDATE_CACHE
        return response
