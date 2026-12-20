import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Eye,
  FileText,
  GripVertical,
  Info,
  LoaderCircle,
  Plus,
  RefreshCw,
  Send,
  Trash2,
  UploadCloud,
  UserRound,
  Users,
  X,
} from "lucide-react";
import { useAuth } from "../auth/AuthProvider";
import { useConfig } from "../config/ConfigProvider";
import { Button, CopyButton, EmptyState, ErrorNotice, Field, Input, Modal, Select, Spinner, Textarea, Toggle, useToast } from "../components/ui";
import { PdfCanvas } from "../components/PdfCanvas";
import { api, ApiError } from "../lib/api";
import { clamp, cx, formatBytes, isEmail, newClientId } from "../lib/format";
import { DATE_FORMAT_OPTIONS, DEFAULT_DATE_FORMAT, DEFAULT_SIGNATURE_STYLE, SIGNATURE_STYLE_OPTIONS } from "../lib/fieldOptions";
import type { DocItem, EnvelopeDetail, FieldDefinition, FieldItem, ReadingAttachment, Recipient } from "../lib/types";

type Step = "docs" | "recipients" | "fields" | "review";
type LocalRecipient = Recipient & { access_code?: string; role: Recipient["role"] };
type SaveState = "saved" | "saving" | "error" | "unsaved";

const META_PENDING_KEYS = [
  "title",
  "email_subject",
  "email_message",
  "expire_days",
  "reminder_enabled",
  "first_reminder_days",
  "reminder_interval_days",
  "max_reminders",
];

interface MetaState {
  title: string;
  email_subject: string;
  email_message: string;
  expire_days: number;
  reminder_enabled: boolean;
  first_reminder_days: number;
  reminder_interval_days: number;
  max_reminders: number;
}

const NON_ACTION_ROLES = new Set(["cc", "certified_delivery"]);

// Distinct party colors so every control on the field canvas is easy to attribute to its signing party.
const PARTY_COLORS = ["#2563EB", "#C2410C", "#059669", "#7C3AED", "#DB2777", "#0891B2", "#B45309", "#4D7C0F", "#BE123C", "#4338CA"];
function hexAlpha(hex: string, alpha: number): string {
  const a = Math.round(Math.max(0, Math.min(1, alpha)) * 255).toString(16).padStart(2, "0");
  return `${hex}${a}`;
}

const LOCKED_REQUIRED = new Set(["signature", "initial", "date"]);
const LOCKED_NOT_READONLY = new Set(["signature", "initial", "date"]);

function serializeRecipients(list: LocalRecipient[]) {
  return list.map((r) => ({
    id: r.id,
    name: r.name,
    email: r.email,
    role: r.role,
    routing_order: Number(r.routing_order) || 1,
    auth_method: r.auth_method,
    ...(r.auth_method === "access_code" && r.access_code ? { access_code: r.access_code } : {}),
  }));
}

function serializeFields(list: FieldItem[]) {
  return list.map((f) => ({
    id: f.id,
    document_id: f.document_id,
    recipient_id: f.recipient_id,
    type: f.type,
    page_number: f.page_number,
    x: Number(f.x.toFixed(6)),
    y: Number(f.y.toFixed(6)),
    width: Number(f.width.toFixed(6)),
    height: Number(f.height.toFixed(6)),
    required: f.required,
    readonly: f.readonly,
    label: f.label,
    placeholder: f.placeholder,
    default_value: f.default_value === "" ? null : f.default_value,
    validation: f.validation || {},
    options: f.options || [],
    group_key: f.group_key || null,
    tab_order: f.tab_order || 0,
    date_format: f.date_format || DEFAULT_DATE_FORMAT,
    signature_style: f.signature_style || DEFAULT_SIGNATURE_STYLE,
  }));
}

function recipientErrorMap(list: LocalRecipient[]): Record<string, Record<string, string>> {
  const map: Record<string, Record<string, string>> = {};
  const seen = new Set<string>();
  for (const r of list) {
    const e: Record<string, string> = {};
    if (!r.name.trim()) e.name = "请填写姓名";
    if (!isEmail(r.email)) e.email = "请输入有效邮箱";
    if (!Number.isInteger(Number(r.routing_order)) || Number(r.routing_order) < 1 || Number(r.routing_order) > 999) e.routing_order = "顺序需在 1–999";
    const key = `${r.role}|${r.email.trim().toLowerCase()}|${r.routing_order}`;
    if (seen.has(key)) e.routing_order = "同顺序同角色邮箱重复";
    seen.add(key);
    if (r.auth_method === "access_code") {
      if (r.access_code && !/^[A-Za-z0-9]{6,12}$/.test(r.access_code)) e.access_code = "访问码需为 6–12 位字母或数字";
      if (!r.access_code && !r.has_access_code) e.access_code = "请设置访问码";
    }
    if (Object.keys(e).length) map[r.id] = e;
  }
  return map;
}

interface ParticipantFieldIssue {
  recipientId: string;
  role: Recipient["role"];
  path: string;
  message: string;
}

type Translate = (key: string, vars?: Record<string, string | number>, fallback?: string) => string;

const ROLE_LABELS: Record<string, string> = {
  signer: "签署人",
  reviewer: "审阅人",
  approver: "审批人",
};

/**
 * Unified signing-party field gate (checked only when the sender clicks "检查并发送").
 * Every signing party — signer, reviewer or approver — must own at least one
 * signature field in the document. CC / certified delivery are non-action roles and are exempt.
 */
function participantFieldIssues(list: LocalRecipient[], allFields: FieldItem[], t: Translate): ParticipantFieldIssue[] {
  const issues: ParticipantFieldIssue[] = [];
  for (const r of list) {
    if (NON_ACTION_ROLES.has(r.role)) continue;
    const name = r.name || r.email || "未命名参与方";
    const ownFields = allFields.filter((f) => f.recipient_id === r.id);
    if (!ownFields.some((f) => f.type === "signature")) {
      const label = ROLE_LABELS[r.role] || r.role;
      const key =
        r.role === "reviewer"
          ? "builder.fields.reviewerFieldRequired"
          : r.role === "approver"
            ? "builder.fields.approverFieldRequired"
            : "builder.fields.signerFieldRequired";
      issues.push({
        recipientId: r.id,
        role: r.role,
        path: `recipient.${r.id}.signature`,
        message: t(key, { name }, `${label}「${name}」缺少签名字段，请至少放置一个签名字段。`),
      });
    }
  }
  return issues;
}

/** Snapshot key: any edit to the envelope form changes it, so stale check results hide until the next click. */
function validationSignature(meta: MetaState, docs: DocItem[], recipients: LocalRecipient[], fields: FieldItem[]): string {
  return JSON.stringify([
    meta.title,
    meta.email_subject,
    meta.expire_days,
    meta.reminder_enabled,
    meta.first_reminder_days,
    meta.reminder_interval_days,
    meta.max_reminders,
    docs.map((d) => `${d.id}:${d.conversion_status || ""}`),
    recipients.map((r) => `${r.id}:${r.role}:${r.name}:${r.email}:${r.routing_order}:${r.auth_method}`),
    fields.map((f) => `${f.id}:${f.recipient_id}:${f.type}:${f.document_id}:${f.page_number}:${f.x}:${f.y}:${f.width}:${f.height}`),
  ]);
}

