from __future__ import annotations

import base64
import json
from typing import Any

from fido2.server import Fido2Server, reject_cross_origin
from fido2.utils import websafe_decode, websafe_encode
from fido2.webauthn import (
    AttestationConveyancePreference,
    AttestedCredentialData,
    PublicKeyCredentialDescriptor,
    PublicKeyCredentialRpEntity,
    PublicKeyCredentialType,
    ResidentKeyRequirement,
    UserVerificationRequirement,
)

from .config_service import AppConfig
from .settings import settings


def rp_config(cfg: AppConfig) -> tuple[str, str, str]:
    rp_id = settings.webauthn_rp_id
    origin = settings.webauthn_origin.rstrip("/")
    rp_name = cfg.params.brandName or "Qiyin"
    return rp_id, rp_name, origin


def build_server(cfg: AppConfig) -> Fido2Server:
    rp_id, rp_name, origin = rp_config(cfg)
    return Fido2Server(
        PublicKeyCredentialRpEntity(id=rp_id, name=rp_name),
        attestation=AttestationConveyancePreference.NONE,
        verify_origin=lambda candidate: str(candidate).rstrip("/") == origin,
        verify_top_origin=reject_cross_origin,
        timeout=60000,
    )


def to_plain(value: Any) -> Any:
    return json.loads(json.dumps(value, default=str))


def credential_from_row(row: Any) -> AttestedCredentialData:
    return AttestedCredentialData(base64.b64decode(row.credential_data))


def descriptor_from_row(row: Any) -> PublicKeyCredentialDescriptor:
    transports = [t for t in (row.transports or []) if t]
    return PublicKeyCredentialDescriptor(
        type=PublicKeyCredentialType.PUBLIC_KEY,
        id=websafe_decode(row.credential_id),
        transports=transports or None,
    )


def register_begin_options(server: Fido2Server, user_id: str, email: str, name: str, existing: list[Any]) -> tuple[dict, dict]:
    from fido2.webauthn import PublicKeyCredentialUserEntity

    user = PublicKeyCredentialUserEntity(id=user_id.encode("utf-8"), name=email, display_name=name or email)
    credentials = [credential_from_row(c) for c in existing]
    options, state = server.register_begin(
        user,
        credentials=credentials,
        resident_key_requirement=ResidentKeyRequirement.PREFERRED,
        user_verification=UserVerificationRequirement.REQUIRED,
    )
    return to_plain(dict(options)), to_plain(state)


def authenticate_begin_options(server: Fido2Server, existing: list[Any]) -> tuple[dict, dict]:
    credentials = [credential_from_row(c) for c in existing] if existing else None
    options, state = server.authenticate_begin(
        credentials=credentials,
        user_verification=UserVerificationRequirement.REQUIRED,
    )
    return to_plain(dict(options)), to_plain(state)
