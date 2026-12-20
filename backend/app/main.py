from __future__ import annotations

import logging
import time
import traceback
import uuid
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, PlainTextResponse
from sqlalchemy import text

from . import APP_VERSION
from .config_service import ensure_default_config
from .db import AsyncSessionLocal, init_db
from .errors import AppError
from .routers import access, auth, comments, config, developer, envelopes, invites, misc, reports, retention, signing, templates, webauthn
from .settings import assert_runtime_settings, settings
from .storage import ensure_bucket, s3_client
from .store_crypto import migrate_webhook_secrets

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
logger = logging.getLogger("qiyin.api")


_STARTED_AT = time.time()


@asynccontextmanager
async def lifespan(_: FastAPI):
    assert_runtime_settings()
    await init_db()
    try:
        ensure_bucket()
    except Exception as exc:  # noqa: BLE001
        logger.warning("object storage not ready at startup: %s", exc)
    async with AsyncSessionLocal() as db:
        await ensure_default_config(db)
    async with AsyncSessionLocal() as db:
        try:
            await migrate_webhook_secrets(db)
        except Exception as exc:  # noqa: BLE001
            logger.warning("webhook secret migration skipped: %s", exc)
    yield


app = FastAPI(
    title="Qiyin eSignature API",
    version=APP_VERSION,
    docs_url="/api/docs",
    openapi_url="/api/openapi.json",
    lifespan=lifespan,
)


@app.middleware("http")
async def request_context(request: Request, call_next):
    req_id = request.headers.get("x-request-id") or uuid.uuid4().hex[:16]
    request.state.request_id = req_id
    started = time.perf_counter()
    response = await call_next(request)
    response.headers["X-Request-ID"] = req_id
    if request.url.path != "/healthz":
        logger.info(
            "http method=%s path=%s status=%s duration_ms=%.1f request_id=%s",
            request.method,
            request.url.path,
            response.status_code,
            (time.perf_counter() - started) * 1000,
            req_id,
        )
    return response


def _problem(status: int, code: str, detail: str, request_id: str | None, errors: list | None = None, title: str = "Request failed") -> JSONResponse:
    return JSONResponse(
        status_code=status,
        media_type="application/problem+json",
        content={
            "type": "about:blank",
            "title": title,
            "status": status,
            "code": code,
            "detail": detail,
            "errors": errors or [],
            "requestId": request_id,
        },
    )


@app.exception_handler(AppError)
async def handle_app_error(request: Request, exc: AppError):
    return JSONResponse(
        status_code=exc.status,
        media_type="application/problem+json",
        headers=exc.headers,
        content={
            "type": "about:blank",
            "title": "Request failed",
            "status": exc.status,
            "code": exc.code,
            "detail": exc.detail,
            "errors": exc.errors,
            "requestId": getattr(request.state, "request_id", None),
        },
    )


@app.exception_handler(RequestValidationError)
async def handle_validation_error(request: Request, exc: RequestValidationError):
    errors = []
    for item in exc.errors():
        loc = ".".join(str(x) for x in item.get("loc", []) if x not in {"body", "query", "path"})
        errors.append({"path": loc, "message": item.get("msg", "参数不合法")})
    return JSONResponse(
        status_code=422,
        media_type="application/problem+json",
        content={
            "type": "about:blank",
            "title": "Validation failed",
            "status": 422,
            "code": "validation_failed",
            "detail": "请求参数校验未通过",
            "errors": errors,
            "requestId": getattr(request.state, "request_id", None),
        },
    )


@app.exception_handler(Exception)
async def handle_unexpected(request: Request, exc: Exception):
    logger.error("unhandled error request_id=%s\n%s", getattr(request.state, "request_id", None), traceback.format_exc())
    return JSONResponse(
        status_code=500,
        media_type="application/problem+json",
        content={
            "type": "about:blank",
            "title": "Internal error",
            "status": 500,
            "code": "internal_error",
            "detail": "服务暂时不可用，请稍后重试",
            "errors": [],
            "requestId": getattr(request.state, "request_id", None),
        },
    )


