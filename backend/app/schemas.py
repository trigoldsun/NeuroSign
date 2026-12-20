from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field


class RegisterIn(BaseModel):
    name: str = Field(min_length=1, max_length=50)
    email: str = Field(min_length=3, max_length=254)
    password: str = Field(min_length=10, max_length=128)
    workspace_name: str = Field(min_length=1, max_length=60)
    human_token: str | None = None
    remember_device: bool = False


class LoginIn(BaseModel):
    email: str = Field(min_length=3, max_length=254)
    password: str = Field(min_length=1, max_length=128)
    human_token: str | None = None
    remember_device: bool = False


class HumanVerifyIn(BaseModel):
    id: str
    answer: str = Field(min_length=1, max_length=20)


class SmsSendIn(BaseModel):
    phone: str = Field(min_length=5, max_length=24)


class SmsVerifyIn(BaseModel):
    phone: str = Field(min_length=5, max_length=24)
    code: str = Field(min_length=4, max_length=8)


class SmtpTestIn(BaseModel):
    to: str = Field(min_length=3, max_length=254)


class SmsTestIn(BaseModel):
    phone: str = Field(min_length=5, max_length=24)


class EnvelopeCreateIn(BaseModel):
    title: str | None = Field(default=None, max_length=150)


class RecipientIn(BaseModel):
    id: str | None = None
    name: str = Field(min_length=1, max_length=60)
    email: str = Field(min_length=3, max_length=254)
    role: Literal["signer", "approver", "reviewer", "cc", "certified_delivery"] = "signer"
    routing_order: int = Field(default=1, ge=1, le=999)
    auth_method: Literal["none", "access_code", "email_otp"] = "none"
    access_code: str | None = Field(default=None, max_length=24)


class FieldIn(BaseModel):
    id: str | None = None
    document_id: str
    recipient_id: str
    type: str
    page_number: int = Field(default=1, ge=1)
    x: float = 0.1
    y: float = 0.1
    width: float = 0.2
    height: float = 0.04
    required: bool = False
    readonly: bool = False
    label: str = Field(default="字段", max_length=60)
    placeholder: str = Field(default="", max_length=80)
    default_value: str | None = None
    validation: dict[str, Any] = Field(default_factory=dict)
    options: list[str] = Field(default_factory=list)
    group_key: str | None = None
    tab_order: int = 0
    date_format: str | None = Field(default=None, max_length=40)
    signature_style: str | None = Field(default=None, max_length=16)


class EnvelopePatchIn(BaseModel):
    version: int | None = None
    title: str | None = Field(default=None, max_length=150)
    email_subject: str | None = Field(default=None, max_length=150)
    email_message: str | None = Field(default=None, max_length=2000)
    expire_days: int | None = Field(default=None, ge=1, le=999)
    reminder_enabled: bool | None = None
    first_reminder_days: int | None = Field(default=None, ge=1, le=999)
    reminder_interval_days: int | None = Field(default=None, ge=0, le=999)
    max_reminders: int | None = Field(default=None, ge=1, le=999)
    recipients: list[RecipientIn] | None = None
    fields: list[FieldIn] | None = None


class SendIn(BaseModel):
    version: int | None = None
    acknowledge_warnings: bool = True
    access_codes: dict[str, str] = Field(default_factory=dict)


class VoidIn(BaseModel):
    reason: str = Field(min_length=10, max_length=500)


class ResendIn(BaseModel):
    recipient_ids: list[str] | None = None


class CorrectionIn(BaseModel):
    version: int | None = None
    recipients: list[RecipientIn]


class VerifyIn(BaseModel):
    envelope_id: str = Field(min_length=3, max_length=64)
    verification_code: str = Field(min_length=4, max_length=32)


class AccessCodeIn(BaseModel):
    code: str = Field(min_length=1, max_length=32)


class OtpSendIn(BaseModel):
    timezone: str | None = Field(default=None, max_length=64)


class OtpVerifyIn(BaseModel):
    code: str = Field(min_length=4, max_length=12)


class ContextPatchIn(BaseModel):
    timezone: str | None = Field(default=None, max_length=64)


class ConsentIn(BaseModel):
    accepted: bool = True
    version_id: str = Field(min_length=1, max_length=36)
    body_sha256: str | None = None


class SignatureAdoptIn(BaseModel):
    kind: Literal["signature", "initial"]
    method: Literal["typed", "drawn", "uploaded"] = "drawn"
    typed_text: str | None = Field(default=None, max_length=40)
    image_data: str | None = None  # data:image/png;base64,...


class ValuesIn(BaseModel):
    values: dict[str, Any] = Field(default_factory=dict)
    timezone: str | None = None


