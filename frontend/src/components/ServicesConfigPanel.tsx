import React, { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Lock, Mail, MessageSquare, Save, Send } from "lucide-react";
import { useConfig } from "../config/ConfigProvider";
import { Button, ErrorNotice, Input, Select, Spinner, Toggle, useToast } from "./ui";
import { api, ApiError } from "../lib/api";
import { useStepUp } from "./StepUp";
import { cx } from "../lib/format";

type SmtpForm = {
  enabled: boolean;
  host: string;
  port: number | "";
  security: "ssl" | "starttls" | "none";
  username: string;
  password: string;
  passwordSet: boolean;
  clearPassword: boolean;
  fromAddress: string;
  fromName: string;
  timeoutSeconds: number | "";
  source?: string;
  effectiveSource?: string;
};

type SmsForm = {
  enabled: boolean;
  accessKeyId: string;
  accessKeySecret: string;
  accessKeySecretSet: boolean;
  clearAccessKeySecret: boolean;
  signName: string;
  templateCode: string;
  templateParam: string;
  schemeName: string;
  codeLength: number | "";
  validTimeSeconds: number | "";
  intervalSeconds: number | "";
  countryCode: string;
  timeoutSeconds: number | "";
  source?: string;
  usable?: boolean;
};

type ApiErrors = { path?: string; message: string }[];

const EMPTY_SMTP: SmtpForm = {
  enabled: false,
  host: "",
  port: 465,
  security: "ssl",
  username: "",
  password: "",
  passwordSet: false,
  clearPassword: false,
  fromAddress: "",
  fromName: "",
  timeoutSeconds: 15,
};

const EMPTY_SMS: SmsForm = {
  enabled: false,
  accessKeyId: "",
  accessKeySecret: "",
  accessKeySecretSet: false,
  clearAccessKeySecret: false,
  signName: "",
  templateCode: "",
  templateParam: '{"code":"##code##","min":"5"}',
  schemeName: "",
  codeLength: 6,
  validTimeSeconds: 300,
  intervalSeconds: 60,
  countryCode: "86",
  timeoutSeconds: 10,
};

const PHONE_RE = /^1[3-9]\d{9}$/;

function pickSmtp(s: any): SmtpForm {
  return {
    enabled: Boolean(s?.enabled),
    host: String(s?.host ?? ""),
    port: s?.port ?? 465,
    security: s?.security === "starttls" || s?.security === "none" ? s.security : "ssl",
    username: String(s?.username ?? ""),
    password: "",
    passwordSet: Boolean(s?.passwordSet),
    clearPassword: false,
    fromAddress: String(s?.fromAddress ?? ""),
    fromName: String(s?.fromName ?? ""),
    timeoutSeconds: s?.timeoutSeconds ?? 15,
    source: s?.source,
    effectiveSource: s?.effectiveSource,
  };
}

function pickSms(s: any): SmsForm {
  return {
    enabled: Boolean(s?.enabled),
    accessKeyId: String(s?.accessKeyId ?? ""),
    accessKeySecret: "",
    accessKeySecretSet: Boolean(s?.accessKeySecretSet),
    clearAccessKeySecret: false,
    signName: String(s?.signName ?? ""),
    templateCode: String(s?.templateCode ?? ""),
    templateParam: String(s?.templateParam ?? '{"code":"##code##","min":"5"}'),
    schemeName: String(s?.schemeName ?? ""),
    codeLength: s?.codeLength ?? 6,
    validTimeSeconds: s?.validTimeSeconds ?? 300,
    intervalSeconds: s?.intervalSeconds ?? 60,
    countryCode: String(s?.countryCode ?? "86"),
    timeoutSeconds: s?.timeoutSeconds ?? 10,
    source: s?.source,
    usable: Boolean(s?.usable),
  };
}

