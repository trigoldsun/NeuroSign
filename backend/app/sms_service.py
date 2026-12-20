"""Aliyun Phone Number Verification Service (号码认证服务 PNVS, API 2017-05-25) SMS verification client.

Uses the product-specific endpoint ``dypnsapi.aliyuncs.com`` and actions
``SendSmsVerifyCode`` / ``CheckSmsVerifyCode`` — NOT the SMS service ``dysmsapi``.
Requests are signed with the official RPC SignatureVersion 1.0 (HMAC-SHA1) scheme.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import logging
import uuid
from datetime import datetime, timezone
from typing import Any
from urllib.parse import quote

import httpx

logger = logging.getLogger("qiyin.sms")

PROVIDER_NAME = "aliyun_pnvs"
DYPNS_ENDPOINT = "https://dypnsapi.aliyuncs.com/"
DYPNS_API_VERSION = "2017-05-25"


class SmsProviderError(Exception):
    def __init__(self, code: str, message: str = "", request_id: str | None = None, http_status: int | None = None):
        self.code = (code or "UNKNOWN").strip()
        self.message = (message or "").strip()
        self.request_id = request_id
        self.http_status = http_status
        super().__init__(f"{self.code}: {self.message}" if self.message else self.code)


_FRIENDLY_ERRORS = {
    "MOBILE_NUMBER_ILLEGAL": "手机号格式不正确",
    "ILLEGAL_MOBILE": "手机号格式不正确",
    "BUSINESS_LIMIT_CONTROL": "该手机号今日发送次数已达上限",
    "FREQUENCY_FAIL": "发送过于频繁，请稍后再试",
    "INVALID_PARAMETERS": "短信参数不合法，请检查签名、模板与模板参数配置",
    "FUNCTION_NOT_OPENED": "号码认证服务短信认证功能未开通",
    "InvalidAccessKeyId": "AccessKey ID 无效",
    "InvalidAccessKeyId.NotFound": "AccessKey ID 无效",
    "InvalidAccessKeyId.Inactive": "AccessKey 已被禁用",
    "SignatureDoesNotMatch": "AccessKey Secret 不正确或签名不匹配",
    "InvalidTimeStamp.Expired": "请求时间戳过期，请检查服务器时间",
    "Forbidden.RAM": "当前 AccessKey 没有号码认证服务权限",
    "Forbidden.NoPermission": "当前 AccessKey 没有号码认证服务权限（请为 RAM 用户授予 dypns:SendSmsVerifyCode 与 dypns:CheckSmsVerifyCode）",
    "NoPermission": "当前 AccessKey 没有号码认证服务权限",
    "isv.BUSINESS_LIMIT_CONTROL": "该手机号今日发送次数已达上限",
    "isv.MOBILE_NUMBER_ILLEGAL": "手机号格式不正确",
    "isv.INVALID_PARAMETERS": "短信参数不合法，请检查签名、模板与模板参数配置",
}


def friendly_error(code: str, fallback: str = "") -> str:
    c = (code or "").strip()
    if c in _FRIENDLY_ERRORS:
        return _FRIENDLY_ERRORS[c]
    # Aliyun sometimes prefixes product codes, e.g. "isv." or "dypns."
    tail = c.split(".")[-1]
    if tail in _FRIENDLY_ERRORS:
        return _FRIENDLY_ERRORS[tail]
    return fallback or c or "短信服务调用失败"


def _percent_encode(value: str) -> str:
    return quote(str(value), safe="~", encoding="utf-8")


def sign_rpc(params: dict[str, Any], access_key_secret: str, method: str = "POST") -> str:
    """Compute Aliyun RPC SignatureVersion 1.0 signature (HMAC-SHA1, Base64)."""
    pairs = sorted((str(k), str(v)) for k, v in params.items() if k != "Signature")
    canonical = "&".join(f"{_percent_encode(k)}={_percent_encode(v)}" for k, v in pairs)
    string_to_sign = f"{method.upper()}&{_percent_encode('/')}&{_percent_encode(canonical)}"
    digest = hmac.new(
        (access_key_secret + "&").encode("utf-8"), string_to_sign.encode("utf-8"), hashlib.sha1
    ).digest()
    return base64.b64encode(digest).decode("ascii")


def _http_post(url: str, data: dict[str, str], timeout: float) -> tuple[int, dict]:
    """Low-level transport (patched in tests)."""
    with httpx.Client(timeout=timeout) as client:
        resp = client.post(
            url,
            data=data,
            headers={"Accept": "application/json", "Content-Type": "application/x-www-form-urlencoded"},
        )
    try:
        payload = resp.json()
    except Exception:  # noqa: BLE001
        payload = {}
    if not isinstance(payload, dict):
        payload = {}
    return resp.status_code, payload


def _call(sms: Any, action: str, biz_params: dict[str, Any]) -> dict:
    params: dict[str, str] = {
        "Action": action,
        "Version": DYPNS_API_VERSION,
        "Format": "JSON",
        "AccessKeyId": sms.access_key_id,
        "SignatureMethod": "HMAC-SHA1",
        "SignatureVersion": "1.0",
        "SignatureNonce": uuid.uuid4().hex,
        "Timestamp": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
    for key, value in biz_params.items():
        if value is None:
            continue
        text = str(value)
        if text == "":
            continue
        params[key] = text
    params["Signature"] = sign_rpc(params, sms.access_key_secret, method="POST")
    try:
        status, payload = _http_post(DYPNS_ENDPOINT, params, float(sms.timeout_seconds))
    except Exception as exc:  # noqa: BLE001
        raise SmsProviderError("NETWORK_ERROR", f"无法连接阿里云号码认证服务：{type(exc).__name__}") from exc
    code = str(payload.get("Code") or f"HTTP_{status}")
    if status >= 400 or payload.get("Code") != "OK" or payload.get("Success") is not True:
        raise SmsProviderError(
            code,
            str(payload.get("Message") or ""),
            request_id=payload.get("RequestId"),
            http_status=status,
        )
    return payload


def send_verify_code(sms: Any, phone: str, out_id: str = "") -> dict:
    """Send an Aliyun-generated verification code (TemplateParam uses ``##code##``)."""
    biz = {
        "PhoneNumber": phone,
        "SignName": sms.sign_name,
        "TemplateCode": sms.template_code,
        "TemplateParam": sms.template_param,
        "OutId": out_id,
        "CodeLength": sms.code_length,
        "ValidTime": sms.valid_time_seconds,
        "DuplicatePolicy": 1,
        "Interval": sms.interval_seconds,
        "CodeType": 1,
        "ReturnVerifyCode": "false",
        "AutoRetry": 1,
        "CountryCode": sms.country_code,
    }
    if sms.scheme_name:
        biz["SchemeName"] = sms.scheme_name
    data = _call(sms, "SendSmsVerifyCode", biz)
    model = data.get("Model") or {}
    return {
        "requestId": data.get("RequestId") or "",
        "bizId": str(model.get("BizId") or ""),
        "outId": str(model.get("OutId") or out_id),
    }


def check_verify_code(sms: Any, phone: str, verify_code: str, out_id: str = "") -> dict:
    """Verify a code previously sent through ``send_verify_code`` with the same account/scheme."""
    biz = {
        "PhoneNumber": phone,
        "VerifyCode": verify_code,
        "CountryCode": sms.country_code,
        "CaseAuthPolicy": 1,
    }
    if sms.scheme_name:
        biz["SchemeName"] = sms.scheme_name
    if out_id:
        biz["OutId"] = out_id
    data = _call(sms, "CheckSmsVerifyCode", biz)
    model = data.get("Model") or {}
    result = str(model.get("VerifyResult") or "")
    return {
        "verified": result == "PASS",
        "verifyResult": result or "UNKNOWN",
        "requestId": data.get("RequestId") or "",
        "outId": str(model.get("OutId") or out_id),
    }
