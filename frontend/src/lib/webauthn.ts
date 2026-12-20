import { api, ApiError } from "./api";
import type { Me } from "./types";

function b64urlToBuf(value: string): ArrayBuffer {
  const pad = "=".repeat((4 - (value.length % 4)) % 4);
  const base64 = (value + pad).replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function bufToB64url(buf: ArrayBuffer | null | undefined): string {
  if (!buf) return "";
  const bytes = new Uint8Array(buf);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function isPasskeySupported(): boolean {
  return typeof window !== "undefined" && typeof window.PublicKeyCredential !== "undefined" && Boolean(navigator.credentials);
}

function prepareCreationOptions(options: any): PublicKeyCredentialCreationOptions {
  const pk = options?.publicKey || {};
  return {
    ...pk,
    challenge: b64urlToBuf(pk.challenge),
    user: { ...pk.user, id: b64urlToBuf(pk.user.id) },
    excludeCredentials: (pk.excludeCredentials || []).map((c: any) => ({ ...c, id: b64urlToBuf(c.id) })),
  } as PublicKeyCredentialCreationOptions;
}

function prepareRequestOptions(options: any): PublicKeyCredentialRequestOptions {
  const pk = options?.publicKey || {};
  return {
    ...pk,
    challenge: b64urlToBuf(pk.challenge),
    allowCredentials: pk.allowCredentials
      ? pk.allowCredentials.map((c: any) => ({ ...c, id: b64urlToBuf(c.id) }))
      : undefined,
  } as PublicKeyCredentialRequestOptions;
}

function registrationToJSON(cred: PublicKeyCredential): Record<string, any> {
  const resp = cred.response as AuthenticatorAttestationResponse;
  return {
    id: cred.id,
    rawId: bufToB64url(cred.rawId),
    type: cred.type,
    response: {
      clientDataJSON: bufToB64url(resp.clientDataJSON),
      attestationObject: bufToB64url(resp.attestationObject),
      transports: typeof (resp as any).getTransports === "function" ? (resp as any).getTransports() : undefined,
    },
    clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
  };
}

function assertionToJSON(cred: PublicKeyCredential): Record<string, any> {
  const resp = cred.response as AuthenticatorAssertionResponse;
  return {
    id: cred.id,
    rawId: bufToB64url(cred.rawId),
    type: cred.type,
    response: {
      clientDataJSON: bufToB64url(resp.clientDataJSON),
      authenticatorData: bufToB64url(resp.authenticatorData),
      signature: bufToB64url(resp.signature),
      userHandle: resp.userHandle ? bufToB64url(resp.userHandle) : undefined,
    },
    clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
  };
}

export function passkeyErrorText(error: unknown): string {
  if (error instanceof ApiError) return error.detail;
  if (error instanceof DOMException) {
    if (error.name === "NotAllowedError") return "操作已取消或超时，请重试";
    if (error.name === "InvalidStateError") return "该设备上已存在此通行密钥";
    if (error.name === "SecurityError") return "当前域名或连接不安全，无法使用通行密钥";
    if (error.name === "NotSupportedError") return "当前设备或浏览器不支持此通行密钥方式";
  }
  return error instanceof Error ? error.message : "通行密钥操作失败";
}

export async function registerPasskey(name?: string): Promise<void> {
  if (!isPasskeySupported()) throw new Error("当前浏览器不支持 WebAuthn 通行密钥");
  const start = await api<{ challenge_id: string; options: any }>("/auth/webauthn/register/options", { method: "POST", body: JSON.stringify({}) });
  const cred = await navigator.credentials.create({ publicKey: prepareCreationOptions(start.options) });
  if (!cred) throw new Error("未创建通行密钥");
  await api("/auth/webauthn/register/verify", {
    method: "POST",
    body: JSON.stringify({ challenge_id: start.challenge_id, name: name || undefined, credential: registrationToJSON(cred as PublicKeyCredential) }),
  });
}

export async function loginWithPasskey(email?: string): Promise<Me> {
  if (!isPasskeySupported()) throw new Error("当前浏览器不支持 WebAuthn 通行密钥");
  const start = await api<{ challenge_id: string; options: any }>("/auth/webauthn/login/options", {
    method: "POST",
    body: JSON.stringify({ email: email ? email : null }),
  });
  const cred = await navigator.credentials.get({ publicKey: prepareRequestOptions(start.options) });
  if (!cred) throw new Error("未选择通行密钥");
  return await api<Me>("/auth/webauthn/login/verify", {
    method: "POST",
    body: JSON.stringify({ challenge_id: start.challenge_id, credential: assertionToJSON(cred as PublicKeyCredential) }),
  });
}

export async function stepUpWithPasskey(): Promise<{ token: string; level?: string }> {
  if (!isPasskeySupported()) throw new Error("当前浏览器不支持 WebAuthn 通行密钥");
  const start = await api<{ challenge_id: string; options: any }>("/auth/step-up/webauthn/options", { method: "POST", body: JSON.stringify({}) });
  const cred = await navigator.credentials.get({ publicKey: prepareRequestOptions(start.options) });
  if (!cred) throw new Error("未选择通行密钥");
  return await api<{ token: string; level?: string }>("/auth/step-up/webauthn/verify", {
    method: "POST",
    body: JSON.stringify({ challenge_id: start.challenge_id, credential: assertionToJSON(cred as PublicKeyCredential) }),
  });
}
