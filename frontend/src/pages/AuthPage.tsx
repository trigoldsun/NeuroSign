import React, { useCallback, useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { ArrowRight, CheckCircle2, Fingerprint, KeyRound, LockKeyhole } from "lucide-react";
import { useAuth } from "../auth/AuthProvider";
import { useConfig } from "../config/ConfigProvider";
import { HumanVerify } from "../components/HumanVerify";
import { Button, ErrorNotice, Field, Input, SealLogo, Toggle } from "../components/ui";
import { api, ApiError } from "../lib/api";
import { computeFingerprint } from "../lib/fingerprint";
import { isPasskeySupported, loginWithPasskey, passkeyErrorText } from "../lib/webauthn";
import type { Me } from "../lib/types";

export function AuthPage({ mode }: { mode: "login" | "register" }) {
  const { t, feature, config, loading: cfgLoading } = useConfig();
  const { setMe, me } = useAuth();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const rawNext = searchParams.get("next") || "";
  const nextPath = rawNext.startsWith("/") && !rawNext.startsWith("//") ? rawNext : "/app";
  const resetDone = searchParams.get("reset") === "1";
  const withNext = (path: string) => (rawNext ? `${path}?next=${encodeURIComponent(nextPath)}` : path);
  const [fingerprint, setFingerprint] = useState("");
  const [trusted, setTrusted] = useState<{ trusted: boolean; name?: string; email?: string } | null>(null);
  const [trustLoginLoading, setTrustLoginLoading] = useState(false);
  const [trustError, setTrustError] = useState("");
  const [form, setForm] = useState({ name: "", email: "", password: "", workspace_name: "", remember: false });
  const [humanToken, setHumanToken] = useState<string | null>(null);
  const [humanSignal, setHumanSignal] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [passkeyError, setPasskeyError] = useState("");
  const passkeySupported = isPasskeySupported();

  useEffect(() => {
    if (me) navigate(nextPath, { replace: true });
  }, [me, navigate]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!feature("trustedBrowser")) {
        setTrusted(null);
        return;
      }
      const fp = await computeFingerprint();
      if (cancelled) return;
      setFingerprint(fp);
      try {
        const res = await fetch("/api/v1/auth/device-context", { credentials: "include", headers: { "X-Device-Fingerprint": fp } });
        if (res.ok) {
          const data = await res.json();
          if (!cancelled) setTrusted(data);
        }
      } catch {
        /* ignore */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [feature]);

  const humanReady = !feature("humanVerification") || Boolean(humanToken);
  const canSubmit = humanReady && form.email.trim() && form.password && (mode === "login" || (form.name.trim() && form.workspace_name.trim())) && !submitting;

  const trustedLogin = async () => {
    if (!fingerprint) return;
    setTrustError("");
    setTrustLoginLoading(true);
    try {
      const res = await fetch("/api/v1/auth/device-login", { method: "POST", credentials: "include", headers: { "X-Device-Fingerprint": fingerprint, Accept: "application/json" } });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new ApiError(res.status, data?.code || "trusted_device_failed", data?.detail || t("auth.trusted.fail", {}, "可信验证已失效，请使用密码登录。"));
      setMe(data as Me);
      navigate(nextPath, { replace: true });
    } catch (e) {
      setTrustError(e instanceof ApiError ? e.detail : t("auth.trusted.fail", {}, "可信验证已失效，请使用密码登录。"));
      setTrusted({ trusted: false });
    } finally {
      setTrustLoginLoading(false);
    }
  };

  const submitPasskey = async () => {
    setPasskeyError("");
    setPasskeyBusy(true);
    try {
      const meData = await loginWithPasskey(form.email.trim() || undefined);
      setMe(meData);
      if (form.remember && feature("trustedBrowser") && fingerprint) {
        try {
          await api("/auth/trusted-device/enroll", { method: "POST", headers: { "X-Device-Fingerprint": fingerprint } });
        } catch {
          /* non-blocking */
        }
      }
      navigate(nextPath, { replace: true });
    } catch (err) {
      setPasskeyError(passkeyErrorText(err));
    } finally {
      setPasskeyBusy(false);
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    setError(null);
    try {
      const payload =
        mode === "login"
          ? { email: form.email.trim(), password: form.password, human_token: humanToken === "__disabled__" ? null : humanToken, remember_device: form.remember }
          : { name: form.name.trim(), email: form.email.trim(), password: form.password, workspace_name: form.workspace_name.trim(), human_token: humanToken === "__disabled__" ? null : humanToken, remember_device: form.remember };
      const meData = await api<Me>(mode === "login" ? "/auth/login" : "/auth/register", { method: "POST", body: JSON.stringify(payload) });
      setMe(meData);
      if (form.remember && feature("trustedBrowser") && fingerprint) {
        try {
          await api("/auth/trusted-device/enroll", { method: "POST", headers: { "X-Device-Fingerprint": fingerprint } });
        } catch {
          /* non-blocking */
        }
      }
      navigate(nextPath, { replace: true });
    } catch (err) {
      setError(err);
      if (feature("humanVerification") && err instanceof ApiError && ["human_verification_invalid", "human_verification_required", "human_failed"].includes(err.code)) {
        setHumanSignal((n) => n + 1);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const isLogin = mode === "login";
  const eyebrow = t(isLogin ? "auth.login.eyebrow" : "auth.register.eyebrow", {}, isLogin ? "电子签署工作台" : "创建你的工作区");
  const headline = t(isLogin ? "auth.login.title" : "auth.register.title", {}, isLogin ? "落印为凭，从容签署。" : "从第一份契约开始。");
  const subtitle = t(isLogin ? "auth.login.subtitle" : "auth.register.subtitle", {}, isLogin ? "把多方签署装进一个清晰、可追溯的流程。" : "注册即创建独立工作区，你将成为所有者。");

  return (
    <div className="auth-shell">
      <aside className="auth-brand-panel">
        <div className="auth-watermark" aria-hidden="true">契</div>
        <div className="auth-brand-top">
          <SealLogo size={44} light />
          <div>
            <div className="auth-brand-name">{config.params.brandWordmark || config.params.brandName}</div>
            <div className="auth-brand-latin">{config.params.brandLatin}</div>
          </div>
        </div>
        <div className="auth-brand-copy">
          <div className="eyebrow light">{eyebrow}</div>
          <h1 className="auth-headline">{headline}</h1>
          <p className="auth-subline">{subtitle}</p>
        </div>
        <ul className="auth-features">
          <li><span>01</span>{t("auth.feature.one", {}, "顺序 · 并行 · 混合路由")}</li>
          <li><span>02</span>{t("auth.feature.two", {}, "字段级校验与必填控制")}</li>
          <li><span>03</span>{t("auth.feature.three", {}, "完成证书与可校验证据链")}</li>
        </ul>
        <div className="auth-brand-foot">
          <span>{config.params.brandTagline}</span>
          <span className="auth-copyright">© {new Date().getFullYear()} {config.params.brandLatin}</span>
        </div>
      </aside>

      <main className="auth-form-panel">
        <div className="auth-mobile-brand">
          <SealLogo size={34} />
          <span>{config.params.brandWordmark || config.params.brandName}</span>
        </div>
        <div className="auth-form-wrap">
          <div className="auth-form-head">
            <div className="eyebrow">{eyebrow}</div>
            <h2>{isLogin ? t("auth.login.submit", {}, "登录工作台") : t("auth.register.submit", {}, "创建并进入")}</h2>
            <p>{subtitle}</p>
          </div>

          {isLogin && resetDone ? (
            <div className="notice notice-success auth-notice" role="status">
              <CheckCircle2 size={18} />
              <div>
                <strong>{t("auth.login.resetSuccess", {}, "密码已重置，请使用新密码登录。")}</strong>
              </div>
            </div>
          ) : null}

          {isLogin && trusted?.trusted && feature("trustedBrowser") ? (
            <div className="trusted-card">
              <div className="trusted-icon"><KeyRound size={20} /></div>
              <div className="trusted-text">
                <strong>{t("auth.trusted.title", { name: trusted.name || "" }, "以 {name} 的身份继续")}</strong>
                <span>{t("auth.trusted.help", {}, "此浏览器已通过可信验证，可免密进入。")}</span>
                {trustError ? <span className="field-error">{trustError}</span> : null}
              </div>
              <Button type="button" variant="primary" size="sm" onClick={() => void trustedLogin()} loading={trustLoginLoading}>
                {t("auth.trusted.button", {}, "可信浏览器一键进入")}
              </Button>
            </div>
          ) : null}

          {isLogin && trusted?.trusted ? <div className="or-divider"><span>或使用邮箱与密码</span></div> : null}

          <form onSubmit={(e) => void submit(e)} className="auth-form" noValidate>
            {!isLogin ? (
              <div className="form-grid two">
                <Field label={t("builder.recipients.name", {}, "姓名")}>
                  <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} autoComplete="name" placeholder="你的姓名" maxLength={50} />
                </Field>
                <Field label={t("settings.workspaceName", {}, "工作区名称")}>
                  <Input value={form.workspace_name} onChange={(e) => setForm({ ...form, workspace_name: e.target.value })} autoComplete="organization" placeholder="例如：清和法务工作室" maxLength={60} />
                </Field>
              </div>
            ) : null}
            <Field label={t("builder.recipients.email", {}, "邮箱")}>
              <Input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} autoComplete="email" placeholder="name@example.com" maxLength={254} required />
            </Field>
            <Field
              label={isLogin ? "密码" : "设置密码"}
              hint={isLogin ? undefined : "至少 10 位，同时包含字母与数字。"}
            >
              <Input
                type="password"
                value={form.password}
                onChange={(e) => setForm({ ...form, password: e.target.value })}
                autoComplete={isLogin ? "current-password" : "new-password"}
                placeholder={isLogin ? "输入密码" : "至少 10 位字母与数字组合"}
                maxLength={128}
                required
              />
            </Field>

            {isLogin && feature("passwordReset") ? (
              <div className="auth-forgot-row">
                <Link to="/forgot-password" className="auth-forgot-link">{t("auth.login.forgot", {}, "忘记密码？")}</Link>
              </div>
            ) : null}

            {feature("humanVerification") ? <HumanVerify onToken={setHumanToken} refreshSignal={humanSignal} /> : null}

            {feature("trustedBrowser") ? (
              <div className="remember-row">
                <Toggle checked={form.remember} onChange={(v) => setForm({ ...form, remember: v })} label={t("auth.remember", {}, "记住此浏览器，下次免密")} />
                <div>
                  <strong>{t("auth.remember", {}, "记住此浏览器，下次免密")}</strong>
                  <span>{t("auth.remember.help", {}, "仅绑定当前浏览器；签署环节仍按信封要求验证。")}</span>
                </div>
              </div>
            ) : null}

            {error ? <ErrorNotice error={error} /> : null}

            <Button type="submit" variant="primary" size="lg" loading={submitting} disabled={!canSubmit} className="auth-submit" icon={<LockKeyhole size={16} />}>
              {isLogin ? t("auth.login.submit", {}, "登录工作台") : t("auth.register.submit", {}, "创建并进入")}
            </Button>

            {isLogin && feature("webauthn") && passkeySupported ? (
              <>
                <div className="or-divider"><span>{t("auth.passkey.or", {}, "或使用通行密钥")}</span></div>
                {passkeyError ? <div className="inline-error" role="alert">{passkeyError}</div> : null}
                <Button type="button" variant="outline" size="lg" className="auth-submit" loading={passkeyBusy} icon={<Fingerprint size={16} />} onClick={() => void submitPasskey()}>
                  {t("auth.passkey.button", {}, "使用通行密钥登录")}
                </Button>
              </>
            ) : null}
          </form>

          <div className="auth-switch">
            {isLogin ? (
              <>
                <span>{t("auth.login.noAccount", {}, "还没有账号？")}</span>
                <Link to={withNext("/register")}>{t("auth.login.create", {}, "创建工作区")}<ArrowRight size={14} /></Link>
              </>
            ) : (
              <>
                <span>{t("auth.register.haveAccount", {}, "已有账号？")}</span>
                <Link to={withNext("/login")}>{t("auth.register.login", {}, "直接登录")}<ArrowRight size={14} /></Link>
              </>
            )}
          </div>
          <p className="auth-legal">{t("auth.legalNote", {}, "继续即表示你同意遵守适用法律与工作区规则；本系统提供签署流程与证据留存，不替代法律意见。")}</p>
        </div>
      </main>
    </div>
  );
}