class CompleteIn(BaseModel):
    values: dict[str, Any] = Field(default_factory=dict)
    timezone: str | None = None
    approval_comment: str | None = Field(default=None, max_length=1000)
    idempotency_key: str | None = None
    intent_confirmed: bool = False


class StepUpIn(BaseModel):
    password: str = Field(min_length=1, max_length=128)


class DisclosurePublishIn(BaseModel):
    body: str = Field(min_length=20, max_length=20000)


class RetentionRunIn(BaseModel):
    confirm: bool = False
    dry_run: bool = True


class MemberSuspendIn(BaseModel):
    reason: str = Field(default="", max_length=300)


class DeclineIn(BaseModel):
    reason: str = Field(min_length=10, max_length=500)


class MemberRoleIn(BaseModel):
    role: Literal["owner", "admin", "sender", "auditor"]


class WorkspacePatchIn(BaseModel):
    name: str = Field(min_length=1, max_length=80)


class ProfilePatchIn(BaseModel):
    name: str = Field(min_length=1, max_length=50)
    timezone: str = Field(min_length=1, max_length=64)


class PasswordChangeIn(BaseModel):
    old_password: str = Field(min_length=1, max_length=128)
    new_password: str = Field(min_length=10, max_length=128)


class IpRuleIn(BaseModel):
    effect: Literal["allow", "deny"]
    cidr: str = Field(min_length=2, max_length=64)
    note: str = Field(default="", max_length=120)


class PurgeIn(BaseModel):
    confirm_name: str = Field(min_length=1, max_length=80)


class InviteCreateIn(BaseModel):
    email: str = Field(min_length=3, max_length=254)
    role: Literal["owner", "admin", "sender", "auditor"] = "sender"


class InviteAcceptIn(BaseModel):
    token: str = Field(min_length=16, max_length=256)


class InviteAcceptNewIn(BaseModel):
    token: str = Field(min_length=16, max_length=256)
    name: str = Field(min_length=1, max_length=50)
    password: str = Field(min_length=10, max_length=128)


class PasswordResetRequestIn(BaseModel):
    email: str = Field(min_length=3, max_length=254)


class PasswordResetValidateIn(BaseModel):
    token: str = Field(min_length=10, max_length=200)


class PasswordResetConfirmIn(BaseModel):
    token: str = Field(min_length=10, max_length=200)
    new_password: str = Field(min_length=10, max_length=128)


class SwitchWorkspaceIn(BaseModel):
    workspace_id: str = Field(min_length=3, max_length=36)


class LegalHoldIn(BaseModel):
    reason: str = Field(min_length=3, max_length=500)


class TemplateRecipientIn(BaseModel):
    slot: int = Field(ge=1, le=100)
    name: str | None = Field(default=None, max_length=60)
    email: str | None = Field(default=None, max_length=254)
    auth_method: Literal["none", "access_code", "email_otp"] | None = None
    access_code: str | None = Field(default=None, max_length=24)


class TemplateCreateIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    description: str = Field(default="", max_length=500)


class TemplatePatchIn(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    description: str | None = Field(default=None, max_length=500)


class TemplateUseIn(BaseModel):
    title: str | None = Field(default=None, max_length=150)
    recipients: list[TemplateRecipientIn] = Field(default_factory=list)


class CommentIn(BaseModel):
    body: str = Field(min_length=1, max_length=2000)


class CommentPatchIn(BaseModel):
    resolved: bool


class ApiKeyCreateIn(BaseModel):
    name: str = Field(min_length=1, max_length=80)


class WebhookCreateIn(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    url: str = Field(min_length=8, max_length=500)
    events: list[str] = Field(min_length=1, max_length=30)


class PublicTemplateUseIn(TemplateUseIn):
    send: bool = True


class WebAuthnRegisterVerifyIn(BaseModel):
    challenge_id: str
    name: str | None = Field(default=None, max_length=80)
    credential: dict


class WebAuthnLoginOptionsIn(BaseModel):
    email: str | None = Field(default=None, max_length=254)


class WebAuthnLoginVerifyIn(BaseModel):
    challenge_id: str
    credential: dict


class EmbeddedSigningIn(BaseModel):
    expires_minutes: int | None = Field(default=None, ge=1, le=60)


class AccessRequestIn(BaseModel):
    reason: str = Field(min_length=2, max_length=500)


class AccessDecisionIn(BaseModel):
    decision: Literal["approve", "reject"]
    note: str | None = Field(default=None, max_length=500)


class AccessReviewDecisionIn(BaseModel):
    token: str = Field(min_length=16, max_length=256)
    decision: Literal["approve", "reject"]
    note: str | None = Field(default=None, max_length=500)


class EnvelopeHandoverIn(BaseModel):
    user_id: str | None = Field(default=None, max_length=36)
