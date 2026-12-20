from __future__ import annotations

import asyncio
import io
import logging

import clamd

from .settings import settings

logger = logging.getLogger("qiyin.scan")


def _scan_sync(data: bytes) -> tuple[str, str]:
    """Return ('clean'|'infected', detail). Raises on engine/socket errors."""
    client = clamd.ClamdNetworkSocket(host=settings.clamav_host, port=settings.clamav_port, timeout=settings.clamav_timeout)
    result = client.instream(io.BytesIO(data))
    if not result:
        raise RuntimeError("empty clamd response")
    status, detail = next(iter(result.values()))
    status_u = str(status).upper()
    if status_u == "OK":
        return "clean", ""
    if status_u == "FOUND":
        return "infected", str(detail or "malware")
    raise RuntimeError(str(detail or status))


async def scan_bytes(data: bytes) -> tuple[str, str]:
    return await asyncio.to_thread(_scan_sync, data)
