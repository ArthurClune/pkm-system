# pattern: Imperative Shell
"""FastAPI application factory."""
from __future__ import annotations

import os
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from pkm.assistant.engine import AgentEngine
from pkm.assistant.policy import available_models
from pkm.assistant.routes import router as assistant_router
from pkm.assistant.service import AssistantService
from pkm.contracts.responses import OkAck
from pkm.describe.core import enabled_reason
from pkm.describe.openai_client import OpenAIDescriber
from pkm.describe.routes import router as describe_router
from pkm.describe.service import DescribeService
from pkm.server.auth import require_auth, router as auth_router
from pkm.server.auth_gate import AuthGateMiddleware
from pkm.server.build_stamp import BuildHeaderMiddleware, BuildStamp
from pkm.server.config import Config
from pkm.server.db import init_db
from pkm.server.goodlinks_gateway import GoodlinksGateway
from pkm.server.origin_core import allowed_origins
from pkm.server.origin_guard import OriginGuardMiddleware
from pkm.server.request_log import RequestLogMiddleware
from pkm.server.routes_assets import router as assets_router
from pkm.server.routes_backup import router as backup_router
from pkm.server.routes_export import router as export_router
from pkm.server.routes_goodlinks import router as goodlinks_router
from pkm.server.routes_local import router as local_router
from pkm.server.routes_migrations import router as migrations_router
from pkm.server.routes_ops import router as ops_router
from pkm.server.routes_pages import router as pages_router
from pkm.server.routes_search import router as search_router
from pkm.server.routes_sidebar import router as sidebar_router
from pkm.server.routes_sync import router as sync_router
from pkm.server.security_headers import SecurityHeadersMiddleware
from pkm.server.throttle import LoginThrottle
from pkm.server.title_migration import check_titles_at_startup
from pkm.server.validation_echo import echo_errors
from pkm.server import wholepath  # noqa: F401 -- registers {full_path:wholepath}
from pkm.server.ws import Hub, router as ws_router


def _read_key_file(path: Path) -> str | None:
    """Stripped file contents, or None for anything short of a readable,
    UTF-8, non-empty file — a missing/unreadable/undecodable key file must
    degrade to "disabled", never crash the app factory. UnicodeDecodeError
    is a ValueError subclass, not an OSError, so it needs its own arm."""
    try:
        key = path.read_text(encoding="utf-8").strip()
    except (OSError, UnicodeDecodeError):
        return None
    return key or None


def _resolve_key(path: Path, env_var: str) -> str | None:
    """Provider-key precedence: the key file first, then the env var. A user
    may have a general-purpose key in their environment but want a
    pkm-specific key on disk for its own cost attribution, so the file — the
    pkm-specific, deliberately-provisioned source — wins."""
    return _read_key_file(path) or os.environ.get(env_var) or None


def _default_goodlinks(config: Config) -> GoodlinksGateway | None:
    """None (feature off) unless a GoodLinks API token is on disk or in the
    environment; the routes then answer 404 and `check` says disabled."""
    token = _resolve_key(config.goodlinks_api_key_file, "GOODLINKS_API_KEY")
    if token is None:
        return None
    return GoodlinksGateway(config.goodlinks_api_url, token)


def _default_describe_service(config: Config) -> DescribeService:
    api_key = _resolve_key(config.openai_api_key_file, "OPENAI_API_KEY")
    reason = enabled_reason(api_key, config.image_descriptions)
    if reason is not None:
        return DescribeService(config, None, reason)
    assert api_key is not None
    return DescribeService(
        config, OpenAIDescriber(api_key, config.image_description_model), None)


async def _validation_error(request: Request,
                            exc: Exception) -> JSONResponse:
    """FastAPI's 422, with an echo that always encodes (validation_echo)."""
    assert isinstance(exc, RequestValidationError)
    return JSONResponse(status_code=422,
                        content={"detail": echo_errors(exc.errors())})


@asynccontextmanager
async def _lifespan(app: FastAPI) -> AsyncGenerator[None]:
    # Here rather than in create_app: uvicorn configures logging between
    # building the app and starting it, so an ERROR logged earlier would
    # miss the server log.
    check_titles_at_startup(app.state.config.db_path)
    app.state.describe.start()
    yield
    try:
        await app.state.describe.close()
    finally:
        await app.state.assistant.close_all()


