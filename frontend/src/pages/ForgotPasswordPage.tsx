import React, { useState } from "react";
import { Link } from "react-router-dom";
import { ArrowLeft, MailCheck, Send } from "lucide-react";
import { useConfig } from "../config/ConfigProvider";
import { AuthAside, AuthMobileBrand } from "../components/AuthAside";
import { Button, Field, Input } from "../components/ui";
import { api, ApiError } from "../lib/api";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function ForgotPasswordPage() {
  const { t, feature } = useConfig();
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [minutes, setMinutes] = useState(30);
  const [error, setError] = useState("");

  const enabled = feature("passwordReset");
  const eyebrow = t("auth.forgot.eyebrow", {}, "找回访问权限");
  const title = t("auth.forgot.title", {}, "忘记密码？");
  const subtitle = t("auth.forgot.subtitle", {}, "输入注册邮箱，我们会发送一封包含一次性重置链接的邮件。");

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const mail = email.trim();
    if (!EMAIL_RE.test(mail)) {
      setError(t("auth.forgot.invalidEmail", {}, "请输入有效的邮箱地址。"));
      return;
    }
    setBusy(true);
    setError("");
    try {
      const res = await api<{ ok: boolean; expiresIn?: number }>("/auth/password-reset/request", {
        method: "POST",
        body: JSON.stringify({ email: mail }),
      });
      if (res?.expiresIn) setMinutes(Math.max(1, Math.round(Number(res.expiresIn) / 60)));
      setSent(true);
    } catch (e2) {
      if (e2 instanceof ApiError) setError(e2.detail);
      else setError("发送失败，请稍后重试。");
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
          {!enabled ? (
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
          ) : sent ? (
            <>
              <div className="auth-form-head">
                <div className="eyebrow">{eyebrow}</div>
                <h2>{t("auth.forgot.sentTitle", {}, "请查收邮件")}</h2>
                <p>{t("auth.forgot.sentBody", { minutes }, "如果该邮箱已注册，我们已发送重置密码邮件，链接 {minutes} 分钟内有效且仅可使用一次。请同时检查垃圾邮件。")}</p>
              </div>
              <div className="auth-state-card" role="status">
                <MailCheck size={30} />
                <strong>{email.trim()}</strong>
                <span>重置链接已发送（若该邮箱已注册）</span>
              </div>
              <Link className="btn btn-primary btn-lg auth-submit" to="/login">
                <ArrowLeft size={15} /> {t("auth.forgot.backLogin", {}, "返回登录")}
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
                <Field label={t("auth.forgot.email", {}, "注册邮箱")} hint="重置链接将发送至该邮箱，仅可使用一次。">
                  <Input
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    autoComplete="email"
                    placeholder={t("auth.forgot.emailPlaceholder", {}, "name@example.com")}
                    maxLength={254}
                    required
                  />
                </Field>
                {error ? <div className="field-error" role="alert">{error}</div> : null}
                <Button
                  type="submit"
                  variant="primary"
                  size="lg"
                  loading={busy}
                  disabled={!email.trim() || busy}
                  className="auth-submit"
                  icon={<Send size={15} />}
                >
                  {busy ? t("auth.forgot.sending", {}, "正在发送…") : t("auth.forgot.submit", {}, "发送重置邮件")}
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
