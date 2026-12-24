"""Host-only authenticated WebUI routes and mutations for Agent Plugin background jobs."""

from __future__ import annotations

from typing import Any

from websockets.http11 import Request as WsRequest
from websockets.http11 import Response

from nanobot.plugins.jobs import PluginJobError, PluginJobService
from nanobot.webui.http_utils import http_error, http_json_response
from nanobot.webui.mutation import MutationResult

PLUGIN_JOBS_LIST_PATH = "/api/webui/plugin-jobs"
_SAFE_JSON_HEADERS: list[tuple[str, str]] = [
    ("Cache-Control", "no-store"),
    ("X-Content-Type-Options", "nosniff"),
]


class WebUIPluginJobsService:
    """Host-only WebUI adapter over ``PluginJobService`` (never exposed to plugin iframe bridge)."""

    def __init__(self, *, jobs: PluginJobService | None) -> None:
        self._jobs = jobs

    async def dispatch_get(
        self,
        request: WsRequest,
        got: str,
        *,
        check_api_token: Any,
    ) -> Response | None:
        if got != PLUGIN_JOBS_LIST_PATH:
            return None
        if not check_api_token(request):
            return http_error(401, "Unauthorized")
        if self._jobs is None:
            return http_json_response({"jobs": [], "sessions": []}, extra_headers=_SAFE_JSON_HEADERS)
        payload = await self._jobs.list_for_host()
        return http_json_response(payload, extra_headers=_SAFE_JSON_HEADERS)

    async def mutate_approve(self, payload: dict[str, Any]) -> MutationResult:
        if self._jobs is None:
            return MutationResult.failure(503, "plugin job service unavailable")
        job_id = payload.get("jobId")
        session_key = payload.get("sessionKey")
        share_result = payload.get("shareResult")
        if not isinstance(job_id, str) or not job_id.strip():
            return MutationResult.failure(400, "missing jobId")
        if session_key is not None and not isinstance(session_key, str):
            return MutationResult.failure(400, "sessionKey must be a string")
        if share_result is not None and type(share_result) is not bool:
            return MutationResult.failure(400, "shareResult must be a boolean")
        try:
            job = await self._jobs.approve(
                job_id=job_id.strip(),
                session_key=session_key,
                share_result=share_result,
            )
        except PluginJobError as exc:
            return MutationResult.failure(exc.status, exc.message)
        return MutationResult.success({"job": job})

    async def mutate_deny(self, payload: dict[str, Any]) -> MutationResult:
        if self._jobs is None:
            return MutationResult.failure(503, "plugin job service unavailable")
        job_id = payload.get("jobId")
        if not isinstance(job_id, str) or not job_id.strip():
            return MutationResult.failure(400, "missing jobId")
        try:
            job = await self._jobs.deny(job_id=job_id.strip())
        except PluginJobError as exc:
            return MutationResult.failure(exc.status, exc.message)
        return MutationResult.success({"job": job})

    async def mutate_cancel(self, payload: dict[str, Any]) -> MutationResult:
        if self._jobs is None:
            return MutationResult.failure(503, "plugin job service unavailable")
        job_id = payload.get("jobId")
        if not isinstance(job_id, str) or not job_id.strip():
            return MutationResult.failure(400, "missing jobId")
        try:
            job = await self._jobs.cancel(job_id=job_id.strip())
        except PluginJobError as exc:
            return MutationResult.failure(exc.status, exc.message)
        return MutationResult.success({"job": job})