def create_app(
    config: Config,
    *,
    api_port: int = 8974,
    assistant_engine: AgentEngine | None = None,
    describe_service: DescribeService | None = None,
    goodlinks_gateway: GoodlinksGateway | None = None,
) -> FastAPI:
    # `api_port` is the port the server is served on: the assistant
    # harness calls back to it, and the loopback and `bind_hosts` origins
    # the Origin guard allows are built on it.

    # init_db() is idempotent and cheap (one WAL pragma + the fully
    # IF-NOT-EXISTS base schema, see schema.py), so calling it here makes
    # WAL mode + a working schema un-forgettable for any entrypoint or
    # direct create_app(config) call that serves DB routes -- including a
    # brand-new data dir that never had an import run against it.
    init_db(config.db_path)
    app = FastAPI(
        title="pkm", docs_url=None, redoc_url=None, openapi_url=None,
        lifespan=_lifespan,
    )
    app.state.config = config
    app.state.hub = Hub()
    app.state.login_throttle = LoginThrottle()
    # The z.ai GLM Coding Plan credential; presence enables the assistant's
    # glm model. Read once here — rotating the key file needs a restart.
    zai_token = _resolve_key(config.zai_api_key_file, "ZAI_API_KEY")
    if assistant_engine is None:
        from pkm.assistant.claude_engine import ClaudeEngine
        from pkm.assistant.target_reader import db_block_reader

        assistant_engine = ClaudeEngine(
            base_url=f"http://127.0.0.1:{api_port}",
            session_secret_hex=config.session_secret,
            zai_token=zai_token,
            read_blocks=db_block_reader(config.db_path),
        )
    app.state.assistant = AssistantService(
        assistant_engine,
        available_models=available_models(zai_configured=zai_token is not None),
    )
    app.state.describe = (describe_service if describe_service is not None
                          else _default_describe_service(config))
    app.state.goodlinks = (goodlinks_gateway if goodlinks_gateway is not None
                           else _default_goodlinks(config))
    # The auth gate and the Origin guard are added first, so they are
    # innermost: their refusals are logged and carry the security headers.
    # Each added middleware wraps the ones before it, so the Origin guard
    # runs before the gate and a foreign handshake sees 4403, not 4401.
    app.add_middleware(AuthGateMiddleware)
    app.add_middleware(OriginGuardMiddleware, allowed=allowed_origins(
        config.serve_origins, config.bind_hosts, api_port))
    app.add_middleware(SecurityHeadersMiddleware)
    if config.web_dist is not None:
        app.add_middleware(BuildHeaderMiddleware,
                           stamp=BuildStamp(config.web_dist))
    app.add_middleware(RequestLogMiddleware)
    app.add_exception_handler(RequestValidationError, _validation_error)
    app.include_router(auth_router)

    api = APIRouter(dependencies=[Depends(require_auth)])

    @api.get("/api/openapi.json")
    def openapi_schema() -> JSONResponse:
        return JSONResponse(app.openapi())

    app.include_router(api)
    app.include_router(ops_router)
    app.include_router(pages_router)
    app.include_router(search_router)
    app.include_router(sidebar_router)
    app.include_router(sync_router)
    app.include_router(assets_router)
    app.include_router(local_router)
    app.include_router(goodlinks_router)
    app.include_router(describe_router)
    app.include_router(export_router)
    app.include_router(backup_router)
    app.include_router(migrations_router)
    app.include_router(ws_router)
    app.include_router(assistant_router)

    @app.get("/healthz", response_model=OkAck)
    def healthz() -> OkAck:
        return OkAck(ok=True)

    if config.web_dist is not None:
        app.mount("/app-assets",
                  StaticFiles(directory=config.web_dist / "app-assets"),
                  name="app-assets")
        index_html = config.web_dist / "index.html"

        web_dist_root = config.web_dist.resolve()

        @app.get("/{full_path:wholepath}", include_in_schema=False)
        def spa(full_path: str) -> FileResponse:
            # Real API/asset routes are registered earlier and win; anything
            # still hitting these prefixes is a miss, not a client-side route.
            if full_path.split("/", 1)[0] in ("api", "assets", "app-assets"):
                raise HTTPException(status_code=404, detail="not found")
            # Root-level build files (sw.js, manifest.webmanifest, icons)
            # must be served as themselves: a service worker script that
            # falls back to index.html breaks registration outright. The SW
            # byte-compares itself on update checks, so no-cache keeps
            # deploys picked up promptly (matching index.html below).
            # A NUL, an over-long component or a link loop makes resolve()
            # or is_file() raise (ValueError, OSError, RuntimeError). Such a
            # path names no file, so it gets the shell like any other
            # client-side route (a long page title reloads into the app).
            served: Path | None = None
            try:
                candidate = (web_dist_root / full_path).resolve()
                if (full_path and candidate.is_relative_to(web_dist_root)
                        and candidate.is_file()):
                    served = candidate
            except (ValueError, OSError, RuntimeError):
                pass
            if served is not None:
                return FileResponse(served,
                                    headers={"Cache-Control": "no-cache"})
            # index.html references hashed bundle filenames, so it must be
            # revalidated on every request or browsers keep serving stale
            # bundle references after a deploy.
            return FileResponse(index_html, headers={"Cache-Control": "no-cache"})

    return app
