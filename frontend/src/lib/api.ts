export class ApiError extends Error {
  status: number;
  code: string;
  detail: string;
  errors: { path?: string; message: string }[];
  requestId?: string;
  retryAfter?: number;
  attemptsRemaining?: number;
  lockUntil?: string;

  constructor(status: number, code: string, detail: string, errors: { path?: string; message: string }[] = [], requestId?: string, headers?: Headers) {
    super(detail);
    this.status = status;
    this.code = code;
    this.detail = detail;
    this.errors = errors;
    this.requestId = requestId;
    const retry = headers?.get("Retry-After");
    if (retry && !Number.isNaN(Number(retry))) this.retryAfter = Number(retry);
    const remaining = headers?.get("X-Attempts-Remaining");
    if (remaining !== null && remaining !== undefined && !Number.isNaN(Number(remaining))) this.attemptsRemaining = Number(remaining);
    const lock = headers?.get("X-Lock-Until");
    if (lock) this.lockUntil = lock;
  }
}

let csrfToken = "";
let stepUpToken = "";

export function setCsrfToken(token: string) {
  csrfToken = token || "";
}

export function getCsrfToken(): string {
  return csrfToken;
}

export function setStepUpToken(token: string) {
  stepUpToken = token || "";
}

export function getStepUpToken(): string {
  return stepUpToken;
}

export async function api<T = any>(path: string, options: RequestInit & { rawBody?: boolean } = {}): Promise<T> {
  const { rawBody, ...init } = options;
  const headers = new Headers(init.headers || {});
  headers.set("Accept", "application/json");
  const method = (init.method || "GET").toUpperCase();
  const isForm = typeof FormData !== "undefined" && init.body instanceof FormData;
  if (init.body && !isForm && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  if (method !== "GET" && method !== "HEAD" && csrfToken) headers.set("X-CSRF-Token", csrfToken);
  if (method !== "GET" && method !== "HEAD" && stepUpToken && !headers.has("X-Step-Up-Token")) headers.set("X-Step-Up-Token", stepUpToken);
  const response = await fetch(`/api/v1${path}`, {
    ...init,
    method,
    headers,
    credentials: "include",
  });
  if (response.status === 204) return undefined as T;
  const contentType = response.headers.get("content-type") || "";
  let payload: any = null;
  if (contentType.includes("json")) {
    payload = await response.json().catch(() => null);
  }
  if (!response.ok) {
    const code = payload?.code || `http_${response.status}`;
    const detail = payload?.detail || (typeof payload === "string" ? payload : "") || `请求失败（${response.status}）`;
    throw new ApiError(response.status, code, detail, payload?.errors || [], payload?.requestId, response.headers);
  }
  if (rawBody) return payload as T;
  return payload as T;
}

export async function apiBlob(path: string, init: RequestInit = {}): Promise<Blob> {
  const headers = new Headers(init.headers || {});
  if (!headers.has("Accept")) headers.set("Accept", "application/pdf,image/*,text/csv,application/json,application/zip");
  if (stepUpToken && !headers.has("X-Step-Up-Token")) headers.set("X-Step-Up-Token", stepUpToken);
  const response = await fetch(`/api/v1${path}`, { ...init, credentials: "include", headers });
  if (!response.ok) {
    let detail = `请求失败（${response.status}）`;
    let code = "blob_failed";
    try {
      const p = await response.json();
      detail = p.detail || detail;
      code = p.code || code;
    } catch {
      /* ignore */
    }
    throw new ApiError(response.status, code, detail);
  }
  return response.blob();
}

export async function signApi<T = any>(path: string, options: RequestInit & { csrf?: string } = {}): Promise<T> {
  const { csrf, ...init } = options;
  const headers = new Headers(init.headers || {});
  headers.set("Accept", "application/json");
  if (init.body && !(init.body instanceof FormData) && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  if ((init.method || "GET").toUpperCase() !== "GET" && csrf) headers.set("X-Sign-CSRF", csrf);
  const response = await fetch(`/api/v1/signing${path}`, { ...init, headers, credentials: "include" });
  const ct = response.headers.get("content-type") || "";
  const payload = ct.includes("json") ? await response.json().catch(() => null) : null;
  if (!response.ok) {
    throw new ApiError(response.status, payload?.code || `http_${response.status}`, payload?.detail || `请求失败（${response.status}）`, payload?.errors || [], payload?.requestId, response.headers);
  }
  return payload as T;
}

export async function signBlob(path: string): Promise<Blob> {
  const response = await fetch(`/api/v1/signing${path}`, { credentials: "include" });
  if (!response.ok) throw new ApiError(response.status, "blob_failed", "文件加载失败");
  return response.blob();
}