app.include_router(auth.router)
app.include_router(access.router)
app.include_router(auth.me_router)
app.include_router(config.router)
app.include_router(invites.router)
app.include_router(templates.router)
app.include_router(comments.router)
app.include_router(envelopes.router)
app.include_router(signing.router)
app.include_router(misc.router)
app.include_router(webauthn.router)
app.include_router(retention.router)
app.include_router(reports.router)
app.include_router(developer.router)
app.include_router(developer.public_router)


@app.get("/metrics", response_class=PlainTextResponse)
async def metrics():
    """Prometheus text exposition for internal scraping (API is not publicly exposed)."""
    lines: list[str] = []
    lines.append("# HELP qiyin_uptime_seconds Process uptime in seconds")
    lines.append("# TYPE qiyin_uptime_seconds gauge")
    lines.append(f"qiyin_uptime_seconds {time.time() - _STARTED_AT:.1f}")
    try:
        async with AsyncSessionLocal() as db:
            env_rows = (
                await db.execute(
                    text("SELECT status, count(*) FROM envelopes WHERE deleted_at IS NULL GROUP BY status")
                )
            ).all()
            lines.append("# HELP qiyin_envelopes_total Non-deleted envelopes by status")
            lines.append("# TYPE qiyin_envelopes_total gauge")
            for status_name, count in env_rows:
                lines.append(f'qiyin_envelopes_total{{status="{status_name}"}} {int(count)}')
            jobs = (
                await db.execute(text("SELECT status, count(*) FROM jobs GROUP BY status"))
            ).all()
            lines.append("# HELP qiyin_jobs_total Jobs by status")
            lines.append("# TYPE qiyin_jobs_total gauge")
            for status_name, count in jobs:
                lines.append(f'qiyin_jobs_total{{status="{status_name}"}} {int(count)}')
            notif = (
                await db.execute(text("SELECT status, count(*) FROM notifications GROUP BY status"))
            ).all()
            lines.append("# HELP qiyin_notifications_total Notifications by status")
            lines.append("# TYPE qiyin_notifications_total gauge")
            for status_name, count in notif:
                lines.append(f'qiyin_notifications_total{{status="{status_name}"}} {int(count)}')
            row = (
                await db.execute(
                    text(
                        "SELECT (SELECT count(*) FROM users), (SELECT count(*) FROM workspaces WHERE 1=1)"
                    )
                )
            ).first()
            if row:
                lines.append("# HELP qiyin_users_total Registered users")
                lines.append("# TYPE qiyin_users_total gauge")
                lines.append(f"qiyin_users_total {int(row[0])}")
                lines.append("# HELP qiyin_workspaces_total Workspaces")
                lines.append("# TYPE qiyin_workspaces_total gauge")
                lines.append(f"qiyin_workspaces_total {int(row[1])}")
    except Exception as exc:  # noqa: BLE001
        logger.warning("metrics query failed: %s", exc)
        lines.append("# metrics_partial true")
    lines.append("qiyin_info{env=\"" + settings.app_env.replace('"', "") + "\"} 1")
    return PlainTextResponse("\n".join(lines) + "\n")


@app.get("/healthz")
async def healthz():
    return {"status": "ok", "service": "qiyin-api", "version": APP_VERSION}


@app.get("/readyz")
async def readyz():
    checks = {"database": False, "object_storage": False}
    try:
        async with AsyncSessionLocal() as db:
            await db.execute(text("SELECT 1"))
            checks["database"] = True
    except Exception:
        pass
    try:
        s3_client().head_bucket(Bucket=settings.s3_bucket)
        checks["object_storage"] = True
    except Exception:
        pass
    ok = all(checks.values())
    return JSONResponse(status_code=200 if ok else 503, content={"status": "ok" if ok else "degraded", "checks": checks})
