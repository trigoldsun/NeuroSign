import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { AppConfig, FieldDefinition, Tone } from "../lib/types";
import { clamp } from "../lib/format";

const mkField = (
  label: string,
  description: string,
  order: number,
  width: number,
  height: number,
  extra: Partial<FieldDefinition> = {}
): FieldDefinition => ({
  label,
  description,
  enabled: true,
  hidden: false,
  order,
  defaultRequired: false,
  defaultReadonly: false,
  defaultWidth: width,
  defaultHeight: height,
  options: [],
  validation: { maxLength: 0, pattern: "", min: null, max: null },
  ...extra,
});

const BUILTIN_FALLBACK: AppConfig = {
  features: {
    pdfUpload: true,
    approverRole: true,
    accessCode: true,
    emailOtp: true,
    autoReminders: true,
    evidenceVerify: true,
    auditLog: true,
    storageManagement: true,
    ipRules: true,
    trustedBrowser: true,
    humanVerification: true,
    smsVerification: true,
    passwordReset: true,
    demoInbox: true,
    templates: true,
    bulkSend: true,
    comments: true,
    certifiedDelivery: true,
    attachments: true,
    readingAttachments: true,
    apiKeys: true,
    webhooks: true,
    embeddedSigning: true,
    documentConversion: true,
    webauthn: true,
    attachmentScanning: true,
    brandLogo: true,
    envelopeAccessControl: true,
    permissionMatrix: true,
    stepUpAuth: true,
    identityPolicy: true,
    retentionPolicy: true,
    signingIntent: true,
    evidencePackage: true,
    reports: true,
  },
  params: {
    brandName: "契印",
    brandLatin: "QIYIN",
    brandTagline: "每一笔签署，都有据可查。",
    brandAccentColor: "#B53A2D",
    brandAccentDeep: "#8A2A20",
    brandSecondaryColor: "#1F3A4D",
    brandAuxColor: "#2F6B5E",
    brandMark: "契",
    brandWordmark: "",
    brandLogoBlobSha256: "",
    defaultExpireDays: 120,
    maxUploadMb: 25,
    maxDocuments: 20,
    maxAttachmentMb: 10,
    maxReadingAttachments: 10,
    maxReadingAttachmentMb: 10,
    defaultReminderEnabled: true,
    defaultFirstReminderDays: 3,
    defaultReminderIntervalDays: 3,
    defaultMaxReminders: 3,
    authMaxAttempts: 5,
    authLockMinutes: 15,
    otpTtlMinutes: 10,
    passwordResetMinutes: 30,
    trustedDeviceDays: 30,
    signingLockMinutes: 30,
    listPageSize: 20,
    embeddedSessionMinutes: 15,
    publicApiRateLimitPerMinute: 60,
    conversionTimeoutSeconds: 60,
    accessRequestExpireHours: 168,
    accessGrantHours: 72,
    stepUpMinutes: 10,
    signerAuthMinLevel: 0,
    retentionDays: 3650,
    footerNote: "电子签署 · 证据留存",
  },
  permissions: {
    admin: ["envelopes.send", "templates.manage", "members.manage", "config.manage", "integrations.manage", "developer.manage", "audit.view", "audit.export", "reports.view", "reports.export", "storage.view", "storage.cleanup", "retention.manage"],
    sender: ["envelopes.send", "templates.manage", "reports.view", "reports.export"],
    auditor: ["audit.view", "audit.export", "reports.view", "reports.export", "storage.view"],
  },
  copy: {},
  fieldDefinitions: {
    signature: mkField("签名", "签署人采用的手写签名", 10, 0.22, 0.07, { defaultRequired: true, signatureStyle: "standard" }),
    initial: mkField("首字母", "逐页确认用的姓名缩写", 20, 0.1, 0.05),
    date: mkField("日期", "完成签署时由系统自动填入日期", 30, 0.16, 0.035, { defaultRequired: true, dateFormat: "YYYY-MM-DD HH:mm:ss UTC" }),
    text: mkField("文本", "单行文本输入", 40, 0.2, 0.035, { validation: { maxLength: 200, pattern: "", min: null, max: null } }),
    email: mkField("邮箱", "带格式校验的电子邮箱", 50, 0.2, 0.035, { validation: { maxLength: 254, pattern: "", min: null, max: null } }),
    number: mkField("数字", "数值输入", 60, 0.16, 0.035, { validation: { maxLength: 30, pattern: "", min: null, max: null } }),
    checkbox: mkField("复选框", "确认、勾选类字段", 70, 0.025, 0.025, { options: ["我已阅读并确认"] }),
    radio: mkField("单选", "从一组选项中单选", 80, 0.18, 0.06, { options: ["选项一", "选项二"] }),
    dropdown: mkField("下拉选择", "从下拉列表中选择一项", 90, 0.2, 0.035, { options: ["选项一", "选项二", "选项三"] }),
    attachment: mkField("附件", "签署人上传的附件文件", 95, 0.3, 0.08),
  },
  displayRules: [],
  dataMappings: {
    envelopeStatus: {
      draft: { label: "草稿", description: "尚未发送", tone: "muted" },
      sent: { label: "已发送", description: "等待处理", tone: "indigo" },
      delivered: { label: "已送达", description: "已全部查看", tone: "teal" },
      correcting: { label: "更正暂停", description: "正在更正", tone: "amber" },
      completed: { label: "已完成", description: "全部完成", tone: "seal" },
      declined: { label: "已拒绝", description: "流程终止", tone: "danger" },
      voided: { label: "已作废", description: "已作废", tone: "muted" },
      expired: { label: "已过期", description: "已过期", tone: "muted" },
    },
    recipientStatus: {
      pending: { label: "未轮到", description: "等待前序参与方", tone: "muted" },
      sent: { label: "待处理", description: "等待查看", tone: "indigo" },
      viewed: { label: "已查看", description: "尚未完成", tone: "indigo" },
      completed: { label: "已完成", description: "已完成", tone: "seal" },
      declined: { label: "已拒绝", description: "已拒绝", tone: "danger" },
      cancelled: { label: "已取消", description: "已取消", tone: "muted" },
    },
    roles: { signer: "签署人", approver: "审批人", reviewer: "审阅人", cc: "抄送人", certified_delivery: "需查看（送达证明）" },
    authMethods: { none: "无需验证", access_code: "访问码", email_otp: "邮箱验证码" },
    events: {},
  },
};

