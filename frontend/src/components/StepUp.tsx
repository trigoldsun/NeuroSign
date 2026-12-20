import React, { createContext, useCallback, useContext, useRef, useState } from "react";
import { Fingerprint, ShieldCheck } from "lucide-react";
import { useConfig } from "../config/ConfigProvider";
import { api, ApiError, setStepUpToken } from "../lib/api";
import { passkeyErrorText, stepUpWithPasskey } from "../lib/webauthn";
import { Button, Field, Input, Modal, useToast } from "./ui";

type StepUpMode = "password" | "strong";

interface StepUpContextValue {
  withStepUp: <T>(fn: () => Promise<T>) => Promise<T>;
  requestStepUp: (mode?: StepUpMode) => Promise<boolean>;
}

const StepUpContext = createContext<StepUpContextValue | null>(null);

export function StepUpProvider({ children }: { children: React.ReactNode }) {
  const { t } = useConfig();
  const { push } = useToast();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<StepUpMode>("password");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const resolverRef = useRef<((ok: boolean) => void) | null>(null);

  const settle = useCallback((ok: boolean) => {
    const resolve = resolverRef.current;
    resolverRef.current = null;
    setOpen(false);
    setPassword("");
    setError("");
    resolve?.(ok);
  }, []);

  const requestStepUp = useCallback((nextMode: StepUpMode = "password") => {
    return new Promise<boolean>((resolve) => {
      if (resolverRef.current) {
        const previous = resolverRef.current;
        resolverRef.current = resolve;
        previous(false);
      } else {
        resolverRef.current = resolve;
      }
      setMode(nextMode);
      setPassword("");
      setError("");
      setOpen(true);
    });
  }, []);

  const withStepUp = useCallback(
    async <T,>(fn: () => Promise<T>): Promise<T> => {
      try {
        return await fn();
      } catch (e) {
        if (e instanceof ApiError && (e.code === "step_up_required" || e.code === "step_up_strong_required")) {
          const ok = await requestStepUp(e.code === "step_up_strong_required" ? "strong" : "password");
          if (!ok) throw e;
          return await fn();
        }
        throw e;
      }
    },
    [requestStepUp]
  );

  const submitPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password) return;
    setBusy(true);
    setError("");
    try {
      const res = await api<{ ok: boolean; token?: string; required?: boolean }>("/auth/step-up", {
        method: "POST",
        body: JSON.stringify({ password }),
      });
      if (res.required === false) {
        settle(true);
        return;
      }
      if (res.token) setStepUpToken(res.token);
      push(t("stepup.success", {}, "已通过再认证。"), "success");
      settle(true);
    } catch (err) {
      const message = err instanceof ApiError ? err.detail : "再认证失败，请重试";
      setError(message);
      if (err instanceof ApiError && err.code === "auth_locked") {
        settle(false);
      }
    } finally {
      setBusy(false);
    }
  };

  const submitPasskey = async () => {
    setBusy(true);
    setError("");
    try {
      const res = await stepUpWithPasskey();
      if (res.token) setStepUpToken(res.token);
      push(t("stepup.success", {}, "已通过再认证。"), "success");
      settle(true);
    } catch (err) {
      if (err instanceof ApiError && err.code === "passkey_not_registered") {
        setError(t("stepup.strongNotRegistered", {}, "尚未注册通行密钥。请先前往「设置 → 通行密钥」注册后再执行该操作。"));
      } else if (err instanceof ApiError && err.code === "step_up_strong_unavailable") {
        setError(t("stepup.strongUnavailable", {}, "通行密钥功能未启用，无法完成高风险操作再认证。"));
      } else {
        setError(passkeyErrorText(err));
      }
    } finally {
      setBusy(false);
    }
  };

  const strong = mode === "strong";
  return (
    <StepUpContext.Provider value={{ withStepUp, requestStepUp }}>
      {children}
      <Modal
        open={open}
        onClose={() => !busy && settle(false)}
        title={strong ? t("stepup.strongTitle", {}, "高风险操作再认证") : t("stepup.title", {}, "敏感操作再确认")}
        eyebrow={strong ? "STRONG STEP-UP · PASSKEY" : "STEP-UP VERIFY"}
        size="sm"
        footer={
          strong ? (
            <>
              <Button variant="outline" onClick={() => !busy && settle(false)} disabled={busy}>{t("stepup.cancel", {}, "取消")}</Button>
              <Button variant="primary" icon={<Fingerprint size={15} />} loading={busy} onClick={() => void submitPasskey()}>{t("stepup.strongAction", {}, "使用通行密钥确认")}</Button>
            </>
          ) : (
            <>
              <Button variant="outline" onClick={() => !busy && settle(false)} disabled={busy}>{t("stepup.cancel", {}, "取消")}</Button>
              <Button variant="primary" type="submit" form="stepup-form" loading={busy} disabled={!password}>{t("stepup.submit", {}, "确认并继续")}</Button>
            </>
          )
        }
      >
        <div className={`stepup-body ${strong ? "is-strong" : ""}`}>
          <div className="stepup-icon">{strong ? <Fingerprint size={20} /> : <ShieldCheck size={20} />}</div>
          {strong ? (
            <>
              <p>{t("stepup.strongSubtitle", {}, "该操作属于高风险操作，请使用已注册的通行密钥（Passkey）确认由你本人发起。")}</p>
              {error ? <p className="inline-error" role="alert">{error}</p> : null}
            </>
          ) : (
            <>
              <p>{t("stepup.subtitle", {}, "请输入当前账号密码，确认本次操作由你本人发起。")}</p>
              <form id="stepup-form" onSubmit={(e) => void submitPassword(e)}>
                <Field label={t("stepup.password", {}, "当前密码")} error={error || undefined}>
                  <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} maxLength={128} data-autofocus aria-label={t("stepup.password", {}, "当前密码")} />
                </Field>
              </form>
            </>
          )}
        </div>
      </Modal>
    </StepUpContext.Provider>
  );
}

export function useStepUp(): StepUpContextValue {
  const ctx = useContext(StepUpContext);
  if (!ctx) throw new Error("useStepUp must be used within StepUpProvider");
  return ctx;
}