function Param({
  label,
  hint,
  error,
  children,
}: {
  label: React.ReactNode;
  hint?: React.ReactNode;
  error?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="param-item">
      <div className="param-label">
        <strong>{label}</strong>
      </div>
      {children}
      {error ? (
        <span className="field-error" role="alert">
          {error}
        </span>
      ) : hint ? (
        <span className="field-hint">{hint}</span>
      ) : null}
    </label>
  );
}

export function ServicesConfigPanel() {
  const { withStepUp } = useStepUp();
  const { t, feature, refresh: refreshPublic } = useConfig();
  const { push } = useToast();
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ["config-services"],
    queryFn: () => api("/config/admin/services"),
    refetchOnWindowFocus: false,
  });

  const [smtp, setSmtp] = useState<SmtpForm>(EMPTY_SMTP);
  const [sms, setSms] = useState<SmsForm>(EMPTY_SMS);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errors, setErrors] = useState<ApiErrors>([]);
  const [smtpTestTo, setSmtpTestTo] = useState("");
  const [smtpTesting, setSmtpTesting] = useState(false);
  const [smtpTestMsg, setSmtpTestMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [smsTestPhone, setSmsTestPhone] = useState("");
  const [smsTesting, setSmsTesting] = useState(false);
  const [smsTestMsg, setSmsTestMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const applyData = (payload: any) => {
    setSmtp(pickSmtp(payload?.smtp));
    setSms(pickSms(payload?.sms));
    setDirty(false);
  };

  useEffect(() => {
    if (data) applyData(data);
  }, [data]);

  const errorFor = (path: string) => errors.find((e) => e.path === path)?.message;

  const updateSmtp = (patch: Partial<SmtpForm>) => {
    setSmtp((prev) => ({ ...prev, ...patch }));
    setDirty(true);
  };
  const updateSms = (patch: Partial<SmsForm>) => {
    setSms((prev) => ({ ...prev, ...patch }));
    setDirty(true);
  };

  if (isLoading && !data) return <Spinner label={t("config.services.loading", {}, "正在加载消息服务配置…")} />;
  if (error && !data) return <ErrorNotice error={error} onRetry={() => void refetch()} />;

  const save = async () => {
    setSaving(true);
    setErrors([]);
    try {
      const payload = {
        smtp: {
          enabled: smtp.enabled,
          host: smtp.host,
          port: Number(smtp.port) || 0,
          security: smtp.security,
          username: smtp.username,
          password: smtp.password,
          clearPassword: smtp.clearPassword,
          fromAddress: smtp.fromAddress,
          fromName: smtp.fromName,
          timeoutSeconds: Number(smtp.timeoutSeconds) || 15,
        },
        sms: {
          enabled: sms.enabled,
          accessKeyId: sms.accessKeyId,
          accessKeySecret: sms.accessKeySecret,
          clearAccessKeySecret: sms.clearAccessKeySecret,
          signName: sms.signName,
          templateCode: sms.templateCode,
          templateParam: sms.templateParam,
          schemeName: sms.schemeName,
          codeLength: Number(sms.codeLength) || 6,
          validTimeSeconds: Number(sms.validTimeSeconds) || 300,
          intervalSeconds: Number(sms.intervalSeconds) || 60,
          countryCode: sms.countryCode,
          timeoutSeconds: Number(sms.timeoutSeconds) || 10,
        },
      };
      const res = await withStepUp(() => api("/config/admin/services", { method: "PUT", body: JSON.stringify(payload) }));
      applyData(res);
      setSmtpTestMsg(null);
      setSmsTestMsg(null);
      push(t("config.services.saved", {}, "消息服务配置已保存，即时生效。"), "success");
      await refreshPublic();
    } catch (e) {
      if (e instanceof ApiError && e.code === "step_up_required") return;
      if (e instanceof ApiError) {
        setErrors(e.errors.length ? e.errors : [{ message: e.detail }]);
        push(e.detail || "保存失败", "error");
      } else {
        setErrors([{ message: "保存失败，请稍后重试" }]);
        push("保存失败，请稍后重试", "error");
      }
    } finally {
      setSaving(false);
    }
  };

  const runSmtpTest = async () => {
    const to = smtpTestTo.trim();
    if (!to) {
      setSmtpTestMsg({ kind: "error", text: "请输入测试收件邮箱。" });
      return;
    }
    setSmtpTesting(true);
    setSmtpTestMsg(null);
    try {
      const res = await withStepUp(() => api("/config/admin/services/smtp/test", { method: "POST", body: JSON.stringify({ to }) }));
      const text = `${t("config.services.smtpTestSent", {}, "测试邮件已提交 SMTP 服务器，请检查收件箱。")}（${res.host}:${res.port} / ${String(res.security).toUpperCase()}）`;
      setSmtpTestMsg({ kind: "ok", text });
      push(text, "success");
    } catch (e) {
      if (e instanceof ApiError && e.code === "step_up_required") return;
      const text = e instanceof ApiError ? e.detail : "测试邮件发送失败";
      setSmtpTestMsg({ kind: "error", text });
      push(text, "error");
    } finally {
      setSmtpTesting(false);
    }
  };

  const runSmsTest = async () => {
    const phone = smsTestPhone.replace(/\D/g, "");
    if (!PHONE_RE.test(phone)) {
      setSmsTestMsg({ kind: "error", text: "请输入正确的 11 位中国大陆手机号。" });
      return;
    }
    setSmsTesting(true);
    setSmsTestMsg(null);
    try {
      const res = await withStepUp(() => api("/config/admin/services/sms/test", { method: "POST", body: JSON.stringify({ phone }) }));
      const text = `${t("config.services.smsTestSent", {}, "测试短信已提交阿里云号码认证服务，请查收。")}（${res.phone}）`;
      setSmsTestMsg({ kind: "ok", text });
      push(text, "success");
    } catch (e) {
      if (e instanceof ApiError && e.code === "step_up_required") return;
      const text = e instanceof ApiError ? e.detail : "测试短信发送失败";
      setSmsTestMsg({ kind: "error", text });
      push(text, "error");
    } finally {
      setSmsTesting(false);
    }
  };

  const smtpSourceText =
    smtp.effectiveSource === "database"
      ? t("config.services.sourceDatabase", {}, "数据库配置生效")
      : t("config.services.sourceEnvironment", {}, "环境变量生效");
  const smsRuntimeOn = Boolean(sms.usable && feature("smsVerification") && feature("humanVerification"));
  const smsBadgeText =
    sms.source === "unconfigured"
      ? t("config.services.sourceUnconfigured", {}, "未配置")
      : sms.enabled
        ? smsRuntimeOn
          ? t("config.services.sourceDatabase", {}, "数据库配置生效")
          : t("config.services.smsRuntimeOffShort", {}, "已保存但未生效")
        : t("config.services.sourceDisabled", {}, "已停用");

  const testDisabledHint = dirty
    ? t("config.services.testNeedSave", {}, "请先保存配置，再发送测试。")
    : "";

  return (
    <section className="panel config-main services-panel">
      <div className="config-section">
        <div className="config-section-head">
          <div className="eyebrow">MESSAGING &amp; VERIFICATION</div>
          <h2>{t("config.services.title", {}, "消息服务")}</h2>
          <p>
            {t(
              "config.services.help",
              {},
              "管理邮件发送（SMTP）与阿里云号码认证服务（短信认证）。凭据加密存储、仅脱敏展示；保存后即时生效，无需重启容器。"
            )}
          </p>
        </div>

        {errors.length ? (
          <div className="notice notice-error" role="alert">
            <AlertTriangle size={18} />
            <div>
              <strong>校验未通过，请修正后再保存。</strong>
              <ul>
                {errors.map((er, i) => (
                  <li key={i}>
                    {er.path ? <code>{er.path}</code> : null} {er.message}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        ) : null}

        <div className="services-head-actions">
          <span className={cx("small", dirty ? "service-unsaved" : "muted")}>
            {dirty ? t("config.services.unsaved", {}, "消息服务配置有未保存的更改") : t("config.services.inSync", {}, "消息服务配置与数据库一致")}
          </span>
          <Button variant="primary" icon={<Save size={15} />} loading={saving} disabled={!dirty} onClick={() => void save()}>
            {t("config.services.save", {}, "保存消息服务配置")}
          </Button>
        </div>

        {/* ---------------- SMTP ---------------- */}
        <article className="service-card" data-service="smtp">
          <div className="service-card-head">
            <div className="service-card-title">
              <span className="settings-icon">
                <Mail size={18} />
              </span>
              <div>
                <h3>{t("config.services.smtpTitle", {}, "邮件发送（SMTP）")}</h3>
                <p>
                  {t(
                    "config.services.smtpHelp",
                    {},
                    "用于邀请、提醒、验证码与完成通知等系统邮件。阿里云企业邮箱推荐 465/SSL 或 587/STARTTLS。"
                  )}
                </p>
              </div>
            </div>
            <span className={cx("source-badge", smtp.effectiveSource === "database" && "is-on")}>{smtpSourceText}</span>
          </div>

          <div className="service-toggle-row">
            <div>
              <strong>{t("config.services.smtpEnabled", {}, "启用自定义 SMTP 配置")}</strong>
              <span>
                {t(
                  "config.services.smtpEnabledHint",
                  {},
                  "关闭时回退到部署环境变量 SMTP_*（开发环境默认投递到 Mailpit）。"
                )}
              </span>
            </div>
            <Toggle checked={smtp.enabled} onChange={(v) => updateSmtp({ enabled: v })} label={t("config.services.smtpEnabled", {}, "启用自定义 SMTP 配置")} />
          </div>

          <div className="param-grid service-grid">
            <Param label={t("config.services.smtpHost", {}, "SMTP 服务器")} error={errorFor("smtp.host")} hint="例如 smtp.qiye.aliyun.com">
              <Input value={smtp.host} maxLength={120} placeholder="smtp.example.com" onChange={(e) => updateSmtp({ host: e.target.value })} />
            </Param>
            <Param label={t("config.services.smtpPort", {}, "端口")} error={errorFor("smtp.port")} hint="SSL 常用 465，STARTTLS 常用 587">
              <Input
                type="number"
                min={1}
                max={65535}
                value={smtp.port}
                onChange={(e) => updateSmtp({ port: e.target.value === "" ? "" : Number(e.target.value) })}
              />
            </Param>
            <Param label={t("config.services.smtpSecurity", {}, "加密方式")} error={errorFor("smtp.security")} hint="生产环境不允许选择无加密">
              <Select
                value={smtp.security}
                onChange={(e) => updateSmtp({ security: e.target.value as SmtpForm["security"] })}
                aria-label={t("config.services.smtpSecurity", {}, "加密方式")}
              >
                <option value="ssl">SSL/TLS（隐式加密，465）</option>
                <option value="starttls">STARTTLS（显式升级，587）</option>
                <option value="none">无加密（仅开发/内网）</option>
              </Select>
            </Param>
            <Param label={t("config.services.smtpUsername", {}, "用户名（发信账号）")} error={errorFor("smtp.username")} hint="通常与发件人邮箱一致">
              <Input value={smtp.username} maxLength={200} autoComplete="off" onChange={(e) => updateSmtp({ username: e.target.value })} />
            </Param>
            <Param
              label={t("config.services.smtpPassword", {}, "密码 / 授权码")}
              error={errorFor("smtp.password")}
              hint={smtp.passwordSet ? t("config.services.secretSet", {}, "已设置，留空保持不变") : t("config.services.secretEmpty", {}, "未设置")}
            >
              <Input
                type="password"
                autoComplete="new-password"
                value={smtp.password}
                maxLength={256}
                placeholder={smtp.passwordSet ? t("config.services.secretSet", {}, "已设置，留空保持不变") : t("config.services.secretEmpty", {}, "未设置")}
                onChange={(e) => updateSmtp({ password: e.target.value, clearPassword: e.target.value ? false : smtp.clearPassword })}
              />
            </Param>
            <Param label={t("config.services.smtpFromAddress", {}, "发件人邮箱")} error={errorFor("smtp.fromAddress")}>
              <Input type="email" value={smtp.fromAddress} maxLength={254} placeholder="no-reply@example.com" onChange={(e) => updateSmtp({ fromAddress: e.target.value })} />
            </Param>
            <Param label={t("config.services.smtpFromName", {}, "发件人显示名（可选）")} error={errorFor("smtp.fromName")}>
              <Input value={smtp.fromName} maxLength={60} onChange={(e) => updateSmtp({ fromName: e.target.value })} />
            </Param>
            <Param label={t("config.services.smtpTimeout", {}, "连接超时（秒）")} error={errorFor("smtp.timeoutSeconds")} hint="5–60 秒">
              <Input
                type="number"
                min={5}
                max={60}
                value={smtp.timeoutSeconds}
                onChange={(e) => updateSmtp({ timeoutSeconds: e.target.value === "" ? "" : Number(e.target.value) })}
              />
            </Param>
          </div>

          {smtp.passwordSet ? (
            <label className="check-line service-secret-clear">
              <input
                type="checkbox"
                checked={smtp.clearPassword}
                disabled={Boolean(smtp.password)}
                onChange={(e) => updateSmtp({ clearPassword: e.target.checked })}
              />
              <span>{t("config.services.clearSecret", {}, "清除已保存的密钥")}</span>
            </label>
          ) : null}

          <div className="service-test">
            <h4>
              <Send size={13} /> {t("config.services.smtpTestTitle", {}, "发送测试邮件")}
            </h4>
            <div className="service-test-row">
              <Input
                type="email"
                value={smtpTestTo}
                maxLength={254}
                placeholder={t("config.services.smtpTestTo", {}, "测试收件邮箱")}
                aria-label={t("config.services.smtpTestTo", {}, "测试收件邮箱")}
                onChange={(e) => setSmtpTestTo(e.target.value)}
              />
              <Button
                variant="outline"
                icon={<Send size={14} />}
                loading={smtpTesting}
                disabled={dirty || smtpTesting}
                onClick={() => void runSmtpTest()}
              >
                {t("config.services.smtpTestSend", {}, "发送测试邮件")}
              </Button>
            </div>
            {dirty ? <span className="field-hint">{testDisabledHint}</span> : null}
            {smtpTestMsg ? (
              <span className={cx("service-test-result", smtpTestMsg.kind === "ok" ? "is-ok" : "is-error")} role="status">
                {smtpTestMsg.kind === "ok" ? <CheckCircle2 size={13} /> : <AlertTriangle size={13} />} {smtpTestMsg.text}
              </span>
            ) : null}
          </div>
        </article>

        {/* ---------------- SMS (Aliyun PNVS) ---------------- */}
        <article className="service-card" data-service="sms">
          <div className="service-card-head">
            <div className="service-card-title">
              <span className="settings-icon">
                <MessageSquare size={18} />
              </span>
              <div>
                <h3>{t("config.services.smsTitle", {}, "阿里云号码认证服务（短信认证）")}</h3>
                <p>
                  {t(
                    "config.services.smsHelp",
                    {},
                    "产品为号码认证服务 PNVS（dypnsapi，2017-05-25），调用 SendSmsVerifyCode / CheckSmsVerifyCode，不是短信服务 dysmsapi。验证码由阿里云生成并核验，模板参数须使用 ##code## 占位符；当前仅支持中国大陆手机号。"
                  )}
                </p>
              </div>
            </div>
            <span className={cx("source-badge", smsRuntimeOn && "is-on", sms.source === "database" && sms.enabled && !smsRuntimeOn && "is-off")}>{smsBadgeText}</span>
          </div>

          <div className="service-toggle-row">
            <div>
              <strong>{t("config.services.smsEnabled", {}, "启用短信认证配置")}</strong>
              <span>{smsRuntimeOn ? t("config.services.smsRuntimeOn", {}, "登录/注册真人验证已支持短信验证") : t("config.services.smsRuntimeOff", {}, "当前未生效（需启用配置、完整的 AccessKey/签名/模板，并开启“短信认证”功能开关）")}</span>
            </div>
            <Toggle checked={sms.enabled} onChange={(v) => updateSms({ enabled: v })} label={t("config.services.smsEnabled", {}, "启用短信认证配置")} />
          </div>

          <div className="param-grid service-grid">
            <Param label={t("config.services.smsAccessKeyId", {}, "AccessKey ID")} error={errorFor("sms.accessKeyId")} hint="RAM 用户 AccessKey，需具备 dypns:SendSmsVerifyCode 与 dypns:CheckSmsVerifyCode 权限">
              <Input value={sms.accessKeyId} maxLength={128} autoComplete="off" spellCheck={false} onChange={(e) => updateSms({ accessKeyId: e.target.value })} />
            </Param>
            <Param
              label={t("config.services.smsAccessKeySecret", {}, "AccessKey Secret")}
              error={errorFor("sms.accessKeySecret")}
              hint={sms.accessKeySecretSet ? t("config.services.secretSet", {}, "已设置，留空保持不变") : t("config.services.secretEmpty", {}, "未设置")}
            >
              <Input
                type="password"
                autoComplete="new-password"
                value={sms.accessKeySecret}
                maxLength={256}
                placeholder={sms.accessKeySecretSet ? t("config.services.secretSet", {}, "已设置，留空保持不变") : t("config.services.secretEmpty", {}, "未设置")}
                onChange={(e) => updateSms({ accessKeySecret: e.target.value, clearAccessKeySecret: e.target.value ? false : sms.clearAccessKeySecret })}
              />
            </Param>
            <Param label={t("config.services.smsSignName", {}, "短信签名")} error={errorFor("sms.signName")} hint="号码认证控制台赠送签名，例如：恒创联众">
              <Input value={sms.signName} maxLength={40} onChange={(e) => updateSms({ signName: e.target.value })} />
            </Param>
            <Param label={t("config.services.smsTemplateCode", {}, "模板 Code")} error={errorFor("sms.templateCode")} hint="赠送模板编号，例如：100001">
              <Input value={sms.templateCode} maxLength={40} onChange={(e) => updateSms({ templateCode: e.target.value })} />
            </Param>
            <Param
              label={t("config.services.smsTemplateParam", {}, "模板参数（JSON）")}
              error={errorFor("sms.templateParam")}
              hint='必须为 JSON 对象且 code 含 "##code##"，由阿里云动态生成并核验'
            >
              <Input
                className="mono"
                value={sms.templateParam}
                maxLength={300}
                spellCheck={false}
                onChange={(e) => updateSms({ templateParam: e.target.value })}
              />
            </Param>
            <Param label={t("config.services.smsSchemeName", {}, "方案名称（可选，默认方案留空）")} error={errorFor("sms.schemeName")} hint="不超过 20 字；发送与核验必须一致">
              <Input value={sms.schemeName} maxLength={20} onChange={(e) => updateSms({ schemeName: e.target.value })} />
            </Param>
            <Param label={t("config.services.smsCodeLength", {}, "验证码长度（4–8 位）")} error={errorFor("sms.codeLength")} hint="阿里云 CodeType=1（纯数字）">
              <Input
                type="number"
                min={4}
                max={8}
                value={sms.codeLength}
                onChange={(e) => updateSms({ codeLength: e.target.value === "" ? "" : Number(e.target.value) })}
              />
            </Param>
            <Param label={t("config.services.smsValidTime", {}, "验证码有效时长（秒）")} error={errorFor("sms.validTimeSeconds")} hint="60–900 秒，默认 300">
              <Input
                type="number"
                min={60}
                max={900}
                value={sms.validTimeSeconds}
                onChange={(e) => updateSms({ validTimeSeconds: e.target.value === "" ? "" : Number(e.target.value) })}
              />
            </Param>
            <Param label={t("config.services.smsInterval", {}, "发送间隔（秒）")} error={errorFor("sms.intervalSeconds")} hint="30–300 秒，同时作为前端重发倒计时">
              <Input
                type="number"
                min={30}
                max={300}
                value={sms.intervalSeconds}
                onChange={(e) => updateSms({ intervalSeconds: e.target.value === "" ? "" : Number(e.target.value) })}
              />
            </Param>
            <Param label={t("config.services.smsCountryCode", {}, "国家码（默认 86）")} error={errorFor("sms.countryCode")} hint="当前仅支持中国大陆手机号">
              <Input value={sms.countryCode} maxLength={3} inputMode="numeric" onChange={(e) => updateSms({ countryCode: e.target.value.replace(/\D/g, "").slice(0, 3) })} />
            </Param>
            <Param label={t("config.services.smsTimeout", {}, "请求超时（秒）")} error={errorFor("sms.timeoutSeconds")} hint="3–30 秒">
              <Input
                type="number"
                min={3}
                max={30}
                value={sms.timeoutSeconds}
                onChange={(e) => updateSms({ timeoutSeconds: e.target.value === "" ? "" : Number(e.target.value) })}
              />
            </Param>
          </div>

          {sms.accessKeySecretSet ? (
            <label className="check-line service-secret-clear">
              <input
                type="checkbox"
                checked={sms.clearAccessKeySecret}
                disabled={Boolean(sms.accessKeySecret)}
                onChange={(e) => updateSms({ clearAccessKeySecret: e.target.checked })}
              />
              <span>{t("config.services.clearSecret", {}, "清除已保存的密钥")}</span>
            </label>
          ) : null}

          <div className="service-test">
            <h4>
              <Send size={13} /> {t("config.services.smsTestTitle", {}, "发送测试短信")}
            </h4>
            <div className="service-test-row">
              <Input
                value={smsTestPhone}
                maxLength={11}
                inputMode="numeric"
                placeholder={t("config.services.smsTestPhone", {}, "接收测试短信的手机号")}
                aria-label={t("config.services.smsTestPhone", {}, "接收测试短信的手机号")}
                onChange={(e) => setSmsTestPhone(e.target.value.replace(/\D/g, "").slice(0, 11))}
              />
              <Button
                variant="outline"
                icon={<Send size={14} />}
                loading={smsTesting}
                disabled={dirty || smsTesting}
                onClick={() => void runSmsTest()}
              >
                {t("config.services.smsTestSend", {}, "发送测试短信")}
              </Button>
            </div>
            {dirty ? <span className="field-hint">{testDisabledHint}</span> : null}
            {smsTestMsg ? (
              <span className={cx("service-test-result", smsTestMsg.kind === "ok" ? "is-ok" : "is-error")} role="status">
                {smsTestMsg.kind === "ok" ? <CheckCircle2 size={13} /> : <AlertTriangle size={13} />} {smsTestMsg.text}
              </span>
            ) : null}
            <span className="field-hint service-note">
              <Lock size={12} /> {t("config.services.secretNote", {}, "密码与 AccessKey Secret 使用 AES-GCM 加密存储，接口仅返回是否已设置，不回显明文。")}
            </span>
          </div>
        </article>
      </div>
    </section>
  );
}