function deepMerge<T>(base: any, override: any): T {
  if (Array.isArray(base) || Array.isArray(override)) {
    return (override === undefined ? base : override) as T;
  }
  if (base && typeof base === "object" && override && typeof override === "object") {
    const out: Record<string, any> = { ...base };
    for (const key of Object.keys(override)) {
      out[key] = key in base ? deepMerge(base[key], override[key]) : override[key];
    }
    return out as T;
  }
  return (override === undefined ? base : override) as T;
}

function normalizeConfig(raw: any): AppConfig {
  const merged = deepMerge<AppConfig>(BUILTIN_FALLBACK, raw || {});
  const defs: Record<string, FieldDefinition> = {};
  for (const [type, def] of Object.entries(BUILTIN_FALLBACK.fieldDefinitions)) {
    const incoming = (merged.fieldDefinitions || {})[type] || {};
    const d = deepMerge<FieldDefinition>(def, incoming);
    defs[type] = {
      ...d,
      label: d.label || def.label,
      order: Number.isFinite(Number(d.order)) ? Number(d.order) : def.order,
      defaultWidth: clamp(Number(d.defaultWidth) || def.defaultWidth, 0.02, 1),
      defaultHeight: clamp(Number(d.defaultHeight) || def.defaultHeight, 0.02, 1),
      options: Array.isArray(d.options) ? d.options.map(String) : [],
      validation: { ...def.validation, ...(d.validation || {}) },
    };
  }
  merged.fieldDefinitions = defs;
  merged.copy = merged.copy || {};
  merged.displayRules = Array.isArray(merged.displayRules) ? merged.displayRules : [];
  merged.features = { ...BUILTIN_FALLBACK.features, ...(merged.features || {}) };
  merged.params = { ...BUILTIN_FALLBACK.params, ...(merged.params || {}) };
  merged.permissions = { ...BUILTIN_FALLBACK.permissions, ...((merged as any).permissions || {}) };
  merged.dataMappings = {
    ...BUILTIN_FALLBACK.dataMappings,
    ...(merged.dataMappings || {}),
    envelopeStatus: { ...BUILTIN_FALLBACK.dataMappings.envelopeStatus, ...(merged.dataMappings?.envelopeStatus || {}) },
    recipientStatus: { ...BUILTIN_FALLBACK.dataMappings.recipientStatus, ...(merged.dataMappings?.recipientStatus || {}) },
    roles: { ...BUILTIN_FALLBACK.dataMappings.roles, ...(merged.dataMappings?.roles || {}) },
    authMethods: { ...BUILTIN_FALLBACK.dataMappings.authMethods, ...(merged.dataMappings?.authMethods || {}) },
    events: { ...(merged.dataMappings?.events || {}) },
  };
  return merged;
}

