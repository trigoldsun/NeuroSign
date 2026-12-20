import React, { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ArrowLeft, ArrowRight, CheckCircle2, ShieldAlert } from "lucide-react";
import { useConfig } from "../config/ConfigProvider";
import { AuthAside, AuthMobileBrand } from "../components/AuthAside";
import { Button, Field, Input, Spinner } from "../components/ui";
import { api, ApiError } from "../lib/api";

type ResetState = "checking" | "unavailable" | "invalid" | "ready" | "done";

function isStrongPassword(pw: string): boolean {
  return pw.length >= 10 && /[A-Za-z]/.test(pw) && /\d/.test(pw);
}

export function ResetPasswordPage() {
  const [params] = useSearchParams();
  const token = params.get("token") || "";
  const { t, feature } = useConfig();
  const enabled = feature("passwordReset");
  const [state, setState] = useState<ResetState>("checking");
  const [form, setForm] = useState({ pw: "", confirm: "" });
  const [fieldErrors, setFieldErrors] = useState<{ pw?: string; confirm?: string }>({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const eyebrow = t("auth.reset.eyebrow", {}, "设置新密码");
  const title = t("auth.reset.title", {}, "重置登录密码");
  const subtitle = t("auth.reset.subtitle", {}, "设置新密码后，已有登录会话与可信浏览器将全部失效。");

  useEffect(() => {
    if (!enabled) {
      setState("unavailable");
      return;
    }
    if (!token) {
      setState("invalid");
      return;
    }
    let cancelled = false;
    setState("checking");
    api<{ valid: boolean }>("/auth/password-reset/validate", { method: "POST", body: JSON.stringify({ token }) })
      .then((res) => {
        if (!cancelled) setState(res.valid ? "ready" : "invalid");
      })
      .catch(() => {
        if (!cancelled) setState("invalid");
      });
    return () => {
      cancelled = true;
    };
  }, [token, enabled]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const errs: { pw?: string; confirm?: string } = {};
    if (!isStrongPassword(form.pw)) errs.pw = t("auth.reset.weak", {}, "密码至少 10 位，且同时包含字母与数字。");
    if (form.confirm !== form.pw) errs.confirm = t("auth.reset.mismatch", {}, "两次输入的密码不一致。");
    setFieldErrors(errs);
    setError("");
    if (Object.keys(errs).length) return;
    setBusy(true);
    try {
      await api("/auth/password-reset/confirm", {
        method: "POST",
        body: JSON.stringify({ token, new_password: form.pw }),
      });
      setState("done");
    } catch (e2) {
      if (e2 instanceof ApiError) {
        if (e2.code === "password_reset_invalid") {
          setState("invalid");
          return;
        }
        setError(e2.detail);
        const pwErr = e2.errors.find((x) => x.path === "new_password")?.message;
        if (pwErr) setFieldErrors((prev) => ({ ...prev, pw: pwErr }));
      } else {
        setError("重置失败，请稍后重试。");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-shell">
      <AuthAside eyebrow={eyebrow} headline={title} subtitle={subtitle} />
      <main className="auth-form-panel">
        <AuthMobileBrand />
        <div className="auth-form-wrap">
          {state === "checking" ? (
            <Spinner label={t("auth.reset.checking", {}, "正在校验重置链接…")} />
          ) : state === "unavailable" ? (
            <>
              <div className="auth-form-head">
                <div className="eyebrow">{eyebrow}</div>
                <h2>{t("auth.reset.unavailableTitle", {}, "找回密码暂不可用")}</h2>
                <p>{t("auth.reset.unavailableBody", {}, "管理员尚未启用找回密码功能，请联系工作区管理员。")}</p>
              </div>
              <Link className="btn btn-primary btn-lg auth-submit" to="/login">
                <ArrowLeft size={15} /> {t("auth.forgot.backLogin", {}, "返回登录")}
              </Link>
            </>
          ) : state === "invalid" ? (
            <>
              <div className="auth-form-head">
                <div className="eyebrow">{eyebrow}</div>
                <h2>{t("auth.reset.invalidTitle", {}, "重置链接无效")}</h2>
                <p>{t("auth.reset.invalidBody", {}, "链接可能已过期或已被使用，请重新申请重置密码。")}</p>
              </div>
              <div className="auth-state-card is-muted" role="status">
                <ShieldAlert size={30} />
                <span>{t("auth.reset.invalidBody", {}, "链接可能已过期或已被使用，请重新申请重置密码。")}</span>
              </div>
              <div className="auth-state-actions">
                <Link className="btn btn-primary btn-lg" to="/forgot-password">
                  {t("auth.reset.requestNew", {}, "重新申请重置")} <ArrowRight size={15} />
                </Link>
                <Link className="btn btn-outline btn-lg" to="/login">
                  <ArrowLeft size={15} /> {t("auth.forgot.backLogin", {}, "返回登录")}
                </Link>
              </div>
            </>
          ) : state === "done" ? (
            <>
              <div className="auth-form-head">
                <div className="eyebrow">{eyebrow}</div>
                <h2>{t("auth.reset.successTitle", {}, "密码已重置")}</h2>
                <p>{t("auth.reset.successBody", {}, "请使用新密码重新登录；原有登录会话与可信浏览器已全部失效。")}</p>
              </div>
              <div className="auth-state-card" role="status">
                <CheckCircle2 size={32} />
                <strong>{t("auth.reset.successTitle", {}, "密码已重置")}</strong>
                <span>{t("auth.reset.successBody", {}, "请使用新密码重新登录；原有登录会话与可信浏览器已全部失效。")}</span>
              </div>
              <Link className="btn btn-primary btn-lg auth-submit" to="/login?reset=1">
                {t("auth.reset.goLogin", {}, "前往登录")} <ArrowRight size={15} />
              </Link>
            </>
          ) : (
            <>
              <div className="auth-form-head">
                <div className="eyebrow">{eyebrow}</div>
                <h2>{title}</h2>
                <p>{subtitle}</p>
              </div>
              <form onSubmit={(e) => void submit(e)} className="auth-form" noValidate>
                <Field
                  label={t("auth.reset.newPassword", {}, "新密码")}
                  hint={t("auth.reset.hint", {}, "至少 10 位，同时包含字母与数字。")}
                  error={fieldErrors.pw}
                >
                  <Input
                    type="password"
                    value={form.pw}
                    onChange={(e) => { setForm({ ...form, pw: e.target.value }); setFieldErrors((p) => ({ ...p, pw: undefined })); }}
                    autoComplete="new-password"
                    placeholder="至少 10 位字母与数字组合"
                    maxLength={128}
                    required
                  />
                </Field>
                <Field label={t("auth.reset.confirmPassword", {}, "确认新密码")} error={fieldErrors.confirm}>
                  <Input
                    type="password"
                    value={form.confirm}
                    onChange={(e) => { setForm({ ...form, confirm: e.target.value }); setFieldErrors((p) => ({ ...p, confirm: undefined })); }}
                    autoComplete="new-password"
                    placeholder="再次输入新密码"
                    maxLength={128}
                    required
                  />
                </Field>
                {error ? <div className="field-error" role="alert">{error}</div> : null}
                <Button
                  type="submit"
                  variant="primary"
                  size="lg"
                  loading={busy}
                  disabled={!form.pw || !form.confirm || busy}
                  className="auth-submit"
                >
                  {t("auth.reset.submit", {}, "保存新密码")}
                </Button>
              </form>
              <div className="auth-switch">
                <Link to="/login"><ArrowLeft size={14} /> {t("auth.forgot.backLogin", {}, "返回登录")}</Link>
              </div>
            </>
          )}
          <p className="auth-legal">{t("auth.legalNote", {}, "继续即表示你同意遵守适用法律与工作区规则；本系统提供签署流程与证据留存，不替代法律意见。")}</p>
        </div>
      </main>
    </div>
  );
}