export function BuilderPage() {
  const { id: routeId } = useParams();
  const navigate = useNavigate();
  const { me } = useAuth();
  const { t, config, fieldTypes, hideFor, feature } = useConfig();
  const { push } = useToast();

  const [envId, setEnvId] = useState(routeId || "");
  const [loading, setLoading] = useState(!routeId);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [step, setStep] = useState<Step>("docs");
  const [docs, setDocs] = useState<DocItem[]>([]);
  const [meta, setMeta] = useState<MetaState>({
    title: "",
    email_subject: "",
    email_message: "",
    expire_days: 120,
    reminder_enabled: true,
    first_reminder_days: 3,
    reminder_interval_days: 3,
    max_reminders: 3,
  });
  const [recipients, setRecipients] = useState<LocalRecipient[]>([]);
  const [fields, setFields] = useState<FieldItem[]>([]);
  const [readingAttachments, setReadingAttachments] = useState<ReadingAttachment[]>([]);
  const [readingUploading, setReadingUploading] = useState(false);
  const [readingError, setReadingError] = useState("");
  const readingInputRef = useRef<HTMLInputElement>(null);
  const [recipientErrors, setRecipientErrors] = useState<Record<string, Record<string, string>>>({});
  const [fieldGateIssues, setFieldGateIssues] = useState<ParticipantFieldIssue[]>([]);
  const [fieldGateSig, setFieldGateSig] = useState("");
  const [saveState, setSaveState] = useState<SaveState>("saved");
  const [saveError, setSaveError] = useState<unknown>(null);

  const versionRef = useRef(0);
  const dragTypeRef = useRef<string | null>(null);
  const pendingRef = useRef<Record<string, any>>({});
  const timerRef = useRef<number | null>(null);
  const savingRef = useRef(false);
  const saveErrorRef = useRef(false);
  const metaRef = useRef(meta);
  const recipientsRef = useRef(recipients);
  const fieldsRef = useRef(fields);
  const docsRef = useRef(docs);
  metaRef.current = meta;
  recipientsRef.current = recipients;
  fieldsRef.current = fields;
  docsRef.current = docs;

  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState("");
  const [currentDocId, setCurrentDocId] = useState("");
  const [docPage, setDocPage] = useState(1);
  const [zoom, setZoom] = useState(1);
  const [previewMode, setPreviewMode] = useState(false);
  const [selectedFieldId, setSelectedFieldId] = useState<string | null>(null);
  const [armedType, setArmedType] = useState<string | null>(null);
  const [selectedRecipientId, setSelectedRecipientId] = useState("");
  const [sentResult, setSentResult] = useState<EnvelopeDetail | null>(null);
  const [reviewErrors, setReviewErrors] = useState<{ path?: string; message: string; step?: Step }[]>([]);
  const [reviewWarnings, setReviewWarnings] = useState<{ path?: string; message: string }[]>([]);
  const [reviewSig, setReviewSig] = useState("");
  const [sendBusy, setSendBusy] = useState(false);

  const layerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const loadedEnvIdRef = useRef("");

  const applyLoaded = useCallback((env: EnvelopeDetail) => {
    loadedEnvIdRef.current = env.id;
    versionRef.current = env.version;
    setDocs(env.documents);
    setRecipients(env.recipients);
    setFields(env.fields);
    setReadingAttachments(env.reading_attachments || []);
    setMeta({
      title: env.title || "",
      email_subject: env.email_subject,
      email_message: env.email_message,
      expire_days: env.expire_days,
      reminder_enabled: env.reminder_enabled,
      first_reminder_days: env.first_reminder_days,
      reminder_interval_days: env.reminder_interval_days,
      max_reminders: env.max_reminders,
    });
    const firstReady = env.documents.find((d) => (d.conversion_status ?? "ready") === "ready");
    setCurrentDocId(firstReady?.id || env.documents[0]?.id || "");
    const firstAction = env.recipients.find((r) => !NON_ACTION_ROLES.has(r.role));
    setSelectedRecipientId(firstAction?.id || "");
    setRecipientErrors(recipientErrorMap(env.recipients as LocalRecipient[]));
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        if (!routeId) {
          const created = await api<EnvelopeDetail>("/envelopes", { method: "POST", body: JSON.stringify({}) });
          if (cancelled) return;
          applyLoaded(created);
          setEnvId(created.id);
          navigate(`/app/envelopes/${created.id}/build`, { replace: true });
          setLoading(false);
        } else if (loadedEnvIdRef.current === routeId) {
          // Already loaded (e.g. just created): do not refetch and overwrite what the user already typed.
          setLoading(false);
        } else {
          setLoading(true);
          const env = await api<EnvelopeDetail>(`/envelopes/${routeId}`);
          if (cancelled) return;
          if (env.status !== "draft") {
            navigate(`/app/envelopes/${env.id}`, { replace: true });
            return;
          }
          setEnvId(env.id);
          applyLoaded(env);
          setLoading(false);
        }
      } catch (e) {
        if (!cancelled) {
          setLoadError(e);
          setLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [routeId, navigate, applyLoaded]);

  const mergePending = (patch: Record<string, any>) => {
    for (const [k, v] of Object.entries(patch)) {
      if (k === "recipients" && Array.isArray(pendingRef.current.recipients)) {
        pendingRef.current.recipients = v;
      } else if (k === "fields" && Array.isArray(pendingRef.current.fields)) {
        pendingRef.current.fields = v;
      } else {
        pendingRef.current[k] = v;
      }
    }
  };

  const flushSave = useCallback(async () => {
    if (!envId) return;
    if (savingRef.current) {
      await new Promise((resolve) => window.setTimeout(resolve, 180));
      return flushSave();
    }
    const patch = pendingRef.current;
    pendingRef.current = {};
    if (!Object.keys(patch).length) {
      return;
    }
    savingRef.current = true;
    setSaveState("saving");
    try {
      const res = await api<EnvelopeDetail>(`/envelopes/${envId}`, {
        method: "PATCH",
        body: JSON.stringify({ ...patch, version: versionRef.current }),
      });
      versionRef.current = res.version;
      saveErrorRef.current = false;
      setSaveError(null);
      if (Array.isArray(patch.recipients)) {
        setRecipients((prev) =>
          prev.map((r) => {
            const s = res.recipients.find((x) => x.id === r.id);
            return s ? { ...r, has_access_code: s.has_access_code } : r;
          })
        );
      }
      if (Object.keys(pendingRef.current).length === 0) {
        setSaveState("saved");
      }
    } catch (e) {
      // Keep the failed patch queued so a later flush never drops user edits.
      saveErrorRef.current = true;
      pendingRef.current = { ...patch, ...pendingRef.current };
      setSaveState("error");
      setSaveError(e);
    } finally {
      savingRef.current = false;
      if (Object.keys(pendingRef.current).length > 0 && !saveErrorRef.current) {
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          void flushSave();
        }, 420);
      }
    }
  }, [envId]);

  const scheduleSave = useCallback(
    (patch: Record<string, any>, immediate = false) => {
      mergePending(patch);
      setSaveState("saving");
      if (timerRef.current) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        void flushSave();
      }, immediate ? 20 : 520);
    },
    [flushSave]
  );

  const flushNow = useCallback(async () => {
    if (timerRef.current) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    while (savingRef.current) {
      await new Promise((r) => window.setTimeout(r, 120));
    }
    // A previous failure should not block an explicit flush attempt (e.g. right before sending).
    saveErrorRef.current = false;
    while (Object.keys(pendingRef.current).length > 0 && !saveErrorRef.current) {
      await flushSave();
      while (savingRef.current) {
        await new Promise((r) => window.setTimeout(r, 120));
      }
    }
  }, [flushSave]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) return;
      if ((e.key === "Delete" || e.key === "Backspace") && selectedFieldId && step === "fields" && !previewMode) {
        e.preventDefault();
        removeField(selectedFieldId);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const metaValid = (m: MetaState) => {
    if (!m.title.trim()) return false;
    if (m.reminder_enabled && m.first_reminder_days >= m.expire_days) return false;
    if (m.expire_days < 1 || m.expire_days > 999) return false;
    return true;
  };

  const metaPatch = (m: MetaState) => ({
    title: m.title.trim(),
    email_subject: m.email_subject,
    email_message: m.email_message,
    expire_days: Number(m.expire_days) || 1,
    reminder_enabled: m.reminder_enabled,
    first_reminder_days: Number(m.first_reminder_days) || 1,
    reminder_interval_days: Number.isFinite(Number(m.reminder_interval_days)) ? Number(m.reminder_interval_days) : 0,
    max_reminders: Number(m.max_reminders) || 1,
  });

  const updateMeta = (patch: Partial<MetaState>) => {
    const current = metaRef.current;
    const next = { ...current, ...patch };
    if (patch.title !== undefined && patch.email_subject === undefined && !current.email_subject.trim()) {
      const trimmed = patch.title.trim();
      next.email_subject = trimmed ? `请签署《${trimmed}》` : "";
    }
    setMeta(next);
    if (metaValid(next)) {
      scheduleSave(metaPatch(next));
    } else {
      // Meta became invalid (empty title, bad expire/reminder): drop any queued meta patch
      // so a stale earlier value cannot be persisted later; keep queued recipients/fields.
      for (const key of META_PENDING_KEYS) delete pendingRef.current[key];
      const hasPending = Object.keys(pendingRef.current).length > 0;
      if (!hasPending && timerRef.current) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      setSaveState(hasPending ? "saving" : "unsaved");
    }
  };

  const updateRecipients = (next: LocalRecipient[], extra: Record<string, any> = {}) => {
    setRecipients(next);
    const errs = recipientErrorMap(next);
    setRecipientErrors(errs);
    if (Object.keys(errs).length === 0) {
      // Persist recipients independently of meta completeness: an empty title must never
      // prevent the signing parties from being saved (fields reference these party IDs).
      scheduleSave({ recipients: serializeRecipients(next), ...(extra.fields ? { fields: serializeFields(extra.fields) } : {}) });
    } else {
      setSaveState("unsaved");
    }
  };

  const updateFields = (next: FieldItem[], immediate = false) => {
    setFields(next);
    scheduleSave({ fields: serializeFields(next) }, immediate);
  };

  const pageFields = useMemo(() => {
    const doc = docs.find((d) => d.id === currentDocId);
    if (!doc) return [];
    return fields.filter((f) => f.document_id === currentDocId && f.page_number === docPage);
  }, [fields, docs, currentDocId, docPage]);

  const currentDoc = docs.find((d) => d.id === currentDocId) || docs[0];
  const effectiveRecipient =
    recipients.find((r) => r.id === selectedRecipientId && !NON_ACTION_ROLES.has(r.role)) ||
    recipients.find((r) => r.role === "signer") ||
    recipients.find((r) => r.role === "approver") ||
    recipients.find((r) => r.role === "reviewer") ||
    null;
  const selectedField = fields.find((f) => f.id === selectedFieldId) || null;
  const hiddenAuth = hideFor("authMethods");
  const hiddenRoles = hideFor("recipientRoles");
  const authMethods = [
    { value: "none", label: config.dataMappings.authMethods.none || "无需验证" },
    { value: "access_code", label: config.dataMappings.authMethods.access_code || "访问码" },
    { value: "email_otp", label: config.dataMappings.authMethods.email_otp || "邮箱验证码" },
  ].filter((m) => m.value === "none" || (!hiddenAuth.includes(m.value) && (m.value === "access_code" ? feature("accessCode") : feature("emailOtp"))));
  const roleOptions = ["signer", "approver", "reviewer", "cc", "certified_delivery"]
    .filter((r) => r !== "approver" || (feature("approverRole") && !hiddenRoles.includes("approver")))
    .filter((r) => r !== "certified_delivery" || (feature("certifiedDelivery") && !hiddenRoles.includes("certified_delivery")))
    .map((r) => ({ value: r, label: config.dataMappings.roles?.[r] || r }));
  const availableFieldTypes = fieldTypes.filter(({ def }) => def.enabled && !def.hidden);
  const actionRecipients = recipients.filter((r) => !NON_ACTION_ROLES.has(r.role));
  const partyColors = new Map<string, string>();
  actionRecipients.forEach((r, i) => partyColors.set(r.id, PARTY_COLORS[i % PARTY_COLORS.length]));

  const nextRoutingOrder = () => {
    const max = recipients.reduce((m, r) => Math.max(m, Number(r.routing_order) || 1), 0);
    return Math.min(999, max + 1);
  };

  const addRecipient = (role: Recipient["role"] = "signer") => {
    const next: LocalRecipient[] = [
      ...recipients,
      { id: newClientId(), name: "", email: "", role, routing_order: nextRoutingOrder(), status: "pending", auth_method: "none", has_access_code: false } as LocalRecipient,
    ];
    updateRecipients(next);
  };

  const patchRecipient = (id: string, patch: Partial<LocalRecipient>) => {
    const next = recipients.map((r) => (r.id === id ? { ...r, ...patch } : r));
    updateRecipients(next);
  };

  const removeRecipient = (id: string) => {
    const nextR = recipients.filter((r) => r.id !== id);
    const nextF = fields.filter((f) => f.recipient_id !== id);
    setFields(nextF);
    updateRecipients(nextR, { fields: nextF });
  };

  const uploadFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    setUploadError("");
    if (!files.length) return;
    await flushNow();
    setUploading(true);
    const maxMb = Number(config.params.maxUploadMb) || 25;
    const maxDocs = Number(config.params.maxDocuments) || 20;
    let currentDocs = [...docsRef.current];
    for (const file of files) {
      if (currentDocs.length >= maxDocs) {
        setUploadError(`最多上传 ${maxDocs} 份文档`);
        break;
      }
      const lowerName = file.name.toLowerCase();
      const ext = lowerName.includes(".") ? lowerName.split(".").pop() || "" : "";
      const allowedExts = feature("documentConversion") ? ["pdf", "docx", "png", "jpg", "jpeg", "webp"] : ["pdf"];
      if (!allowedExts.includes(ext)) {
        setUploadError(feature("documentConversion") ? `「${file.name}」格式不支持，仅支持 PDF、DOCX、PNG、JPG、WEBP` : `「${file.name}」不是 PDF 文件`);
        continue;
      }
      if (file.size > maxMb * 1024 * 1024) {
        setUploadError(`「${file.name}」超过 ${maxMb} MB 上限`);
        continue;
      }
      try {
        const fd = new FormData();
        fd.append("file", file);
        const res = await api<{ document: DocItem; version: number }>(`/envelopes/${envId}/documents`, { method: "POST", body: fd });
        currentDocs = [...currentDocs, res.document];
        versionRef.current = res.version;
        setDocs(currentDocs);
      } catch (e) {
        setUploadError(e instanceof ApiError ? e.detail : `「${file.name}」上传失败`);
      }
    }
    const firstReady = currentDocs.find((d) => (d.conversion_status ?? "ready") === "ready");
    setCurrentDocId((prev) => {
      const cur = currentDocs.find((d) => d.id === prev);
      if (cur && (cur.conversion_status ?? "ready") === "ready") return prev;
      return firstReady?.id || prev || currentDocs[0]?.id || "";
    });
    setUploading(false);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const uploadReadingFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    setReadingError("");
    if (!files.length) return;
    await flushNow();
    setReadingUploading(true);
    const maxMb = Number(config.params.maxReadingAttachmentMb) || 10;
    const maxCount = Number(config.params.maxReadingAttachments) || 10;
    const allowedExts = ["pdf", "docx", "png", "jpg", "jpeg", "webp", "txt"];
    let current = [...readingAttachments];
    for (const file of files) {
      if (current.length >= maxCount) {
        setReadingError(`最多上传 ${maxCount} 个阅读附件`);
        break;
      }
      const lower = file.name.toLowerCase();
      const ext = lower.includes(".") ? lower.split(".").pop() || "" : "";
      if (!allowedExts.includes(ext)) {
        setReadingError(`「${file.name}」格式不支持，仅支持 PDF、DOCX、PNG、JPG、WEBP、TXT`);
        continue;
      }
      if (file.size > maxMb * 1024 * 1024) {
        setReadingError(`「${file.name}」超过 ${maxMb} MB 上限`);
        continue;
      }
      try {
        const fd = new FormData();
        fd.append("file", file);
        const res = await api<{ attachment: ReadingAttachment; version: number }>(`/envelopes/${envId}/reading-attachments`, { method: "POST", body: fd });
        versionRef.current = res.version;
        current = [...current, res.attachment];
        setReadingAttachments(current);
      } catch (e) {
        setReadingError(e instanceof ApiError ? e.detail : `「${file.name}」上传失败`);
      }
    }
    setReadingUploading(false);
    if (readingInputRef.current) readingInputRef.current.value = "";
  };

  const deleteReadingAttachment = async (attachmentId: string) => {
    try {
      await flushNow();
      const res = await api<{ ok: boolean; version: number }>(`/envelopes/${envId}/reading-attachments/${attachmentId}`, { method: "DELETE" });
      versionRef.current = res.version;
      setReadingAttachments((prev) => prev.filter((a) => a.id !== attachmentId));
      setReadingError("");
      push("阅读附件已删除", "success");
    } catch (e) {
      push(e instanceof ApiError ? e.detail : "删除阅读附件失败", "error");
    }
  };

  const hasConvertingDocs = docs.some((d) => d.conversion_status === "converting");
  useEffect(() => {
    if (!hasConvertingDocs) return;
    const timer = window.setInterval(async () => {
      try {
        const fresh = await api<EnvelopeDetail>(`/envelopes/${envId}`);
        // Keep the optimistic-lock version in sync with background refreshes when no local save is pending.
        if (!savingRef.current && Object.keys(pendingRef.current).length === 0) {
          versionRef.current = Math.max(versionRef.current, fresh.version);
        }
        setDocs(fresh.documents);
        setCurrentDocId((prev) => {
          const cur = fresh.documents.find((d) => d.id === prev);
          if (cur && (cur.conversion_status ?? "ready") === "ready") return prev;
          const ready = fresh.documents.find((d) => (d.conversion_status ?? "ready") === "ready");
          return ready?.id || prev;
        });
      } catch {
        /* keep current state; next poll retries */
      }
    }, 2000);
    return () => window.clearInterval(timer);
  }, [envId, hasConvertingDocs]);

  const retryConversion = async (docId: string) => {
    try {
      const res = await api<{ document: DocItem; version: number }>(`/envelopes/${envId}/documents/${docId}/retry-conversion`, { method: "POST", body: JSON.stringify({}) });
      versionRef.current = res.version;
      setDocs((prev) => prev.map((d) => (d.id === docId ? res.document : d)));
      push("已重新提交转换", "success");
    } catch (e) {
      push(e instanceof ApiError ? e.detail : "重试转换失败", "error");
    }
  };

  const moveDoc = async (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= docs.length) return;
    await flushNow();
    const next = [...docs];
    [next[idx], next[target]] = [next[target], next[idx]];
    try {
      const res = await api<{ version: number }>(`/envelopes/${envId}/documents/reorder`, {
        method: "POST",
        body: JSON.stringify({ document_ids: next.map((d) => d.id) }),
      });
      versionRef.current = res.version;
      setDocs(next.map((d, i) => ({ ...d, order_index: i + 1 })));
    } catch (e) {
      push(e instanceof ApiError ? e.detail : "排序失败", "error");
    }
  };

  const deleteDoc = async (docId: string) => {
    if (!window.confirm("移除这份文档及其上的所有字段？")) return;
    await flushNow();
    try {
      const res = await api<{ version: number }>(`/envelopes/${envId}/documents/${docId}`, { method: "DELETE" });
      versionRef.current = res.version;
      const nextDocs = docs.filter((d) => d.id !== docId);
      const nextFields = fields.filter((f) => f.document_id !== docId);
      setDocs(nextDocs);
      setFields(nextFields);
      if (currentDocId === docId) setCurrentDocId(nextDocs[0]?.id || "");
      setSelectedFieldId(null);
      scheduleSave({ fields: serializeFields(nextFields) }, true);
    } catch (e) {
      push(e instanceof ApiError ? e.detail : "删除失败", "error");
    }
  };

  const removeField = (id: string) => {
    const next = fieldsRef.current.filter((f) => f.id !== id);
    setFields(next);
    if (selectedFieldId === id) setSelectedFieldId(null);
    scheduleSave({ fields: serializeFields(next) }, true);
  };

  const addFieldAt = (type: string, nx: number, ny: number) => {
    if (!effectiveRecipient || !currentDoc || (currentDoc.conversion_status ?? "ready") !== "ready") return;
    if (Object.keys(recipientErrorMap(recipientsRef.current)).length > 0) {
      push("收件人信息尚未填写完整，请先完善参与方后再放置字段", "error");
      return;
    }
    const def = config.fieldDefinitions[type];
    if (!def) return;
    const w = clamp(def.defaultWidth, 0.02, 1);
    const defaultSigStyle = def.signatureStyle || DEFAULT_SIGNATURE_STYLE;
    let h = clamp(def.defaultHeight, 0.02, 1);
    if (type === "signature" && defaultSigStyle === "detailed") h = clamp(Math.max(h, w * 0.5), 0.02, 0.6);
    const x = clamp(nx - w / 2, 0, Math.max(0, 1 - w));
    const y = clamp(ny - h / 2, 0, Math.max(0, 1 - h));
    const maxTab = fields.reduce((m, f) => Math.max(m, f.tab_order || 0), 0);
    const field: FieldItem = {
      id: newClientId(),
      document_id: currentDoc.id,
      recipient_id: effectiveRecipient.id,
      type,
      page_number: clamp(docPage, 1, currentDoc.page_count),
      x,
      y,
      width: w,
      height: h,
      required: LOCKED_REQUIRED.has(type) ? true : def.defaultRequired,
      readonly: LOCKED_NOT_READONLY.has(type) ? false : def.defaultReadonly,
      label: def.label || type,
      placeholder: "",
      default_value: null,
      validation: { ...(def.validation || {}) },
      options: type === "radio" || type === "dropdown" || type === "checkbox" ? [...(def.options || [])] : [],
      group_key: null,
      tab_order: maxTab + 1,
      date_format: def.dateFormat || DEFAULT_DATE_FORMAT,
      signature_style: defaultSigStyle,
    };
    const next = [...fieldsRef.current, field];
    setFields(next);
    setSelectedFieldId(field.id);
    scheduleSave({
      fields: serializeFields(next),
      // Include current recipients so a pending recipient change and its fields are saved in one PATCH.
      recipients: serializeRecipients(recipientsRef.current),
    });
  };

  const onLayerClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (previewMode || !armedType) {
      if (!previewMode) setSelectedFieldId(null);
      return;
    }
    if (!effectiveRecipient) {
      push(t("builder.fields.noRecipient", {}, "请先添加收件人"), "info");
      return;
    }
    const el = layerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const nx = clamp((e.clientX - rect.left) / rect.width, 0, 1);
    const ny = clamp((e.clientY - rect.top) / rect.height, 0, 1);
    addFieldAt(armedType, nx, ny);
    setArmedType(null);
  };

  const startFieldDrag = (e: React.PointerEvent, field: FieldItem, mode: "move" | "resize") => {
    if (previewMode) return;
    e.stopPropagation();
    e.preventDefault();
    setSelectedFieldId(field.id || null);
    const layer = layerRef.current;
    if (!layer) return;
    const rect = layer.getBoundingClientRect();
    const start = {
      px: e.clientX,
      py: e.clientY,
      x: field.x,
      y: field.y,
      w: field.width,
      h: field.height,
    };
    const onMove = (ev: PointerEvent) => {
      const dx = (ev.clientX - start.px) / rect.width;
      const dy = (ev.clientY - start.py) / rect.height;
      if (mode === "move") {
        const nx = clamp(start.x + dx, 0, Math.max(0, 1 - start.w));
        const ny = clamp(start.y + dy, 0, Math.max(0, 1 - start.h));
        setFields((prev) => prev.map((f) => (f.id === field.id ? { ...f, x: Number(nx.toFixed(4)), y: Number(ny.toFixed(4)) } : f)));
      } else {
        const nw = clamp(start.w + dx, 0.02, 1 - start.x);
        const nh = clamp(start.h + dy, 0.02, 1 - start.y);
        setFields((prev) => prev.map((f) => (f.id === field.id ? { ...f, width: Number(nw.toFixed(4)), height: Number(nh.toFixed(4)) } : f)));
      }
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      scheduleSave({ fields: serializeFields(fieldsRef.current) });
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const patchField = (patch: Partial<FieldItem>, immediate = false) => {
    if (!selectedField?.id) return;
    const next = fieldsRef.current.map((f) => (f.id === selectedField.id ? { ...f, ...patch } : f));
    setFields(next);
    scheduleSave({ fields: serializeFields(next) }, immediate);
  };

  const buildReview = (): { errors: { path?: string; message: string; step?: Step }[]; warnings: { path?: string; message: string }[] } => {
    const errors: { path?: string; message: string; step?: Step }[] = [];
    const warnings: { path?: string; message: string }[] = [];
    if (!docs.length) errors.push({ path: "documents", message: "至少上传一份文档", step: "docs" });
    if (!meta.title.trim()) errors.push({ path: "title", message: "信封名称不能为空，请先填写信封名称", step: "docs" });
    for (const d of docs) {
      if (d.conversion_status === "converting") errors.push({ path: `documents.${d.id}`, message: `「${d.display_name}」正在转换为 PDF，请稍候`, step: "docs" });
      else if (d.conversion_status === "failed") errors.push({ path: `documents.${d.id}`, message: `「${d.display_name}」转换失败，请重试或重新上传`, step: "docs" });
    }
    if (meta.email_subject.trim().length === 0) errors.push({ path: "email_subject", message: "邮件主题不能为空", step: "docs" });
    if (meta.reminder_enabled && meta.first_reminder_days >= meta.expire_days) errors.push({ path: "first_reminder_days", message: "首次提醒天数必须小于有效天数", step: "docs" });
    const rErrors = recipientErrorMap(recipients);
    for (const r of recipients) {
      const e = rErrors[r.id];
      if (e) {
        for (const msg of Object.values(e)) errors.push({ path: `recipient.${r.id}`, message: `${r.name || r.email || "收件人"}：${msg}`, step: "recipients" });
      }
    }
    if (!recipients.some((r) => !NON_ACTION_ROLES.has(r.role))) errors.push({ path: "recipients", message: "至少添加一位参与方（签署人、审阅人或审批人）", step: "recipients" });
    for (const issue of participantFieldIssues(recipients, fields, t)) {
      errors.push({ path: issue.path, message: issue.message, step: "fields" });
    }
    for (const f of fields) {
      const doc = docs.find((d) => d.id === f.document_id);
      const rec = recipients.find((r) => r.id === f.recipient_id);
      if (!doc || !rec) errors.push({ path: `field.${f.id}`, message: `字段「${f.label}」归属无效，请重新放置`, step: "fields" });
      else if (f.x < 0 || f.y < 0 || f.x + f.width > 1.0001 || f.y + f.height > 1.0001) errors.push({ path: `field.${f.id}`, message: `字段「${f.label}」超出页面边界`, step: "fields" });
      if ((f.type === "radio" || f.type === "dropdown") && !(f.options || []).length) errors.push({ path: `field.${f.id}`, message: `字段「${f.label}」至少需要一个选项`, step: "fields" });
    }
    const groups = new Map<string, FieldItem[]>();
    for (const f of fields) {
      if (!f.document_id || !f.page_number) continue;
      const k = `${f.document_id}:${f.page_number}`;
      groups.set(k, [...(groups.get(k) || []), f]);
    }
    let overlap = 0;
    for (const list of groups.values()) {
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const a = list[i], b = list[j];
          const ix = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
          const iy = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
          if (ix > 0.005 && iy > 0.005) overlap++;
        }
      }
    }
    if (overlap > 0) warnings.push({ message: `检测到 ${overlap} 处字段重叠，可能影响阅读或填写（服务端同样会提示）` });
    return { errors, warnings };
  };

  // Validation runs ONLY inside goReview (click "检查并发送"); results are bound to a
  // snapshot signature so any later edit simply hides them instead of re-validating live.
  const goReview = () => {
    const curRecipients = recipientsRef.current;
    const curFields = fieldsRef.current;
    const sig = validationSignature(metaRef.current, docsRef.current, curRecipients, curFields);
    const issues = participantFieldIssues(curRecipients, curFields, t);
    if (issues.length) {
      setFieldGateIssues(issues);
      setFieldGateSig(sig);
      setReviewErrors([]);
      setReviewWarnings([]);
      setReviewSig("");
      setStep("fields");
      setSelectedFieldId(null);
      setArmedType(null);
      push(t("builder.fields.fieldsRequired", {}, "请先完成每位参与方的字段配置后再继续。"), "error");
      return;
    }
    setFieldGateIssues([]);
    setFieldGateSig("");
    const r = buildReview();
    setReviewErrors(r.errors);
    setReviewWarnings(r.warnings);
    setReviewSig(sig);
    setStep("review");
    setSelectedFieldId(null);
    setArmedType(null);
  };

  const doSend = async () => {
    const nowSig = () => validationSignature(metaRef.current, docsRef.current, recipientsRef.current, fieldsRef.current);
    setReviewSig(nowSig());
    const r = buildReview();
    setReviewErrors(r.errors);
    setReviewWarnings(r.warnings);
    if (r.errors.length) return;
    setSendBusy(true);
    try {
      await flushNow();
      if (saveErrorRef.current) {
        setReviewSig(nowSig());
        setReviewErrors([{ message: "草稿保存失败，请先处理保存错误后再发送" }]);
        return;
      }
      const access_codes: Record<string, string> = {};
      for (const rec of recipients) {
        if (rec.auth_method === "access_code" && rec.access_code) access_codes[rec.id] = rec.access_code;
      }
      const res = await api<EnvelopeDetail>(`/envelopes/${envId}/send`, {
        method: "POST",
        body: JSON.stringify({ version: versionRef.current, acknowledge_warnings: true, access_codes }),
      });
      setSentResult(res);
    } catch (e) {
      setReviewSig(nowSig());
      if (e instanceof ApiError) {
        const mapped = e.errors.map((er) => {
          const p = er.path || "";
          const st: Step | undefined = p.startsWith("recipient") ? "recipients" : p.startsWith("field") ? "fields" : p.startsWith("document") || p.includes("expire") || p.includes("reminder") || p.includes("subject") ? "docs" : undefined;
          return { ...er, step: st };
        });
        if (mapped.length) setReviewErrors(mapped);
        else setReviewErrors([{ message: e.detail }]);
      } else {
        setReviewErrors([{ message: "发送失败，请稍后重试" }]);
      }
    } finally {
      setSendBusy(false);
    }
  };

  const leave = async () => {
    await flushNow();
    if (saveErrorRef.current) {
      push("存在未保存的修改，请先处理保存错误", "error");
      return;
    }
    navigate(`/app/envelopes/${envId}`);
  };

  if (loading) {
    return (
      <div className="page">
        <Spinner label="正在准备信封…" />
      </div>
    );
  }
  if (loadError) {
    return (
      <div className="page">
        <ErrorNotice error={loadError} onRetry={() => window.location.reload()} />
      </div>
    );
  }
  if (!envId) return null;

  const steps: { key: Step; label: string; num: string }[] = [
    { key: "docs", label: t("builder.step.docs", {}, "文档"), num: "01" },
    { key: "recipients", label: t("builder.step.recipients", {}, "收件人"), num: "02" },
    { key: "fields", label: t("builder.step.fields", {}, "字段"), num: "03" },
    { key: "review", label: t("builder.step.review", {}, "检查并发送"), num: "04" },
  ];
  const saveLabel =
    saveState === "saved"
      ? t("builder.save.saved", {}, "已自动保存")
      : saveState === "saving"
        ? t("builder.save.saving", {}, "保存中…")
        : saveState === "error"
          ? t("builder.save.error", {}, "保存失败，请重试")
          : "待补全信息后保存";

  const docsTotal = docs.length;
  const fieldCount = fields.length;
  const currentPageTotal = currentDoc?.page_count || 1;
  const currentValidationSig = validationSignature(meta, docs, recipients, fields);
  const visibleGateIssues = fieldGateIssues.length > 0 && fieldGateSig === currentValidationSig ? fieldGateIssues : [];
  const visibleReviewErrors = reviewErrors.length > 0 && reviewSig === currentValidationSig ? reviewErrors : [];
  const visibleReviewWarnings = reviewWarnings.length > 0 && reviewSig === currentValidationSig ? reviewWarnings : [];

  return (
    <div className="builder-page">
      <header className="builder-topbar">
        <div className="builder-top-left">
          <button type="button" className="icon-btn" onClick={() => void leave()} aria-label={t("builder.back", {}, "返回列表")}>
            <ArrowLeft size={19} />
          </button>
          <input
            className="title-input"
            value={meta.title}
            onChange={(e) => updateMeta({ title: e.target.value.slice(0, 150) })}
            onBlur={() => {
              const trimmed = meta.title.trim();
              if (trimmed !== meta.title) updateMeta({ title: trimmed });
            }}
            placeholder="请输入信封名称"
            aria-label="信封标题"
            maxLength={150}
          />
          <span className={cx("save-pill", saveState)}>
            {saveState === "saving" ? <LoaderCircle size={13} className="spin" /> : saveState === "saved" ? <Check size={13} /> : <Info size={13} />}
            {saveLabel}
          </span>
        </div>
        <nav className="builder-steps" aria-label="创建步骤">
          {steps.map((s) => (
            <button
              key={s.key}
              type="button"
              className={cx("step-btn", step === s.key && "is-active", (s.key === "review" && (visibleReviewErrors.length > 0 || sendStateHasError(visibleReviewErrors))) && "has-issue")}
              onClick={() => {
                if (s.key === "review") goReview();
                else setStep(s.key);
              }}
            >
              <span className="step-num">{s.num}</span>
              <span>{s.label}</span>
            </button>
          ))}
        </nav>
        <div className="builder-top-right">
          {step !== "review" ? (
            <Button variant="primary" icon={<Send size={15} />} onClick={goReview}>
              {t("builder.send", {}, "检查并发送")}
            </Button>
          ) : (
            <span className="builder-review-hint">{docsTotal} 文档 · {recipients.length} 参与方 · {fieldCount} 字段</span>
          )}
        </div>
      </header>

      {saveState === "error" && saveError ? (
        <div className="builder-alert">
          {saveError instanceof ApiError && saveError.code === "version_conflict" ? (
            <div className="notice notice-error" role="alert">
              <AlertTriangle size={18} />
              <div>
                <strong>草稿已在其他页面更新</strong>
                <p>请刷新加载最新草稿后再继续编辑；当前未保存的修改不会保留。</p>
                <Button variant="outline" size="sm" onClick={() => window.location.reload()}>刷新最新草稿</Button>
              </div>
            </div>
          ) : (
            <ErrorNotice error={saveError} onRetry={() => void flushSave()} />
          )}
        </div>
      ) : null}

      {step === "fields" && visibleGateIssues.length ? (
        <div className="builder-alert">
          <div className="notice notice-error" role="alert">
            <AlertTriangle size={18} />
            <div>
              <strong>{t("builder.fields.fieldsRequired", {}, "请先完成每位参与方的字段配置后再继续。")}</strong>
              <ul>
                {visibleGateIssues.map((issue) => (
                  <li key={`${issue.recipientId}-${issue.role}`}>{issue.message}</li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      ) : null}

      {step === "docs" ? (
        <div className="builder-grid docs-layout">
          <aside className="builder-panel">
            <div className="panel-heading">
              <div className="eyebrow">DOCUMENTS</div>
              <h2>{t("builder.docs.title", {}, "上传与编排文档")}</h2>
              <p>{t("builder.docs.help", {}, feature("documentConversion") ? "支持 PDF、DOCX、PNG、JPG、WEBP；非 PDF 会自动转换为 PDF。发送后文档内容将冻结。" : "仅支持 PDF。上传后可调整顺序；发送后文档内容将冻结。")}</p>
            </div>
            {feature("pdfUpload") ? (
              <div
                className={cx("dropzone", uploading && "is-busy")}
                onClick={() => !uploading && fileInputRef.current?.click()}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  if (!uploading) void uploadFiles(e.dataTransfer.files);
                }}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => e.key === "Enter" && !uploading && fileInputRef.current?.click()}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept={feature("documentConversion") ? ".pdf,.docx,.png,.jpg,.jpeg,.webp" : "application/pdf,.pdf"}
                  multiple
                  hidden
                  onChange={(e) => e.target.files && void uploadFiles(e.target.files)}
                />
                {uploading ? <LoaderCircle className="spin" size={24} /> : <UploadCloud size={24} />}
                <strong>{uploading ? t("builder.uploading", {}, "上传中…") : t("builder.docs.drop", {}, feature("documentConversion") ? "将 PDF / DOCX / 图片拖到这里，或点击选择" : "将 PDF 拖到这里，或点击选择")}</strong>
                <span>{feature("documentConversion") ? `${t("builder.conversionFormats", {}, "支持 PDF、DOCX、PNG、JPG、WEBP")} · ` : ""}{t("builder.docs.hint", { maxMb: config.params.maxUploadMb, maxDocs: config.params.maxDocuments }, `单份不超过 ${config.params.maxUploadMb} MB，最多 ${config.params.maxDocuments} 份`)}</span>
              </div>
            ) : (
              <p className="muted">上传 PDF 功能当前已关闭。</p>
            )}
            {uploadError ? <div className="inline-error">{uploadError}</div> : null}
            <div className="doc-list">
              {docs.length === 0 ? (
                <p className="muted small">{t("builder.docs.emptyDesc", {}, "上传合同或确认书的 PDF，开始准备这份信封。")}</p>
              ) : (
                docs.map((d, idx) => (
                  <div
                    key={d.id}
                    className={cx("doc-item", currentDocId === d.id && "is-active")}
                    onClick={() => {
                      setCurrentDocId(d.id);
                      setDocPage(1);
                      setSelectedFieldId(null);
                      setArmedType(null);
                    }}
                  >
                    <div className="doc-index">{String(idx + 1).padStart(2, "0")}</div>
                    <FileText size={17} />
                    <div className="doc-item-text">
                      <strong title={d.display_name}>{d.display_name}</strong>
                      {d.conversion_status === "converting" ? (
                        <span className="doc-conv is-converting"><LoaderCircle className="spin" size={12} /> {t("builder.conversionPending", {}, "正在转换为 PDF…")}</span>
                      ) : d.conversion_status === "failed" ? (
                        <span className="doc-conv is-failed">{t("builder.conversionFailed", {}, "转换失败")}{d.conversion_error ? ` · ${d.conversion_error}` : ""}</span>
                      ) : (
                        <span>{d.page_count} 页 · {formatBytes(d.size_bytes)}</span>
                      )}
                    </div>
                    <div className="doc-item-actions" onClick={(e) => e.stopPropagation()}>
                      {d.conversion_status === "failed" ? (
                        <button type="button" className="mini-icon-btn" title={t("builder.conversionRetry", {}, "重试转换")} aria-label={t("builder.conversionRetry", {}, "重试转换")} onClick={() => void retryConversion(d.id)}><RefreshCw size={13} /></button>
                      ) : null}
                      <button type="button" className="mini-icon-btn" disabled={idx === 0} onClick={() => void moveDoc(idx, -1)} aria-label="上移"><ArrowUp size={13} /></button>
                      <button type="button" className="mini-icon-btn" disabled={idx === docs.length - 1} onClick={() => void moveDoc(idx, 1)} aria-label="下移"><ArrowDown size={13} /></button>
                      <button type="button" className="mini-icon-btn danger" onClick={() => void deleteDoc(d.id)} aria-label="删除文档"><Trash2 size={13} /></button>
                    </div>
                  </div>
                ))
              )}
            </div>
            {feature("readingAttachments") ? (
              <div className="reading-attachments-block">
                <div className="panel-heading compact">
                  <div className="eyebrow">READING MATERIAL</div>
                  <h3>{t("builder.reading.title", {}, "阅读附件（无需签字）")}</h3>
                  <p className="small muted">{t("builder.reading.help", {}, "上传供各签署人在签署时打开阅读的参考资料；无需放置字段，也不要求签字。")}</p>
                </div>
                <div className="reading-upload-row">
                  <input
                    ref={readingInputRef}
                    type="file"
                    hidden
                    multiple
                    accept=".pdf,.docx,.png,.jpg,.jpeg,.webp,.txt"
                    onChange={(e) => e.target.files && void uploadReadingFiles(e.target.files)}
                  />
                  <Button
                    variant="outline"
                    size="sm"
                    icon={<UploadCloud size={14} />}
                    loading={readingUploading}
                    disabled={readingAttachments.length >= (Number(config.params.maxReadingAttachments) || 10)}
                    onClick={() => readingInputRef.current?.click()}
                  >
                    {t("builder.reading.upload", {}, "上传阅读附件")}
                  </Button>
                  <span className="fine-print">{readingAttachments.length}/{Number(config.params.maxReadingAttachments) || 10} · ≤ {Number(config.params.maxReadingAttachmentMb) || 10}MB</span>
                </div>
                {readingError ? <div className="inline-error">{readingError}</div> : null}
                {readingAttachments.length ? (
                  <div className="reading-attachment-list">
                    {readingAttachments.map((a) => (
                      <div key={a.id} className="reading-attachment-item">
                        <FileText size={15} />
                        <div className="reading-attachment-text">
                          <strong title={a.original_name}>{a.original_name}</strong>
                          <span>{formatBytes(a.size_bytes)} · 仅供阅读，无需签署</span>
                        </div>
                        <button type="button" className="mini-icon-btn danger" title={t("builder.reading.delete", {}, "删除")} aria-label={`删除阅读附件 ${a.original_name}`} onClick={() => void deleteReadingAttachment(a.id)}>
                          <Trash2 size={13} />
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="fine-print">{t("builder.reading.empty", {}, "尚未上传阅读附件。")}</p>
                )}
              </div>
            ) : null}
          </aside>

          <section className="builder-stage">
            {currentDoc && (currentDoc.conversion_status ?? "ready") !== "ready" ? (
              <div className="doc-convert-state">
                {currentDoc.conversion_status === "failed" ? <X size={30} /> : <LoaderCircle className="spin" size={30} />}
                <strong>{currentDoc.conversion_status === "failed" ? t("builder.conversionFailed", {}, "转换失败") : t("builder.conversionPending", {}, "正在转换为 PDF…")}</strong>
                <p>{currentDoc.source_filename || currentDoc.display_name}</p>
                {currentDoc.conversion_error ? <p className="inline-error">{currentDoc.conversion_error}</p> : null}
                {currentDoc.conversion_status === "failed" ? (
                  <Button variant="outline" icon={<RefreshCw size={15} />} onClick={() => void retryConversion(currentDoc.id)}>{t("builder.conversionRetry", {}, "重试转换")}</Button>
                ) : null}
              </div>
            ) : currentDoc ? (
              <>
                <div className="stage-toolbar">
                  <div className="stage-page-nav">
                    <button type="button" className="icon-btn" disabled={docPage <= 1} onClick={() => setDocPage((p) => Math.max(1, p - 1))} aria-label="上一页"><ChevronLeft size={17} /></button>
                    <span>第 {docPage} / {currentDoc.page_count} 页</span>
                    <button type="button" className="icon-btn" disabled={docPage >= currentDoc.page_count} onClick={() => setDocPage((p) => Math.min(currentDoc.page_count, p + 1))} aria-label="下一页"><ChevronRight size={17} /></button>
                  </div>
                  <span className="stage-doc-name">{currentDoc.display_name}</span>
                </div>
                <div className="stage-scroll">
                  <PdfCanvas
                    key={currentDoc.id}
                    fileUrl={`/api/v1/envelopes/${envId}/documents/${currentDoc.id}/file`}
                    page={docPage}
                    zoom={1}
                    onDocument={(n) => {
                      if (docPage > n) setDocPage(1);
                    }}
                  />
                </div>
              </>
            ) : (
              <EmptyState seal={<FileText size={38} />} title={t("builder.docs.empty", {}, "还没有文档")} desc={t("builder.docs.emptyDesc", {}, "上传合同或确认书的 PDF，开始准备这份信封。")} />
            )}
          </section>

          <aside className="builder-panel">
            <div className="panel-heading">
              <div className="eyebrow">ENVELOPE</div>
              <h2>{t("builder.docs.settings", {}, "信封信息")}</h2>
            </div>
            <div className="form-stack">
              <Field label={t("builder.docs.subject", {}, "邮件主题")} error={meta.email_subject.length === 0 ? "发送前需要填写邮件主题" : undefined}>
                <Input value={meta.email_subject} onChange={(e) => updateMeta({ email_subject: e.target.value.slice(0, 150) })} placeholder={t("builder.docs.subjectPlaceholder", {}, "例如：请签署《合作协议》")} maxLength={150} />
              </Field>
              <Field label={t("builder.docs.message", {}, "给收件人的话")}>
                <Textarea rows={4} value={meta.email_message} onChange={(e) => updateMeta({ email_message: e.target.value.slice(0, 2000) })} placeholder={t("builder.docs.messagePlaceholder", {}, "简短说明背景，以及希望对方何时完成。")} maxLength={2000} />
              </Field>
              <div className="form-grid two">
                <Field label={t("builder.docs.expires", {}, "有效天数")} hint={t("builder.docs.expiresHelp", {}, "自发送起计算，到期未完成将自动终止。")} error={meta.expire_days < 1 || meta.expire_days > 999 ? "需在 1–999 之间" : undefined}>
                  <Input type="number" min={1} max={999} value={meta.expire_days} onChange={(e) => updateMeta({ expire_days: Number(e.target.value) || 0 })} />
                </Field>
                <div className="field">
                  <span className="field-label">{t("builder.docs.reminder", {}, "自动提醒")}</span>
                  <div className="toggle-line">
                    <Toggle checked={meta.reminder_enabled} onChange={(v) => updateMeta({ reminder_enabled: v })} disabled={!feature("autoReminders")} label={t("builder.docs.reminder", {}, "自动提醒")} />
                    <span>{meta.reminder_enabled ? "开启" : "关闭"}</span>
                  </div>
                  <span className="field-hint">{t("builder.docs.reminderHelp", {}, "仅提醒当前轮次尚未完成的人。")}</span>
                </div>
              </div>
              {meta.reminder_enabled ? (
                <div className="form-grid three">
                  <Field label={t("builder.docs.reminderFirst", {}, "首次提醒（天后）")} error={meta.first_reminder_days >= meta.expire_days ? "需小于有效天数" : undefined}>
                    <Input type="number" min={1} max={999} value={meta.first_reminder_days} onChange={(e) => updateMeta({ first_reminder_days: Number(e.target.value) || 0 })} />
                  </Field>
                  <Field label={t("builder.docs.reminderInterval", {}, "提醒间隔（天）")} hint="0 表示仅提醒一次">
                    <Input type="number" min={0} max={999} value={meta.reminder_interval_days} onChange={(e) => updateMeta({ reminder_interval_days: Number(e.target.value) || 0 })} />
                  </Field>
                  <Field label={t("builder.docs.reminderMax", {}, "最多提醒次数")}>
                    <Input type="number" min={1} max={999} value={meta.max_reminders} onChange={(e) => updateMeta({ max_reminders: Number(e.target.value) || 1 })} />
                  </Field>
                </div>
              ) : null}
            </div>
            <div className="builder-panel-foot">
              <Button variant="primary" onClick={() => setStep("recipients")}>下一步：{t("builder.step.recipients", {}, "收件人")} <ChevronRight size={15} /></Button>
            </div>
          </aside>
        </div>
      ) : null}

      {step === "recipients" ? (
        <div className="builder-grid recipients-layout">
          <aside className="builder-panel">
            <div className="panel-heading">
              <div className="eyebrow">ROUTING</div>
              <h2>{t("builder.recipients.title", {}, "安排参与方")}</h2>
              <p>{t("builder.recipients.help", {}, "相同顺序号并行处理；前一组全部完成后，下一组才会收到邀请。")}</p>
            </div>
            <div className="routing-rail">
              {Array.from(new Map(recipients.map((r) => [Number(r.routing_order) || 1, [] as LocalRecipient[]])).entries())
                .sort((a, b) => a[0] - b[0])
                .map(([order]) => {
                  const group = recipients.filter((r) => (Number(r.routing_order) || 1) === order);
                  return (
                    <div key={order} className="route-group">
                      <div className="route-order">第 {order} 组</div>
                      <div className="route-members">
                        {group.map((r) => (
                          <div key={r.id} className="route-member">
                            <span className={`avatar sm role-${r.role}`}>{r.name.slice(0, 1) || "?"}</span>
                            <div>
                              <strong>{r.name || "未命名"}</strong>
                              <span>{config.dataMappings.roles?.[r.role] || r.role} · {r.auth_method === "none" ? "无需验证" : config.dataMappings.authMethods?.[r.auth_method] || r.auth_method}</span>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })}
              {!recipients.length ? <p className="muted small">添加参与方后，这里会展示路由顺序。</p> : null}
            </div>
            <Button variant="outline" icon={<Plus size={15} />} onClick={() => addRecipient("signer")}>
              {t("builder.recipients.add", {}, "添加收件人")}
            </Button>
            <div className="role-add-row">
              {roleOptions.map((ro) => (
                <button key={ro.value} type="button" className="chip-btn" onClick={() => addRecipient(ro.value as any)}>+ {ro.label}</button>
              ))}
            </div>
          </aside>

          <section className="recipients-main">
            {recipients.length === 0 ? (
              <EmptyState
                seal={<Users size={38} />}
                title={t("builder.recipients.empty", {}, "还没有收件人")}
                desc={t("builder.recipients.emptyDesc", {}, "至少添加一位签署人，才能发送这份信封。")}
                action={<Button variant="primary" icon={<Plus size={15} />} onClick={() => addRecipient("signer")}>{t("builder.recipients.add", {}, "添加收件人")}</Button>}
              />
            ) : (
              <div className="recipient-cards">
                {recipients.map((r, idx) => {
                  const errs = recipientErrors[r.id] || {};
                  return (
                    <article key={r.id} className={cx("recipient-card", Object.keys(errs).length > 0 && "has-error")}>
                      <div className="recipient-card-head">
                        <div className="recipient-index">{String(idx + 1).padStart(2, "0")}</div>
                        <div className="recipient-card-title">
                          <strong>{r.name || "未命名参与方"}</strong>
                          <span>{config.dataMappings.roles?.[r.role] || r.role} · 第 {r.routing_order || 1} 组</span>
                        </div>
                        <button type="button" className="icon-btn danger" onClick={() => removeRecipient(r.id)} aria-label={t("builder.recipients.remove", {}, "移除")} title={t("builder.recipients.remove", {}, "移除")}>
                          <Trash2 size={16} />
                        </button>
                      </div>
                      <div className="form-grid two">
                        <Field label={t("builder.recipients.name", {}, "姓名")} error={errs.name}>
                          <Input value={r.name} onChange={(e) => patchRecipient(r.id, { name: e.target.value.slice(0, 60) })} placeholder={t("builder.recipients.namePlaceholder", {}, "例如：林清和")} maxLength={60} />
                        </Field>
                        <Field label={t("builder.recipients.email", {}, "邮箱")} error={errs.email}>
                          <Input type="email" value={r.email} onChange={(e) => patchRecipient(r.id, { email: e.target.value.slice(0, 254) })} placeholder={t("builder.recipients.emailPlaceholder", {}, "name@example.com")} maxLength={254} />
                        </Field>
                      </div>
                      <div className="form-grid three">
                        <Field label={t("builder.recipients.role", {}, "角色")}>
                          <Select value={r.role} onChange={(e) => patchRecipient(r.id, { role: e.target.value as LocalRecipient["role"] })}>
                            {roleOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                            {!roleOptions.some((o) => o.value === r.role) ? <option value={r.role}>{config.dataMappings.roles?.[r.role] || r.role}</option> : null}
                          </Select>
                        </Field>
                        <Field label={t("builder.recipients.order", {}, "顺序")} error={errs.routing_order}>
                          <Input type="number" min={1} max={999} value={r.routing_order} onChange={(e) => patchRecipient(r.id, { routing_order: Number(e.target.value) || 1 })} />
                        </Field>
                        <Field label={t("builder.recipients.auth", {}, "访问验证")}>
                          <Select value={r.auth_method} onChange={(e) => patchRecipient(r.id, { auth_method: e.target.value, access_code: e.target.value === "access_code" ? r.access_code : undefined })}>
                            {authMethods.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
                          </Select>
                        </Field>
                      </div>
                      {r.auth_method === "access_code" ? (
                        <Field
                          label={t("builder.recipients.accessCode", {}, "访问码（6–12 位字母数字）")}
                          error={errs.access_code}
                          hint={r.has_access_code && !r.access_code ? "已设置访问码；重新输入可更改，明文不会回显。" : "请通过电话或另一渠道告知收件人；发送后仅展示一次。"}
                        >
                          <Input
                            value={r.access_code || ""}
                            onChange={(e) => patchRecipient(r.id, { access_code: e.target.value.replace(/[^A-Za-z0-9]/g, "").slice(0, 12) })}
                            placeholder={r.has_access_code ? "已设置（重新输入可更改）" : t("builder.recipients.accessCodePlaceholder", {}, "保存后不可查看明文")}
                            autoComplete="off"
                            maxLength={12}
                          />
                        </Field>
                      ) : null}
                    </article>
                  );
                })}
              </div>
            )}
            <div className="builder-step-nav">
              <Button variant="outline" icon={<ChevronLeft size={15} />} onClick={() => setStep("docs")}>{t("builder.step.docs", {}, "文档")}</Button>
              <Button variant="primary" onClick={() => setStep("fields")}>{t("builder.step.fields", {}, "字段")} <ChevronRight size={15} /></Button>
            </div>
          </section>
        </div>
      ) : null}

      {step === "fields" ? (
        <div className="builder-grid fields-layout">
          <aside className="builder-panel fields-palette">
            <div className="panel-heading compact">
              <div className="eyebrow">FIELDS</div>
              <h2>{t("builder.fields.palette", {}, "字段")}</h2>
              <p>{t("builder.fields.help", {}, "从左侧拖拽字段到纸面指定位置，或点击字段后点纸面放置；已放置字段可拖动定位、拖动右下角缩放、修改属性或删除。")}</p>
            </div>
            <Field label={t("builder.fields.recipient", {}, "正在为谁放置")}>
              <Select
                value={effectiveRecipient?.id || ""}
                onChange={(e) => {
                  setSelectedRecipientId(e.target.value);
                  setSelectedFieldId(null);
                }}
              >
                {!effectiveRecipient ? <option value="">—</option> : null}
                {recipients.filter((r) => !NON_ACTION_ROLES.has(r.role)).map((r) => (
                  <option key={r.id} value={r.id}>{(r.name || "未命名") + " · " + (config.dataMappings.roles?.[r.role] || r.role)}</option>
                ))}
              </Select>
            </Field>
            {actionRecipients.length ? (
              <div className="party-legend" aria-label="签署方颜色图例">
                {actionRecipients.map((r) => {
                  const c = partyColors.get(r.id) || PARTY_COLORS[0];
                  const active = effectiveRecipient?.id === r.id;
                  return (
                    <button
                      key={r.id}
                      type="button"
                      className={cx("party-chip", active && "is-active")}
                      style={{ "--party-color": c, "--party-bg": hexAlpha(c, 0.1), "--party-ring": hexAlpha(c, 0.35) } as React.CSSProperties}
                      onClick={() => { setSelectedRecipientId(r.id); setSelectedFieldId(null); }}
                      title={`选择 ${r.name || "未命名"}`}
                    >
                      <span className="party-dot" style={{ background: c }} />
                      <span>{r.name || "未命名"}</span>
                      <small>{config.dataMappings.roles?.[r.role] || r.role}</small>
                    </button>
                  );
                })}
              </div>
            ) : null}
            {!effectiveRecipient ? (
              <div className="palette-warning">
                {t("builder.fields.noRecipient", {}, "请先添加收件人")}
                <button type="button" className="link-btn" onClick={() => setStep("recipients")}>去添加</button>
              </div>
            ) : null}
            <div className="palette-grid">
              {availableFieldTypes.map(({ type, def }) => {
                const disabled = !effectiveRecipient || Object.keys(recipientErrors).length > 0 || !currentDoc || (currentDoc.conversion_status ?? "ready") !== "ready";
                return (
                  <button
                    key={type}
                    type="button"
                    draggable={!disabled}
                    data-field-type={type}
                    className={cx("palette-btn", armedType === type && "is-armed")}
                    disabled={disabled}
                    onDragStart={(e) => {
                      if (disabled) return;
                      dragTypeRef.current = type;
                      e.dataTransfer.setData("application/x-qiyin-field", type);
                      e.dataTransfer.setData("text/plain", type);
                      e.dataTransfer.effectAllowed = "copy";
                      setArmedType(null);
                      setPreviewMode(false);
                    }}
                    onDragEnd={() => { dragTypeRef.current = null; }}
                    onClick={() => {
                      setArmedType(type === armedType ? null : type);
                      setPreviewMode(false);
                    }}
                  >
                    <span className="palette-mark">{def.label.slice(0, 1)}</span>
                    <span className="palette-text">
                      <strong>{def.label}</strong>
                      <small>{def.description}</small>
                    </span>
                  </button>
                );
              })}
            </div>
            {armedType ? (
              <div className="armed-hint">
                <Info size={14} /> 点击纸面放置「{config.fieldDefinitions[armedType]?.label || armedType}」
              </div>
            ) : null}
          </aside>

          <section className="builder-stage fields-stage">
            {currentDoc && (currentDoc.conversion_status ?? "ready") !== "ready" ? (
              <div className="doc-convert-state">
                {currentDoc.conversion_status === "failed" ? <X size={30} /> : <LoaderCircle className="spin" size={30} />}
                <strong>{currentDoc.conversion_status === "failed" ? t("builder.conversionFailed", {}, "转换失败") : t("builder.conversionPending", {}, "正在转换为 PDF…")}</strong>
                <p>{currentDoc.source_filename || currentDoc.display_name}</p>
                {currentDoc.conversion_status === "failed" ? (
                  <Button variant="outline" icon={<RefreshCw size={15} />} onClick={() => void retryConversion(currentDoc.id)}>{t("builder.conversionRetry", {}, "重试转换")}</Button>
                ) : null}
              </div>
            ) : currentDoc ? (
              <>
                <div className="stage-toolbar">
                  <div className="stage-page-nav">
                    <button type="button" className="icon-btn" disabled={docPage <= 1} onClick={() => setDocPage((p) => Math.max(1, p - 1))} aria-label="上一页"><ChevronLeft size={17} /></button>
                    <span>第 {docPage} / {currentDoc.page_count} 页</span>
                    <button type="button" className="icon-btn" disabled={docPage >= currentDoc.page_count} onClick={() => setDocPage((p) => Math.min(currentDoc.page_count, p + 1))} aria-label="下一页"><ChevronRight size={17} /></button>
                  </div>
                  <div className="stage-tools">
                    <Select
                      className="doc-switch"
                      value={currentDoc.id}
                      onChange={(e) => {
                        setCurrentDocId(e.target.value);
                        setDocPage(1);
                        setSelectedFieldId(null);
                        setArmedType(null);
                      }}
                      aria-label={t("builder.fields.document", {}, "文档")}
                    >
                      {docs.map((d, i) => <option key={d.id} value={d.id}>{i + 1}. {d.display_name}</option>)}
                    </Select>
                    <button type="button" className="icon-btn" onClick={() => setZoom((z) => Math.max(0.6, Number((z - 0.1).toFixed(2))))} aria-label="缩小">−</button>
                    <span className="zoom-label">{Math.round(zoom * 100)}%</span>
                    <button type="button" className="icon-btn" onClick={() => setZoom((z) => Math.min(1.8, Number((z + 0.1).toFixed(2))))} aria-label="放大">+</button>
                    <button type="button" className={cx("btn btn-outline btn-sm", previewMode && "is-on")} onClick={() => { setPreviewMode((v) => !v); setArmedType(null); }}>
                      <Eye size={14} /> {t("builder.preview", {}, "预览")}
                    </button>
                  </div>
                </div>
                <div className="stage-scroll">
                  <PdfCanvas
                    key={currentDoc.id}
                    fileUrl={`/api/v1/envelopes/${envId}/documents/${currentDoc.id}/file`}
                    page={docPage}
                    zoom={zoom}
                    onDocument={(n) => { if (docPage > n) setDocPage(1); }}
                    overlay={
                      <div
                        ref={layerRef}
                        className={cx("field-layer", (armedType || dragTypeRef.current) && "is-armed", previewMode && "is-preview")}
                        onClick={onLayerClick}
                        onDragOver={(e) => {
                          if (previewMode) return;
                          if (dragTypeRef.current || e.dataTransfer.types.includes("application/x-qiyin-field")) {
                            e.preventDefault();
                            e.dataTransfer.dropEffect = "copy";
                          }
                        }}
                        onDrop={(e) => {
                          if (previewMode) return;
                          const type = e.dataTransfer.getData("application/x-qiyin-field") || dragTypeRef.current;
                          dragTypeRef.current = null;
                          if (!type) return;
                          e.preventDefault();
                          e.stopPropagation();
                          if (!effectiveRecipient) {
                            push(t("builder.fields.noRecipient", {}, "请先添加收件人"), "info");
                            return;
                          }
                          const el = layerRef.current;
                          if (!el) return;
                          const rect = el.getBoundingClientRect();
                          const nx = clamp((e.clientX - rect.left) / rect.width, 0, 1);
                          const ny = clamp((e.clientY - rect.top) / rect.height, 0, 1);
                          addFieldAt(type, nx, ny);
                          setArmedType(null);
                        }}
                      >
                        {pageFields.map((f) => {
                          const selected = selectedFieldId === f.id && !previewMode;
                          const def = config.fieldDefinitions[f.type];
                          const ownerRec = recipients.find((r) => r.id === f.recipient_id);
                          const partyColor = partyColors.get(f.recipient_id) || PARTY_COLORS[0];
                          return (
                            <div
                              key={f.id}
                              data-party={f.recipient_id}
                              className={cx("field-box", `ftype-${f.type}`, selected && "is-selected", previewMode && "is-preview", f.required && "is-required")}
                              style={{
                                left: `${f.x * 100}%`,
                                top: `${f.y * 100}%`,
                                width: `${f.width * 100}%`,
                                height: `${f.height * 100}%`,
                                "--party-color": partyColor,
                                "--party-bg": hexAlpha(partyColor, 0.08),
                                "--party-bg-hover": hexAlpha(partyColor, 0.16),
                                "--party-ring": hexAlpha(partyColor, 0.35),
                              } as React.CSSProperties}
                              title={`${ownerRec?.name || "未命名"} · ${f.label}${f.required ? "（必填）" : ""}`}
                              onClick={(e) => {
                                if (armedType) return;
                                e.stopPropagation();
                                if (!previewMode) setSelectedFieldId(f.id || null);
                              }}
                              onPointerDown={(e) => {
                                if (armedType) return;
                                if (!previewMode) startFieldDrag(e, f, "move");
                              }}
                            >
                              <span className="field-box-label">
                                <span className="field-party-dot" style={{ background: partyColor }} />
                                {ownerRec?.name || "未命名"} · {def?.label || f.type}{f.required ? " *" : ""}
                              </span>
                              {selected ? (
                                <span
                                  className="field-resize"
                                  onPointerDown={(e) => startFieldDrag(e, f, "resize")}
                                  aria-hidden="true"
                                />
                              ) : null}
                            </div>
                          );
                        })}
                        {pageFields.length === 0 && currentDoc ? (
                          <div className="field-empty-hint">{previewMode ? "预览模式" : t("builder.fields.emptyPage", {}, "这份文档当前页还没有字段")}</div>
                        ) : null}
                      </div>
                    }
                  />
                </div>
              </>
            ) : (
              <EmptyState title={t("builder.docs.empty", {}, "还没有文档")} desc="请先上传 PDF 文档。" action={<Button variant="outline" onClick={() => setStep("docs")}>上传文档</Button>} />
            )}
          </section>

          <aside className="builder-panel props-panel">
            <div className="panel-heading compact">
              <div className="eyebrow">INSPECTOR</div>
              <h2>{t("builder.fields.props", {}, "字段属性")}</h2>
            </div>
            {!selectedField ? (
              <div className="props-empty">
                <div className="props-empty-icon"><GripVertical size={18} /></div>
                <strong>{t("builder.fields.noSelection", {}, "未选中字段")}</strong>
                <p>{previewMode ? "预览模式仅展示字段位置，不显示属性。" : t("builder.fields.noSelectionHelp", {}, "在纸面上点击一个字段，或从左侧面板添加新字段。")}</p>
              </div>
            ) : (
              <div className="form-stack props-form">
                <div className="props-type-line">
                  <span className="props-type-chip">{config.fieldDefinitions[selectedField.type]?.label || selectedField.type}</span>
                  <span className="muted small">第 {selectedField.page_number} 页 · {Math.round(selectedField.width * 100)}% × {Math.round(selectedField.height * 100)}%</span>
                </div>
                <Field label={t("builder.fields.label", {}, "字段标签")}>
                  <Input value={selectedField.label} onChange={(e) => patchField({ label: e.target.value.slice(0, 60) })} maxLength={60} />
                </Field>
                {selectedField.type === "date" ? (
                  <Field
                    label={t("builder.fields.dateFormat", {}, "日期格式")}
                    hint={t("builder.fields.dateFormatHint", {}, "默认完整 UTC 时间（含年、月、日、时、分、秒）；填写时按签署时区或 UTC 自动生成。")}
                  >
                    <Select value={selectedField.date_format || DEFAULT_DATE_FORMAT} onChange={(e) => patchField({ date_format: e.target.value })}>
                      {DATE_FORMAT_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>{o.label}（{o.value}）</option>
                      ))}
                    </Select>
                  </Field>
                ) : null}
                {selectedField.type === "signature" ? (
                  <Field
                    label={t("builder.fields.signatureStyle", {}, "签名样式")}
                    hint={t("builder.fields.signatureStyleHint", {}, "普通样式含 ElectronicSigned by、签名、邮箱与 ID；详细样式增加签名者名称、签名原因、签名时间。")}
                  >
                    <Select
                      value={selectedField.signature_style || DEFAULT_SIGNATURE_STYLE}
                      onChange={(e) => {
                        const next = e.target.value;
                        if (next === "detailed") {
                          const targetH = clamp(Math.max(selectedField.height, selectedField.width * 0.5), 0.02, Math.max(0.02, 1 - selectedField.y));
                          patchField({ signature_style: next, height: Number(targetH.toFixed(4)) });
                        } else {
                          patchField({ signature_style: next });
                        }
                      }}
                    >
                      {SIGNATURE_STYLE_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>{o.label}</option>
                      ))}
                    </Select>
                  </Field>
                ) : null}
                {["text", "email", "number", "dropdown", "radio", "checkbox"].includes(selectedField.type) ? (
                  <Field label={t("builder.fields.placeholder", {}, "输入提示")} optional>
                    <Input value={selectedField.placeholder || ""} onChange={(e) => patchField({ placeholder: e.target.value.slice(0, 80) })} maxLength={80} />
                  </Field>
                ) : null}
                {!["signature", "initial", "date", "checkbox", "radio", "dropdown"].includes(selectedField.type) ? (
                  <Field label={t("builder.fields.defaultValue", {}, "预填值")} optional>
                    <Input value={selectedField.default_value || ""} onChange={(e) => patchField({ default_value: e.target.value || null })} />
                  </Field>
                ) : null}
                <div className="checks-row">
                  <label className={cx("check-line", LOCKED_REQUIRED.has(selectedField.type) && "is-disabled")}>
                    <input
                      type="checkbox"
                      checked={selectedField.required}
                      disabled={LOCKED_REQUIRED.has(selectedField.type)}
                      onChange={(e) => patchField({ required: e.target.checked })}
                    />
                    <span>{t("builder.fields.required", {}, "必填")}{LOCKED_REQUIRED.has(selectedField.type) ? "（强制）" : ""}</span>
                  </label>
                  <label className={cx("check-line", LOCKED_NOT_READONLY.has(selectedField.type) && "is-disabled")}>
                    <input
                      type="checkbox"
                      checked={selectedField.readonly}
                      disabled={LOCKED_NOT_READONLY.has(selectedField.type) || selectedField.type === "signature"}
                      onChange={(e) => patchField({ readonly: e.target.checked })}
                    />
                    <span>{t("builder.fields.readonly", {}, "只读 / 预填")}</span>
                  </label>
                </div>
                {selectedField.type === "radio" || selectedField.type === "dropdown" || selectedField.type === "checkbox" ? (
                  <Field label={t("builder.fields.options", {}, "选项")} hint={t("builder.fields.optionsHelp", {}, "每行一个选项；至少保留一项。")}>
                    <Textarea
                      rows={selectedField.type === "checkbox" ? 2 : 4}
                      value={(selectedField.options || []).join("\n")}
                      onChange={(e) => patchField({ options: e.target.value.split("\n").map((s) => s.trim()).filter(Boolean).slice(0, 50) })}
                    />
                  </Field>
                ) : null}
                {["text", "email", "number"].includes(selectedField.type) ? (
                  <div className="props-validation">
                    <div className="props-subhead">{t("builder.fields.validation", {}, "校验规则")}</div>
                    <div className="form-grid two">
                      <Field label={t("builder.fields.maxLength", {}, "最大长度")}>
                        <Input
                          type="number"
                          min={0}
                          max={2000}
                          value={selectedField.validation?.maxLength ?? 0}
                          onChange={(e) => patchField({ validation: { ...selectedField.validation, maxLength: clamp(Number(e.target.value) || 0, 0, 2000) } })}
                        />
                      </Field>
                      {selectedField.type === "number" ? (
                        <>
                          <Field label={t("builder.fields.min", {}, "最小值")}>
                            <Input
                              type="number"
                              value={selectedField.validation?.min ?? ""}
                              onChange={(e) => patchField({ validation: { ...selectedField.validation, min: e.target.value === "" ? null : Number(e.target.value) } })}
                            />
                          </Field>
                          <Field label={t("builder.fields.max", {}, "最大值")}>
                            <Input
                              type="number"
                              value={selectedField.validation?.max ?? ""}
                              onChange={(e) => patchField({ validation: { ...selectedField.validation, max: e.target.value === "" ? null : Number(e.target.value) } })}
                            />
                          </Field>
                        </>
                      ) : (
                        <Field label={t("builder.fields.pattern", {}, "正则校验（可选）")} optional>
                          <Input
                            value={selectedField.validation?.pattern || ""}
                            onChange={(e) => patchField({ validation: { ...selectedField.validation, pattern: e.target.value.slice(0, 200) } })}
                            placeholder="例如：^[A-Z]{2}-\d{4}$"
                          />
                        </Field>
                      )}
                    </div>
                  </div>
                ) : null}
                <div className="props-actions">
                  <Button variant="danger" size="sm" icon={<Trash2 size={14} />} onClick={() => selectedField.id && removeField(selectedField.id)}>
                    {t("builder.fields.delete", {}, "删除字段")}
                  </Button>
                </div>
              </div>
            )}
            <div className="builder-panel-foot">
              <Button variant="outline" icon={<ChevronLeft size={15} />} onClick={() => setStep("recipients")}>{t("builder.step.recipients", {}, "收件人")}</Button>
              <Button variant="primary" onClick={goReview}>{t("builder.step.review", {}, "检查并发送")} <ChevronRight size={15} /></Button>
            </div>
          </aside>
        </div>
      ) : null}

      {step === "review" ? (
        <div className="review-layout">
          <section className="review-main">
            <div className="panel-heading">
              <div className="eyebrow">FINAL CHECK</div>
              <h2>{t("builder.review.title", {}, "发送前检查")}</h2>
              <p>{t("builder.review.help", {}, "确认文档、参与方、字段与路由都符合预期，发送后内容即被冻结。")}</p>
            </div>
            <div className={cx("review-status", visibleReviewErrors.length ? "has-error" : "is-ready")}>
              {visibleReviewErrors.length ? (
                <>
                  <div className="review-status-icon"><X size={20} /></div>
                  <div>
                    <strong>{t("builder.review.issues", {}, "需要先修正")}（{visibleReviewErrors.length}）</strong>
                    <ul className="issue-list">
                      {visibleReviewErrors.map((er, i) => (
                        <li key={i}>
                          <button type="button" className="link-btn" onClick={() => er.step && setStep(er.step)}>
                            {er.message}
                            {er.step ? " →" : ""}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                </>
              ) : (
                <>
                  <div className="review-status-icon"><Check size={20} /></div>
                  <div>
                    <strong>{t("builder.review.ready", {}, "可以发送")}</strong>
                    <p>{t("builder.review.noIssues", {}, "所有检查均已通过。")}</p>
                  </div>
                </>
              )}
            </div>
            {visibleReviewWarnings.length ? (
              <div className="notice notice-warn">
                <Info size={18} />
                <div>
                  <strong>{t("builder.review.warnings", {}, "提醒项（可选择仍然发送）")}</strong>
                  <ul>{visibleReviewWarnings.map((w, i) => <li key={i}>{w.message}</li>)}</ul>
                </div>
              </div>
            ) : (
              <p className="muted small">{t("builder.review.noWarnings", {}, "没有额外提醒。")}</p>
            )}

            <div className="review-cards">
              <div className="review-card">
                <div className="eyebrow">{t("builder.review.docs", {}, "文档")}</div>
                {docs.map((d, i) => (
                  <div className="review-doc-row" key={d.id}>
                    <span className="doc-index">{String(i + 1).padStart(2, "0")}</span>
                    <strong>{d.display_name}</strong>
                    <span>{d.page_count} 页 · {formatBytes(d.size_bytes)}</span>
                  </div>
                ))}
                {!docs.length ? <p className="muted">尚未上传文档</p> : null}
              </div>
              <div className="review-card">
                <div className="eyebrow">{t("builder.review.routing", {}, "路由与参与方")}</div>
                {Array.from(new Set(recipients.map((r) => Number(r.routing_order) || 1)))
                  .sort((a, b) => a - b)
                  .map((order) => (
                    <div key={order} className="review-route-row">
                      <div className="route-order">第 {order} 组</div>
                      <div className="route-members">
                        {recipients.filter((r) => (Number(r.routing_order) || 1) === order).map((r) => (
                          <span key={r.id} className="review-person">
                            <strong>{r.name}</strong> · {config.dataMappings.roles?.[r.role] || r.role} · {r.email}
                          </span>
                        ))}
                      </div>
                    </div>
                  ))}
                {!recipients.length ? <p className="muted">尚未添加参与方</p> : null}
              </div>
              <div className="review-card">
                <div className="eyebrow">POLICY</div>
                <dl className="review-dl">
                  <div><dt>{t("builder.review.expires", {}, "有效期至")}</dt><dd>发送后 {meta.expire_days} 天</dd></div>
                  <div>
                    <dt>{t("builder.review.reminder", {}, "提醒策略")}</dt>
                    <dd>
                      {meta.reminder_enabled && feature("autoReminders")
                        ? t("builder.review.reminderOn", { first: meta.first_reminder_days, interval: meta.reminder_interval_days, max: meta.max_reminders }, `开启，首次 ${meta.first_reminder_days} 天后，此后每 ${meta.reminder_interval_days} 天，最多 ${meta.max_reminders} 次`)
                        : t("builder.review.reminderOff", {}, "不自动提醒")}
                    </dd>
                  </div>
                  <div><dt>{t("builder.review.fields", {}, "字段")}</dt><dd>{fieldCount} 个字段 · {docs.length} 份文档</dd></div>
                </dl>
              </div>
            </div>
            <div className="builder-step-nav">
              <Button variant="outline" icon={<ChevronLeft size={15} />} onClick={() => setStep("fields")}>{t("builder.step.fields", {}, "字段")}</Button>
              <Button variant="primary" size="lg" icon={<Send size={16} />} onClick={() => void doSend()} loading={sendBusy} disabled={visibleReviewErrors.length > 0}>
                {sendBusy ? t("builder.review.sending", {}, "正在发送…") : t("builder.review.send", {}, "确认发送")}
              </Button>
            </div>
          </section>
          <aside className="builder-panel review-aside">
            <div className="eyebrow">SUMMARY</div>
            <h3>{meta.title}</h3>
            <p className="muted">{meta.email_subject}</p>
            {meta.email_message ? <blockquote className="email-preview">{meta.email_message}</blockquote> : null}
            <div className="summary-numbers">
              <div><strong>{docs.length}</strong><span>文档</span></div>
              <div><strong>{recipients.length}</strong><span>参与方</span></div>
              <div><strong>{fields.length}</strong><span>字段</span></div>
            </div>
            <p className="fine-print">发送后文档、字段与披露版本将被冻结。需要修改正文或新增签署人时，应作废后重新发起。</p>
          </aside>
        </div>
      ) : null}

      <Modal
        open={Boolean(sentResult)}
        onClose={() => setSentResult(null)}
        title={t("builder.sent.title", {}, "信封已发出")}
        eyebrow="SENT"
        size="md"
        footer={
          <>
            <Button variant="outline" onClick={() => setSentResult(null)}>{t("common.close", {}, "关闭")}</Button>
            <Button variant="primary" onClick={() => navigate(`/app/envelopes/${envId}`)}>{t("builder.sent.goDetail", {}, "查看信封详情")}</Button>
          </>
        }
      >
        <p>{t("builder.sent.help", {}, "邀请正在发送。若启用了访问码，请通过另一渠道告知收件人；明文只展示这一次。")}</p>
        {sentResult?.access_codes?.length ? (
          <div className="access-codes">
            <div className="props-subhead">{t("builder.sent.accessCodes", {}, "访问码（仅本次显示）")}</div>
            {sentResult.access_codes.map((c) => (
              <div key={c.recipient_id} className="access-code-row">
                <div>
                  <strong>{c.name}</strong>
                  <span>{c.email}</span>
                </div>
                <code>{c.code}</code>
                <CopyButton text={c.code} />
              </div>
            ))}
          </div>
        ) : null}
        <div className="sent-route-note">
          <Check size={16} className="ink-teal" /> 当前轮次的邀请与抄送已入队；后续轮次会在前一组完成后自动通知。
        </div>
      </Modal>
    </div>
  );
}

function sendStateHasError(errors: { message: string }[]) {
  return errors.some((e) => e.message.includes("发送"));
}