interface ConfigContextValue {
  config: AppConfig;
  loading: boolean;
  degraded: boolean;
  refresh: () => Promise<void>;
  t: (key: string, vars?: Record<string, string | number>, fallback?: string) => string;
  feature: (key: string) => boolean;
  hideFor: (target: string, context?: Record<string, any>) => string[];
  fieldTypes: { type: string; def: FieldDefinition }[];
  statusMeta: (kind: "envelope" | "recipient", status: string) => { label: string; description: string; tone: Tone };
  roleLabel: (role: string) => string;
  authLabel: (method: string) => string;
  eventLabel: (type: string) => string;
}

const ConfigContext = createContext<ConfigContextValue | null>(null);

export function ConfigProvider({ children }: { children: React.ReactNode }) {
  const [config, setConfig] = useState<AppConfig>(BUILTIN_FALLBACK);
  const [loading, setLoading] = useState(true);
  const [degraded, setDegraded] = useState(false);
  const configRef = useRef(config);
  configRef.current = config;

  const load = useCallback(async () => {
    setLoading(true);
    let next: AppConfig | null = null;
    let isDegraded = false;
    try {
      const res = await fetch("/api/v1/config/public", { credentials: "include", headers: { Accept: "application/json" } });
      if (res.ok) next = normalizeConfig(await res.json());
    } catch {
      next = null;
    }
    if (!next) {
      try {
        const res = await fetch("/default-config.json", { cache: "no-store" });
        if (res.ok) next = normalizeConfig(await res.json());
      } catch {
        next = null;
      }
      if (!next) {
        next = normalizeConfig(BUILTIN_FALLBACK);
        isDegraded = true;
      }
    }
    setConfig(next);
    setDegraded(isDegraded);
    setLoading(false);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    document.title = `${config.params.brandName || "契印"} · 电子签署`;
  }, [config.params.brandName]);

  useEffect(() => {
    const root = document.documentElement;
    const isHex = (v: unknown) => /^#[0-9A-Fa-f]{6}$/.test(String(v || ""));
    const hexToRgb = (hex: string): [number, number, number] => [
      parseInt(hex.slice(1, 3), 16),
      parseInt(hex.slice(3, 5), 16),
      parseInt(hex.slice(5, 7), 16),
    ];
    const mixHex = (color: string, weight: number, base = "#F4F0E8"): string => {
      const a = hexToRgb(color);
      const b = hexToRgb(base);
      const c = a.map((v, i) => Math.round(b[i] + (v - b[i]) * weight));
      return "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("");
    };
    const primary = isHex(config.params.brandAccentColor) ? String(config.params.brandAccentColor) : "#B53A2D";
    const deep = isHex(config.params.brandAccentDeep) ? String(config.params.brandAccentDeep) : "#8A2A20";
    const secondary = isHex(config.params.brandSecondaryColor) ? String(config.params.brandSecondaryColor) : "#1F3A4D";
    const auxiliary = isHex(config.params.brandAuxColor) ? String(config.params.brandAuxColor) : "#2F6B5E";
    root.style.setProperty("--seal", primary);
    root.style.setProperty("--seal-deep", deep);
    root.style.setProperty("--seal-soft", mixHex(primary, 0.14));
    root.style.setProperty("--indigo", secondary);
    root.style.setProperty("--indigo-soft", mixHex(secondary, 0.12));
    root.style.setProperty("--focus", secondary);
    root.style.setProperty("--teal", auxiliary);
    root.style.setProperty("--teal-soft", mixHex(auxiliary, 0.12));
    const mark = String(config.params.brandMark || "契").slice(0, 2) || "契";
    root.style.setProperty("--brand-mark", `"${mark.replace(/["\\]/g, "")}"`);
  }, [
    config.params.brandAccentColor,
    config.params.brandAccentDeep,
    config.params.brandSecondaryColor,
    config.params.brandAuxColor,
    config.params.brandMark,
  ]);

  const value = useMemo<ConfigContextValue>(() => {
    const t = (key: string, vars?: Record<string, string | number>, fallback?: string) => {
      let text = config.copy?.[key];
      if (text === undefined || text === null) text = fallback ?? key;
      if (vars) {
        for (const [k, v] of Object.entries(vars)) text = text.replaceAll(`{${k}}`, String(v));
      }
      return text;
    };
    const feature = (key: string) => Boolean(config.features?.[key]);
    const hideFor = (target: string, context: Record<string, any> = {}) => {
      const hidden: string[] = [];
      for (const rule of config.displayRules || []) {
        if (!rule || rule.target !== target) continue;
        const when = rule.when || {};
        let matched = false;
        if (when.feature !== undefined) matched = feature(when.feature) === (when.equals ?? true);
        else if (when.param !== undefined) matched = config.params?.[when.param] === (when.equals ?? true);
        else if (when.status !== undefined) matched = String(context.status ?? "") === String(when.equals ?? "");
        if (matched && Array.isArray(rule.effect?.hide)) hidden.push(...rule.effect.hide);
      }
      return hidden;
    };
    const statusMeta = (kind: "envelope" | "recipient", status: string) => {
      const table = kind === "envelope" ? config.dataMappings.envelopeStatus : config.dataMappings.recipientStatus;
      const meta = table?.[status];
      if (!meta) return { label: status || "未知", description: "", tone: "muted" as Tone };
      return { label: meta.label || status, description: meta.description || "", tone: (meta.tone as Tone) || "muted" };
    };
    return {
      config,
      loading,
      degraded,
      refresh: load,
      t,
      feature,
      hideFor,
      fieldTypes: Object.entries(config.fieldDefinitions)
        .map(([type, def]) => ({ type, def }))
        .sort((a, b) => (a.def.order || 99) - (b.def.order || 99)),
      statusMeta,
      roleLabel: (role: string) => config.dataMappings.roles?.[role] || role,
      authLabel: (method: string) => config.dataMappings.authMethods?.[method] || method,
      eventLabel: (type: string) => config.dataMappings.events?.[type] || type,
    };
  }, [config, loading, degraded, load]);

  return <ConfigContext.Provider value={value}>{children}</ConfigContext.Provider>;
}

export function useConfig(): ConfigContextValue {
  const ctx = useContext(ConfigContext);
  if (!ctx) throw new Error("useConfig must be used within ConfigProvider");
  return ctx;
}
