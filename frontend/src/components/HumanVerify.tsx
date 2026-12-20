import React, { useCallback, useEffect, useState } from "react";
import { Check, RefreshCw, ShieldCheck, Smartphone } from "lucide-react";
import { api, ApiError } from "../lib/api";
import { useConfig } from "../config/ConfigProvider";
import { cx } from "../lib/format";
import { Button, Input } from "./ui";

const PHONE_RE = /^1[3-9]\d{9}$/;

export function HumanVerify({
  onToken,
  refreshSignal = 0,
}: {
  onToken: (token: string | null) => void;
  refreshSignal?: number;
}) {
  const { t, feature, config } = useConfig();
  const smsAvailable = Boolean(config.meta?.runtime?.smsVerification);
  const [mode, setMode] = useState<"arithmetic" | "sms">("arithmetic");
  // Arithmetic challenge state
  const [challenge, setChallenge] = useState<{ id: string; question: string; disabled?: boolean } | null>(null);
  const [answer, setAnswer] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [verified, setVerified] = useState(false);
  // SMS verification state
  const [phone, setPhone] = useState("");
  const [smsCode, setSmsCode] = useState("");
  const [smsSending, setSmsSending] = useState(false);
  const [smsVerifying, setSmsVerifying] = useState(false);
  const [smsError, setSmsError] = useState("");
  const [smsInfo, setSmsInfo] = useState("");
  const [cooldown, setCooldown] = useState(0);
  const [smsVerified, setSmsVerified] = useState(false);
  const enabled = feature("humanVerification");

  const resetSms = useCallback(() => {
    setSmsCode("");
    setSmsError("");
    setSmsInfo("");
    setSmsVerified(false);
    setCooldown(0);
  }, []);

  const fetchChallenge = useCallback(async () => {
    setAnswer("");
    setError("");
    setVerified(false);
    setChallenge(null);
    onToken(null);
    if (!enabled) {
      onToken("__disabled__");
      setVerified(true);
      return;
    }
    setLoading(true);
    try {
      const data = await api<{ id: string; question: string; disabled?: boolean }>("/auth/human-challenge");
      setChallenge(data);
      if (data.disabled) {
        onToken("__disabled__");
        setVerified(true);
      }
    } catch {
      setError("真人验证题目加载失败，请稍后重试");
    } finally {
      setLoading(false);
    }
  }, [enabled, onToken]);

  useEffect(() => {
    resetSms();
    void fetchChallenge();
  }, [fetchChallenge, refreshSignal, resetSms]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setTimeout(() => setCooldown((v) => Math.max(0, v - 1)), 1000);
    return () => window.clearTimeout(timer);
  }, [cooldown]);

  const verify = async () => {
    if (!challenge || !answer.trim()) return;
    setLoading(true);
    setError("");
    try {
      const data = await api<{ token: string }>("/auth/human-verify", {
        method: "POST",
        body: JSON.stringify({ id: challenge.id, answer: answer.trim() }),
      });
      setVerified(true);
      onToken(data.token);
    } catch (e) {
      setError(e instanceof ApiError ? e.detail : "验证失败，请重试");
      onToken(null);
    } finally {
      setLoading(false);
    }
  };

  const switchMode = (next: "arithmetic" | "sms") => {
    if (next === mode) return;
    setMode(next);
    resetSms();
    onToken(null);
    if (next === "arithmetic") {
      void fetchChallenge();
    }
  };

  const sendSms = async () => {
    const p = phone.trim();
    if (!PHONE_RE.test(p)) {
      setSmsError(t("auth.human.sms.phoneInvalid", {}, "请输入正确的 11 位中国大陆手机号。"));
      return;
    }
    setSmsSending(true);
    setSmsError("");
    setSmsInfo("");
    try {
      const res = await api<{ ok: boolean; expiresIn: number; intervalSeconds: number }>("/auth/sms/send", {
        method: "POST",
        body: JSON.stringify({ phone: p }),
      });
      setCooldown(Number(res.intervalSeconds) || 60);
      setSmsInfo(t("auth.human.sms.sent", {}, "验证码已发送，请注意查收。"));
    } catch (e) {
      if (e instanceof ApiError) {
        setSmsError(e.detail);
        if (e.retryAfter) setCooldown(e.retryAfter);
      } else {
        setSmsError("验证码发送失败，请稍后重试");
      }
    } finally {
      setSmsSending(false);
    }
  };

  const verifySms = async () => {
    const p = phone.trim();
    const c = smsCode.trim();
    if (!PHONE_RE.test(p)) {
      setSmsError(t("auth.human.sms.phoneInvalid", {}, "请输入正确的 11 位中国大陆手机号。"));
      return;
    }
    if (!/^\d{4,8}$/.test(c)) {
      setSmsError(t("auth.human.sms.codeInvalid", {}, "请输入短信中的数字验证码。"));
      return;
    }
    setSmsVerifying(true);
    setSmsError("");
    try {
      const data = await api<{ token: string }>("/auth/sms/verify", {
        method: "POST",
        body: JSON.stringify({ phone: p, code: c }),
      });
      setSmsVerified(true);
      onToken(data.token);
    } catch (e) {
      setSmsError(e instanceof ApiError ? e.detail : "验证失败，请重试");
      onToken(null);
    } finally {
      setSmsVerifying(false);
    }
  };

  if (!enabled) return null;

  const smsMode = mode === "sms";
  const currentVerified = smsMode ? smsVerified : verified;
  const maskedPhone = phone.length === 11 ? `${phone.slice(0, 3)}****${phone.slice(-4)}` : phone;

  return (
    <div className={`human-box ${currentVerified ? "is-verified" : ""}`}>
      <div className="human-head">
        <div className="human-title">
          {currentVerified ? (
            <ShieldCheck size={16} />
          ) : smsMode ? (
            <Smartphone size={15} />
          ) : (
            <span className="human-dot" />
          )}
          <span>
            {currentVerified
              ? smsMode
                ? t("auth.human.sms.verified", {}, "已完成短信验证")
                : t("auth.human.verified", {}, "已完成真人验证")
              : t("auth.human.title", {}, "真人验证")}
          </span>
        </div>
        {!smsMode && !verified ? (
          <button type="button" className="link-btn" onClick={() => void fetchChallenge()} disabled={loading}>
            <RefreshCw size={13} /> {t("auth.human.refresh", {}, "换一题")}
          </button>
        ) : null}
        {currentVerified ? <Check size={16} className="ink-teal" /> : null}
      </div>

      {smsAvailable ? (
        <div className="human-methods" role="tablist" aria-label={t("auth.human.title", {}, "真人验证")}>
          <button
            type="button"
            role="tab"
            aria-selected={!smsMode}
            className={cx("human-method", !smsMode && "is-active")}
            onClick={() => switchMode("arithmetic")}
          >
            {t("auth.human.tab.arithmetic", {}, "算术验证")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={smsMode}
            className={cx("human-method", smsMode && "is-active")}
            onClick={() => switchMode("sms")}
          >
            <Smartphone size={12} /> {t("auth.human.tab.sms", {}, "短信验证")}
          </button>
        </div>
      ) : null}

      {!smsMode ? (
        verified ? null : (
          <>
            <p className="human-help">{t("auth.human.help", {}, "请完成下面的小题，确认由本人操作。")}</p>
            <div className="human-row">
              <div className="human-question">{loading && !challenge ? "…" : challenge?.question || "—"}</div>
              <Input
                value={answer}
                onChange={(e) => setAnswer(e.target.value)}
                placeholder={t("auth.human.placeholder", {}, "输入答案")}
                inputMode="numeric"
                aria-label={t("auth.human.title", {}, "真人验证")}
                onKeyDown={(e) => e.key === "Enter" && void verify()}
              />
              <Button type="button" variant="outline" size="sm" onClick={() => void verify()} loading={loading} disabled={!answer.trim() || !challenge}>
                {t("auth.human.verify", {}, "验证")}
              </Button>
            </div>
            {error ? <span className="field-error" role="alert">{error}</span> : null}
          </>
        )
      ) : smsVerified ? (
        <p className="human-help">{maskedPhone} · {t("auth.human.sms.verified", {}, "已完成短信验证")}</p>
      ) : (
        <>
          <p className="human-help">{t("auth.human.help.sms", {}, "验证码将发送至你的手机号，由阿里云号码认证服务下发并核验。")}</p>
          <div className="human-sms-row">
            <Input
              value={phone}
              onChange={(e) => setPhone(e.target.value.replace(/\D/g, "").slice(0, 11))}
              placeholder={t("auth.human.sms.phonePlaceholder", {}, "11 位中国大陆手机号")}
              inputMode="numeric"
              autoComplete="tel"
              maxLength={11}
              aria-label={t("auth.human.sms.phone", {}, "手机号")}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void sendSms()}
              loading={smsSending}
              disabled={smsSending || cooldown > 0 || !phone.trim()}
            >
              {cooldown > 0
                ? t("auth.human.sms.resend", { seconds: cooldown }, "{seconds}s 后重发")
                : t("auth.human.sms.send", {}, "获取验证码")}
            </Button>
          </div>
          <div className="human-sms-row">
            <Input
              value={smsCode}
              onChange={(e) => setSmsCode(e.target.value.replace(/\D/g, "").slice(0, 8))}
              placeholder={t("auth.human.sms.codePlaceholder", {}, "短信验证码")}
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={8}
              aria-label={t("auth.human.sms.code", {}, "验证码")}
              onKeyDown={(e) => e.key === "Enter" && void verifySms()}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void verifySms()}
              loading={smsVerifying}
              disabled={!smsCode.trim() || smsVerifying}
            >
              {t("auth.human.sms.verify", {}, "验证")}
            </Button>
          </div>
          {smsInfo ? <span className="human-info">{smsInfo}</span> : null}
          {smsError ? <span className="field-error" role="alert">{smsError}</span> : null}
        </>
      )}
    </div>
  );
}
