import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  FileText,
  KeyRound,
  LoaderCircle,
  Lock,
  Mail,
  PenLine,
  RefreshCw,
  Save,
  ShieldCheck,
  Upload,
  X,
} from "lucide-react";
import { useConfig } from "../config/ConfigProvider";
import { Button, CopyButton, ErrorNotice, Field, Input, Modal, SealLogo, Spinner, StatusBadge, Textarea, useToast } from "../components/ui";
import { PdfCanvas } from "../components/PdfCanvas";
import { SignatureStamp } from "../components/SignatureStamp";
import { DEFAULT_DATE_FORMAT, DEFAULT_SIGNATURE_STYLE, formatStampTime } from "../lib/fieldOptions";
import { ApiError, signApi } from "../lib/api";
import { clamp, cx, formatBytes, formatDateTime, newClientId } from "../lib/format";
import type { FieldItem, Recipient } from "../lib/types";

type SignCtx = any;
type LocalErrors = Record<string, string>;

function validateClientField(
  field: FieldItem,
  value: any,
  signatures: Record<string, any>,
  serverDate: string,
  attachments: Record<string, any> = {},
  pending: Record<string, any> = {},
  rejected: Record<string, any> = {},
): string | null {
  if (field.type === "signature" || field.type === "initial") {
    // Handwritten/adopted signature is optional; completion auto-generates an
    // electronic signature record after identity verification + confirmation.
    return null;
  }
  if (field.type === "date") return null;
  if (field.type === "attachment") {
    if (attachments[field.id!]) return null;
    if (pending[field.id!]) return "附件正在安全扫描，请稍候";
    if (rejected[field.id!]) return "附件未通过安全扫描，请更换文件";
    return field.required ? "请上传附件" : null;
  }
  if (field.type === "checkbox") return field.required && !value ? "请勾选确认" : null;
  const empty = value === undefined || value === null || (typeof value === "string" && value.trim() === "");
  if (empty) return field.required ? "此字段为必填项" : null;
  if (field.type === "email") {
    return /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(String(value).trim()) ? null : "请输入有效的邮箱地址";
  }
  if (field.type === "number") {
    const num = Number(value);
    if (Number.isNaN(num)) return "请输入数字";
    if (field.validation?.min !== null && field.validation?.min !== undefined && num < Number(field.validation.min)) return `不能小于 ${field.validation.min}`;
    if (field.validation?.max !== null && field.validation?.max !== undefined && num > Number(field.validation.max)) return `不能大于 ${field.validation.max}`;
    return null;
  }
  if (field.type === "radio" || field.type === "dropdown") {
    return field.options?.length && !field.options.includes(String(value)) ? "请选择有效选项" : null;
  }
  const text = String(value);
  const maxLen = Number(field.validation?.maxLength || 0);
  if (maxLen && text.length > maxLen) return `不能超过 ${maxLen} 个字符`;
  const pattern = field.validation?.pattern;
  if (pattern) {
    try {
      if (!new RegExp(`^(?:${pattern})$`).test(text)) return "格式不符合要求";
    } catch {
      /* ignore invalid pattern */
    }
  }
  return null;
}

function SignStatusPage({
  tone = "muted",
  icon,
  title,
  desc,
  actions,
  children,
}: {
  tone?: string;
  icon?: React.ReactNode;
  title: string;
  desc?: string;
  actions?: React.ReactNode;
  children?: React.ReactNode;
}) {
  const { t, config } = useConfig();
  return (
    <div className="sign-state-shell">
      <header className="sign-mini-head">
        <div className="sign-brand"><SealLogo size={30} /><span>{config.params.brandWordmark || config.params.brandName}</span></div>
        <span className="sign-secure"><ShieldCheck size={14} /> {t("signing.eyebrow", {}, "安全签署")}</span>
      </header>
      <main className={cx("sign-state-card", `tone-${tone}`)}>
        <div className="sign-state-seal">{icon || <SealLogo size={46} />}</div>
        <h1 className="display">{title}</h1>
        {desc ? <p>{desc}</p> : null}
        {children}
        {actions ? <div className="sign-state-actions">{actions}</div> : null}
        <p className="sign-state-foot">{config.params.footerNote} · {config.params.brandLatin}</p>
      </main>
    </div>
  );
}

function GateScreen({ ctx, onDone }: { ctx: SignCtx; onDone: () => Promise<void> }) {
  const { t } = useConfig();
  const csrf = ctx.sign_csrf;
  const method = ctx.recipient.auth_method;
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [otpSent, setOtpSent] = useState(false);
  const [notice, setNotice] = useState("");
  const [lockedUntil, setLockedUntil] = useState<string | null>(ctx.recipient.auth_locked_until || null);

  const submit = async () => {
    if (!code.trim()) return;
    setBusy(true);
    setError(null);
    try {
      if (method === "access_code") {
        await signApi("/auth/access-code", { method: "POST", csrf, body: JSON.stringify({ code: code.trim() }) });
      } else {
        await signApi("/auth/otp/verify", { method: "POST", csrf, body: JSON.stringify({ code: code.trim() }) });
      }
      await onDone();
    } catch (e) {
      setError(e);
      if (e instanceof ApiError && e.code === "auth_locked") {
        setLockedUntil(new Date(Date.now() + Number(e.retryAfter || 15 * 60) * 1000).toISOString());
      }
    } finally {
      setBusy(false);
    }
  };

  const sendOtp = async () => {
    setBusy(true);
    setError(null);
    setNotice("");
    try {
      await signApi("/auth/otp/send", { method: "POST", csrf, body: JSON.stringify({}) });
      setOtpSent(true);
      setNotice(t("signing.gate.otpSent", { email: ctx.recipient.email }, `验证码已发送，请查收邮箱（${ctx.recipient.email}）。`));
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="sign-state-shell">
      <header className="sign-mini-head">
        <div className="sign-brand"><SealLogo size={30} /><span>安全签署</span></div>
        <span className="sign-envelope-title">{ctx.envelope.title}</span>
      </header>
      <main className="sign-gate-card">
        <div className="gate-icon">{method === "email_otp" ? <Mail size={26} /> : <KeyRound size={26} />}</div>
        <div className="eyebrow">{ctx.envelope.title} · {ctx.recipient.name}</div>
        <h1 className="display">{t("signing.gate.title", {}, "进入签署前，先确认是你本人")}</h1>
        <p className="sign-gate-help">
          {method === "access_code"
            ? "这封信封配置了访问码。请输入发件人通过其他渠道告知你的访问码。"
            : t("signing.gate.otpLabel", {}, "邮箱验证码") === "邮箱验证码"
              ? `我们需要验证你的邮箱 ${ctx.recipient.email}。点击下方按钮获取 6 位验证码。`
              : ""}
        </p>
        {method === "access_code" ? (
          <div className="gate-form">
            <Field label="访问码">
              <Input value={code} onChange={(e) => setCode(e.target.value.replace(/\s/g, ""))} placeholder={t("signing.gate.codePlaceholder", {}, "请输入发件人告知的访问码")} autoComplete="off" maxLength={12} onKeyDown={(e) => e.key === "Enter" && void submit()} data-autofocus />
            </Field>
            <Button variant="seal" size="lg" onClick={() => void submit()} loading={busy} disabled={!code.trim()}>
              {t("signing.gate.verify", {}, "验证并继续")}
            </Button>
          </div>
        ) : (
          <div className="gate-form">
            {!otpSent ? (
              <Button variant="seal" size="lg" icon={<Mail size={16} />} onClick={() => void sendOtp()} loading={busy}>
                {t("signing.gate.sendOtp", {}, "发送验证码到邮箱")}
              </Button>
            ) : (
              <>
                <Field label="6 位验证码">
                  <Input value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="000000" inputMode="numeric" autoComplete="one-time-code" onKeyDown={(e) => e.key === "Enter" && void submit()} data-autofocus />
                </Field>
                <Button variant="seal" size="lg" onClick={() => void submit()} loading={busy} disabled={code.length !== 6}>
                  {t("signing.gate.verify", {}, "验证并继续")}
                </Button>
                <button type="button" className="link-btn" onClick={() => void sendOtp()} disabled={busy}>
                  <RefreshCw size={13} /> {t("signing.gate.resendOtp", {}, "重新发送验证码")}
                </button>
              </>
            )}
          </div>
        )}
        {notice ? <div className="notice notice-info">{notice}</div> : null}
        {lockedUntil ? (
          <div className="notice notice-error">
            <AlertTriangle size={16} />
            <div><strong>验证已暂时锁定</strong><p>请在约 {Math.max(1, Math.ceil((new Date(lockedUntil).getTime() - Date.now()) / 60000))} 分钟后再试，或联系发件人重新发送邀请 / 重置访问码。</p></div>
          </div>
        ) : null}
        {error && !(error instanceof ApiError && error.code === "auth_locked") ? <ErrorNotice error={error} /> : null}
        <p className="fine-print">验证仅用于本次签署入口，不会向其他参与方公开你的访问码或验证码。</p>
      </main>
    </div>
  );
}

function ConsentScreen({ ctx, onDone }: { ctx: SignCtx; onDone: () => Promise<void> }) {
  const { t, config } = useConfig();
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [declined, setDeclined] = useState(false);

  if (declined) {
    return (
      <SignStatusPage
        title="你未同意披露声明"
        desc="未同意电子记录与签名披露声明，无法继续在线签署。你可以关闭此页面，或联系发件人索取纸质方式。"
      />
    );
  }

  const accept = async () => {
    setBusy(true);
    setError(null);
    try {
      await signApi("/consent", { method: "POST", csrf: ctx.sign_csrf, body: JSON.stringify({ accepted: true, version_id: ctx.disclosure?.version_id }) });
      await onDone();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const decline = async () => {
    try {
      await signApi("/consent", { method: "POST", csrf: ctx.sign_csrf, body: JSON.stringify({ accepted: false }) });
    } catch {
      /* ignore */
    }
    setDeclined(true);
  };

  return (
    <div className="sign-state-shell">
      <header className="sign-mini-head">
        <div className="sign-brand"><SealLogo size={30} /><span>{config.params.brandWordmark || config.params.brandName}</span></div>
        <span className="sign-envelope-title">{ctx.envelope.title}</span>
      </header>
      <main className="consent-card">
        <div className="eyebrow">{t("signing.consent.eyebrow", {}, "电子记录与签名披露")}</div>
        <h1 className="display">{t("signing.consent.title", {}, "请阅读并同意以下披露声明")}</h1>
        <p className="muted">发件人：{ctx.envelope.sender_name} · 收件人：{ctx.recipient.name}</p>
        <div className="consent-body" tabIndex={0}>
          {(ctx.disclosure?.body || "").split("\n").map((line: string, i: number) => {
            const isHeading = /^[一二三四五六七八九十]+、/.test(line) || /^电子记录与签名披露声明$/.test(line);
            return line.trim() ? (
              isHeading ? <h3 key={i}>{line}</h3> : <p key={i}>{line}</p>
            ) : null;
          })}
        </div>
        <label className="consent-check">
          <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
          <span>{t("signing.consent.checkbox", {}, "我已阅读、理解并同意上述《电子记录与签名披露声明》")}</span>
        </label>
        {error ? <ErrorNotice error={error} /> : null}
        <div className="consent-actions">
          <Button variant="ghost" onClick={() => void decline()} disabled={busy}>{t("signing.consent.decline", {}, "不同意并退出")}</Button>
          <Button variant="seal" size="lg" onClick={() => void accept()} loading={busy} disabled={!checked}>
            {t("signing.consent.accept", {}, "同意并继续")}
          </Button>
        </div>
      </main>
    </div>
  );
}

function AdoptSignatureModal({
  open,
  kind,
  ctx,
  onClose,
  onAdopted,
}: {
  open: boolean;
  kind: "signature" | "initial";
  ctx: SignCtx;
  onClose: () => void;
  onAdopted: (kind: "signature" | "initial", sig: any) => void;
}) {
  const { t } = useConfig();
  const [tab, setTab] = useState<"typed" | "draw" | "upload">("typed");
  const [typed, setTyped] = useState(ctx.recipient.name);
  const [uploadData, setUploadData] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const drawCanvasRef = useRef<HTMLCanvasElement>(null);
  const typeCanvasRef = useRef<HTMLCanvasElement>(null);
  const drawingRef = useRef(false);
  const hasDrawnRef = useRef(false);
  const lastPointRef = useRef<{ x: number; y: number } | null>(null);

  const renderTyped = useCallback(() => {
    const canvas = typeCanvasRef.current;
    if (!canvas) return;
    const ctx2d = canvas.getContext("2d");
    if (!ctx2d) return;
    ctx2d.clearRect(0, 0, canvas.width, canvas.height);
    const text = typed.trim() || ctx.recipient.name;
    ctx2d.fillStyle = "#171512";
    ctx2d.textAlign = "center";
    ctx2d.textBaseline = "middle";
    const size = kind === "signature" ? 86 : 104;
    ctx2d.font = `italic 600 ${size}px "Fraunces", "Noto Serif SC", "Songti SC", serif`;
    ctx2d.fillText(text, canvas.width / 2, canvas.height / 2 + 6);
  }, [typed, kind, ctx.recipient.name]);

  const clearDraw = useCallback(() => {
    const canvas = drawCanvasRef.current;
    if (!canvas) return;
    const c = canvas.getContext("2d");
    if (c) c.clearRect(0, 0, canvas.width, canvas.height);
    hasDrawnRef.current = false;
  }, []);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setUploadData(null);
    setTyped(ctx.recipient.name);
    setTab("typed");
    hasDrawnRef.current = false;
    window.setTimeout(() => {
      renderTyped();
      clearDraw();
    }, 40);
  }, [open, kind, ctx.recipient.name, renderTyped, clearDraw]);

  useEffect(() => {
    if (tab === "typed") renderTyped();
  }, [tab, renderTyped]);

  const drawPoint = (e: React.PointerEvent<HTMLCanvasElement>): { x: number; y: number } => {
    const canvas = drawCanvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    return { x: ((e.clientX - rect.left) / rect.width) * canvas.width, y: ((e.clientY - rect.top) / rect.height) * canvas.height };
  };

  const onDrawDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = drawCanvasRef.current;
    const c = canvas?.getContext("2d");
    if (!canvas || !c) return;
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    drawingRef.current = true;
    const pt = drawPoint(e);
    lastPointRef.current = pt;
    c.strokeStyle = "#171512";
    c.lineWidth = kind === "signature" ? 4.6 : 5.2;
    c.lineCap = "round";
    c.lineJoin = "round";
    c.beginPath();
    c.moveTo(pt.x, pt.y);
    c.lineTo(pt.x + 0.1, pt.y + 0.1);
    c.stroke();
    hasDrawnRef.current = true;
  };
  const onDrawMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current) return;
    const canvas = drawCanvasRef.current;
    const c = canvas?.getContext("2d");
    const pt = drawPoint(e);
    const last = lastPointRef.current;
    if (!c || !last) return;
    c.strokeStyle = "#171512";
    c.lineWidth = kind === "signature" ? 4.6 : 5.2;
    c.lineCap = "round";
    c.lineJoin = "round";
    c.beginPath();
    c.moveTo(last.x, last.y);
    const mid = { x: (last.x + pt.x) / 2, y: (last.y + pt.y) / 2 };
    c.quadraticCurveTo(last.x, last.y, mid.x, mid.y);
    c.stroke();
    lastPointRef.current = pt;
  };
  const onDrawUp = () => {
    drawingRef.current = false;
    lastPointRef.current = null;
  };

  const handleUpload = (file?: File | null) => {
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      setError("图片不能超过 2MB");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => setUploadData(String(reader.result || ""));
    reader.readAsDataURL(file);
  };

  const confirm = async () => {
    let imageData = "";
    let method: "typed" | "drawn" | "uploaded" = "typed";
    if (tab === "typed") {
      const canvas = typeCanvasRef.current;
      if (!canvas || !typed.trim()) {
        setError("请输入姓名");
        return;
      }
      renderTyped();
      imageData = canvas.toDataURL("image/png");
      method = "typed";
    } else if (tab === "draw") {
      const canvas = drawCanvasRef.current;
      if (!canvas || !hasDrawnRef.current) {
        setError("请先在区域内绘制签名");
        return;
      }
      imageData = canvas.toDataURL("image/png");
      method = "drawn";
    } else {
      if (!uploadData) {
        setError("请选择签名图片");
        return;
      }
      imageData = uploadData;
      method = "uploaded";
    }
    setBusy(true);
    setError(null);
    try {
      const sig = await signApi("/signature-adoptions", {
        method: "POST",
        csrf: ctx.sign_csrf,
        body: JSON.stringify({ kind, method, typed_text: tab === "typed" ? typed.trim() : undefined, image_data: imageData }),
      });
      onAdopted(kind, sig);
      onClose();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={() => !busy && onClose()}
      title={t("signing.adoptTitle", {}, "采用你的签名")}
      eyebrow={kind === "signature" ? "SIGNATURE" : "INITIAL"}
      size="lg"
      footer={
        <>
          <Button variant="outline" onClick={onClose} disabled={busy}>{t("signing.adoptCancel", {}, "取消")}</Button>
          <Button variant="seal" onClick={() => void confirm()} loading={busy}>{busy ? t("signing.adopting", {}, "正在保存签名…") : t("signing.adoptConfirm", {}, "采用并应用")}</Button>
        </>
      }
    >
      <p className="muted">{t("signing.adoptHelp", {}, "选择输入、绘制或上传。采用后将用于本信封中的所有同类字段。")}</p>
      <div className="adopt-tabs" role="tablist">
        {(["typed", "draw", "upload"] as const).map((k) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} className={cx("adopt-tab", tab === k && "is-active")} onClick={() => setTab(k)}>
            {k === "typed" ? "输入" : k === "draw" ? "绘制" : "上传"}
          </button>
        ))}
      </div>
      {tab === "typed" ? (
        <div className="adopt-panel">
          <Field label="键入姓名" hint="将使用衬线手写风格生成签名图片，可随后重新采用。">
            <Input value={typed} onChange={(e) => setTyped(e.target.value.slice(0, 40))} placeholder={t("signing.typePlaceholder", {}, "输入你的姓名")} maxLength={40} data-autofocus />
          </Field>
          <div className={cx("adopt-preview paper", kind === "initial" && "is-initial")}>
            <canvas ref={typeCanvasRef} width={880} height={280} />
          </div>
        </div>
      ) : null}
      {tab === "draw" ? (
        <div className="adopt-panel">
          <div className="adopt-draw-head">
            <span className="muted small">在下方区域内书写，支持鼠标、触控笔或手指。</span>
            <button type="button" className="link-btn" onClick={clearDraw}>清空重写</button>
          </div>
          <div className={cx("adopt-preview draw-paper", kind === "initial" && "is-initial")}>
            <div className="draw-baseline" />
            <canvas
              ref={drawCanvasRef}
              width={880}
              height={280}
              onPointerDown={onDrawDown}
              onPointerMove={onDrawMove}
              onPointerUp={onDrawUp}
              onPointerCancel={onDrawUp}
              onPointerLeave={onDrawUp}
              aria-label="绘制签名区域"
            />
          </div>
        </div>
      ) : null}
      {tab === "upload" ? (
        <div className="adopt-panel">
          <label className="upload-box">
            <Upload size={20} />
            <strong>选择签名图片</strong>
            <span>PNG / JPG / WebP，不超过 2MB，建议透明背景</span>
            <input type="file" accept="image/png,image/jpeg,image/webp" onChange={(e) => handleUpload(e.target.files?.[0])} />
          </label>
          {uploadData ? (
            <div className="adopt-preview paper">
              <img src={uploadData} alt="签名预览" />
            </div>
          ) : null}
        </div>
      ) : null}
      {error ? <ErrorNotice error={error} /> : null}
    </Modal>
  );
}

function PriorFieldBox({ field }: { field: any }) {
  const psig = field.signature;
  const val =
    field.type === "checkbox"
      ? field.value
        ? "✓"
        : ""
      : field.value === undefined || field.value === null
        ? ""
        : String(field.value);
  return (
    <div
      className={cx("sign-field-box is-prior", `ftype-${field.type}`, (psig || val) && "is-filled")}
      style={{ left: `${field.x * 100}%`, top: `${field.y * 100}%`, width: `${field.width * 100}%`, height: `${field.height * 100}%` }}
      aria-label={`前序签署：${field.label || field.type}`}
      data-prior-field={field.type}
    >
      {field.type === "signature" && psig ? (
        <SignatureStamp
          style={field.signature_style || DEFAULT_SIGNATURE_STYLE}
          imageUrl={`${psig.url}?v=${psig.asset_id}`}
          name={psig.recipient_name || ""}
          email={psig.recipient_email || ""}
          reason={psig.reason || "我批准此文档"}
          timeText={psig.time_text || ""}
          refId={psig.signature_id || ""}
        />
      ) : field.type === "initial" && psig ? (
        <img src={`${psig.url}?v=${psig.asset_id}`} alt="首字母" className="sig-img" />
      ) : val ? (
        <span className="sign-field-value">{val}</span>
      ) : null}
    </div>
  );
}

function fieldDisplayValue(field: FieldItem, values: Record<string, any>, signatures: Record<string, any>, serverDate: string): string {
  if (field.type === "date") return field.date_preview || serverDate || "";
  if (field.type === "checkbox") return values[field.id] ? "✓" : "";
  if (field.type === "signature" || field.type === "initial") return "";
  return values[field.id] === undefined || values[field.id] === null ? "" : String(values[field.id]);
}

export function SigningPage() {
  const { t, config, statusMeta, roleLabel, authLabel } = useConfig();
  const { push } = useToast();
  const navigate = useNavigate();
  const [ctx, setCtx] = useState<SignCtx | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [values, setValues] = useState<Record<string, any>>({});
  const [signatures, setSignatures] = useState<Record<string, any>>({});
  const [docIdx, setDocIdx] = useState(0);
  const [page, setPage] = useState(1);
  const [zoom, setZoom] = useState(1);
  const [activeFieldId, setActiveFieldId] = useState<string | null>(null);
  const [attempted, setAttempted] = useState(false);
  const [adoptKind, setAdoptKind] = useState<"signature" | "initial" | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [intentChecked, setIntentChecked] = useState(false);
  const [declineOpen, setDeclineOpen] = useState(false);
  const [declineReason, setDeclineReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [declineBusy, setDeclineBusy] = useState(false);
  const [saveExitBusy, setSaveExitBusy] = useState(false);
  const [savedExit, setSavedExit] = useState(false);
  const [lockState, setLockState] = useState<"none" | "acquiring" | "mine" | "other">("none");
  const [lockUntil, setLockUntil] = useState<string | null>(null);
  const [attachmentBusy, setAttachmentBusy] = useState("");
  const [approvalComment, setApprovalComment] = useState("");
  const [fieldErrors, setFieldErrors] = useState<LocalErrors>({});
  const [serverErrors, setServerErrors] = useState<string[]>([]);
  const viewedRef = useRef(false);
  const lockInitForRef = useRef("");
  const csrfRef = useRef("");
  const savedTimeoutRef = useRef<number | null>(null);

  const applyCtx = useCallback((data: SignCtx) => {
    setCtx(data);
    csrfRef.current = data.sign_csrf || "";
    if (data.stage === "active") {
      setValues((prev) => ({ ...data.values, ...prev }));
      setSignatures((prev) => ({ ...data.signatures, ...prev }));
      const firstMissing = data.fields.find((f: FieldItem) => {
        if (f.type === "signature" || f.type === "initial") return false;
        if (f.type === "date") return false;
        const v = data.values?.[f.id];
        return f.required && (v === undefined || v === null || v === "");
      });
      if (firstMissing) {
        const di = data.documents.findIndex((d: any) => d.id === firstMissing.document_id);
        if (di >= 0) {
          setDocIdx(di);
          setPage(firstMissing.page_number);
          setActiveFieldId((prev) => prev || firstMissing.id);
        }
      }
    }
  }, []);

  const loadContext = useCallback(async () => {
    try {
      const data = await signApi<SignCtx>("/context", { csrf: csrfRef.current });
      if (!data.sign_csrf && data.sign_csrf !== "") {
        // context always returns sign_csrf
      }
      csrfRef.current = data.sign_csrf || csrfRef.current;
      try {
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
        if (tz) {
          await signApi("/timezone", { method: "POST", csrf: csrfRef.current, body: JSON.stringify({ timezone: tz }) });
          const data2 = await signApi<SignCtx>("/context", { csrf: csrfRef.current });
          applyCtx(data2);
          setLoading(false);
          setError(null);
          return;
        }
      } catch {
        /* ignore timezone failure */
      }
      applyCtx(data);
      setLoading(false);
      setError(null);
    } catch (e) {
      setError(e);
      setLoading(false);
    }
  }, [applyCtx]);

  useEffect(() => {
    void loadContext();
  }, [loadContext]);

  const stage = ctx?.stage;
  const isApprover = ctx?.recipient?.role === "approver";
  const isReviewer = ctx?.recipient?.role === "reviewer";

  // Acquire edit lock when entering active editing stage
  useEffect(() => {
    if (!ctx || ctx.stage !== "active") return;
    if (ctx.auth.required && !ctx.auth.passed) return;
    if (ctx.consent.required && !ctx.consent.accepted) return;
    const key = `${ctx.sign_csrf}|${ctx.recipient.id}`;
    if (lockInitForRef.current === key) return;
    lockInitForRef.current = key;
    const otherUntil = ctx.lock?.locked_by_other_until;
    if (otherUntil) {
      setLockState("other");
      setLockUntil(otherUntil);
      return;
    }
    setLockState("acquiring");
    (async () => {
      try {
        await signApi("/lock", { method: "POST", csrf: ctx.sign_csrf, body: JSON.stringify({}) });
        setLockState("mine");
        setLockUntil(null);
      } catch (e) {
        if (e instanceof ApiError && e.status === 423) {
          setLockState("other");
          const fresh = await signApi<SignCtx>("/context", { csrf: ctx.sign_csrf }).catch(() => null);
          setLockUntil(fresh?.lock?.locked_by_other_until || new Date(Date.now() + 30 * 60000).toISOString());
        } else {
          setLockState("other");
        }
      }
    })();
  }, [ctx]);

  // Heartbeat while holding lock
  useEffect(() => {
    if (lockState !== "mine" || !ctx) return;
    const timer = window.setInterval(async () => {
      try {
        await signApi("/lock/heartbeat", { method: "POST", csrf: csrfRef.current, body: JSON.stringify({}) });
      } catch {
        setLockState("other");
        setLockUntil(new Date(Date.now() + 30 * 60000).toISOString());
      }
    }, 60000);
    return () => window.clearInterval(timer);
  }, [lockState, ctx]);

  // Poll when completed but artifacts still generating (unless downloads require approval)
  useEffect(() => {
    if (!ctx || ctx.stage !== "completed" || ctx.artifacts_restricted || (ctx.artifacts && ctx.artifacts.length >= 2)) return;
    const timer = window.setInterval(() => void loadContext(), 2500);
    return () => window.clearInterval(timer);
  }, [ctx, loadContext]);

  // Poll while attachment virus scanning is pending
  const hasPendingAttachments = Boolean(ctx?.pending_attachments && Object.keys(ctx.pending_attachments).length > 0);
  useEffect(() => {
    if (!hasPendingAttachments) return;
    const timer = window.setInterval(() => void loadContext(), 2000);
    return () => window.clearInterval(timer);
  }, [hasPendingAttachments, loadContext]);

  const currentDoc = ctx?.documents?.[docIdx] || ctx?.documents?.[0] || null;
  const fields: FieldItem[] = ctx?.fields || [];
  const pageFields = useMemo(() => fields.filter((f) => currentDoc && f.document_id === currentDoc.id && f.page_number === page), [fields, currentDoc, page]);
  const priorPageFields = useMemo(
    () => (ctx?.prior_fields || []).filter((f: any) => currentDoc && f.document_id === currentDoc.id && f.page_number === page),
    [ctx, currentDoc, page]
  );
  const orderedFields = useMemo(() => fields.slice().sort((a, b) => (a.tab_order || 0) - (b.tab_order || 0)), [fields]);
  const totalFields = orderedFields.length;
  const doneFields = orderedFields.filter((f) => {
    if (f.type === "signature" || f.type === "initial") return true;
    if (f.type === "date") return true;
    if (f.type === "attachment") return Boolean(ctx?.attachments?.[f.id!]);
    const v = values[f.id];
    return !(v === undefined || v === null || v === "");
  }).length;
  const editable = lockState === "mine" && !submitting;

  const updateValue = (field: FieldItem, value: any) => {
    setValues((prev) => ({ ...prev, [field.id!]: value }));
    if (attempted) {
      const err = validateClientField(field, value, signatures, ctx?.server_date || "", ctx?.attachments || {}, ctx?.pending_attachments || {}, ctx?.rejected_attachments || {});
      setFieldErrors((prev) => {
        const next = { ...prev };
        if (err) next[field.id!] = err;
        else delete next[field.id!];
        return next;
      });
    }
  };

  const uploadAttachment = async (field: FieldItem, file: File) => {
    if (!ctx || !field.id) return;
    setAttachmentBusy(field.id);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const res = await signApi<{ scan_status?: string }>(`/fields/${field.id}/attachment`, { method: "POST", csrf: ctx.sign_csrf, body: fd });
      await loadContext();
      setFieldErrors((prev) => {
        const next = { ...prev };
        delete next[field.id!];
        return next;
      });
      push(res?.scan_status === "pending" ? "附件已上传，正在安全扫描…" : "附件已上传", "success");
    } catch (e) {
      push(e instanceof ApiError ? e.detail : "附件上传失败", "error");
    } finally {
      setAttachmentBusy("");
    }
  };

  const focusField = (field: FieldItem) => {
    if (!ctx) return;
    const di = ctx.documents.findIndex((d: any) => d.id === field.document_id);
    if (di >= 0) setDocIdx(di);
    setPage(field.page_number);
    setActiveFieldId(field.id || null);
    window.setTimeout(() => {
      document.getElementById(`sf-${field.id}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
      const input = document.getElementById(`sf-input-${field.id}`) as HTMLElement | null;
      input?.focus?.({ preventScroll: true });
    }, 80);
  };

  const onAdopted = (kind: "signature" | "initial", sig: any) => {
    setSignatures((prev) => ({ ...prev, [kind]: sig }));
    if (attempted) {
      setFieldErrors((prev) => {
        const next = { ...prev };
        for (const f of fields) {
          if (f.type === kind) delete next[f.id!];
        }
        return next;
      });
    }
    push(kind === "signature" ? "签名已采用" : "首字母已采用", "success");
  };

  const takeOver = async () => {
    if (!ctx) return;
    setLockState("acquiring");
    try {
      await signApi("/lock?takeover=true", { method: "POST", csrf: ctx.sign_csrf, body: JSON.stringify({}) });
      setLockState("mine");
      setLockUntil(null);
      push("已在本窗口接管编辑", "success");
    } catch (e) {
      setLockState("other");
      push(e instanceof ApiError ? e.detail : "接管失败，请稍后重试", "error");
    }
  };

  const markViewed = useCallback(async () => {
    if (viewedRef.current || !ctx || !["active", "cc_current"].includes(ctx.stage)) return;
    viewedRef.current = true;
    try {
      await signApi("/viewed", { method: "POST", csrf: ctx.sign_csrf, body: JSON.stringify({}) });
    } catch {
      /* non-blocking */
    }
  }, [ctx]);

  const tryFinish = () => {
    if (!ctx) return;
    setAttempted(true);
    setServerErrors([]);
    const errs: LocalErrors = {};
    for (const f of orderedFields) {
      const err = validateClientField(f, values[f.id!], signatures, ctx.server_date, ctx.attachments || {}, ctx.pending_attachments || {}, ctx.rejected_attachments || {});
      if (err) errs[f.id!] = err;
    }
    if (Object.keys(errs).length) {
      setFieldErrors(errs);
      const first = orderedFields.find((f) => errs[f.id!]);
      if (first) focusField(first);
      push(t("signing.finishMissing", {}, "还有必填项未完成，已为你定位。"), "error");
      return;
    }
    setFieldErrors({});
    setIntentChecked(false);
    setConfirmOpen(true);
  };

  const submitComplete = async () => {
    if (!ctx) return;
    setSubmitting(true);
    setServerErrors([]);
    try {
      const result = await signApi("/complete", {
        method: "POST",
        csrf: ctx.sign_csrf,
        body: JSON.stringify({ values, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, approval_comment: isApprover ? approvalComment : undefined, idempotency_key: newClientId(), intent_confirmed: intentChecked }),
      });
      setConfirmOpen(false);
      viewedRef.current = false;
      lockInitForRef.current = "";
      await loadContext();
    } catch (e) {
      if (e instanceof ApiError && e.errors?.length) {
        const map: LocalErrors = {};
        const others: string[] = [];
        for (const er of e.errors) {
          if (er.path && orderedFields.some((f) => f.id === er.path)) map[er.path] = er.message;
          else others.push(er.message);
        }
        setFieldErrors(map);
        setServerErrors(others.length ? others : map && Object.keys(map).length ? [e.detail] : []);
        setConfirmOpen(false);
        setAttempted(true);
        const first = orderedFields.find((f) => map[f.id!]);
        if (first) focusField(first);
      } else {
        setServerErrors([e instanceof ApiError ? e.detail : "提交失败，请稍后重试"]);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const doDecline = async () => {
    if (!ctx) return;
    if (declineReason.trim().length < 10) {
      setServerErrors(["拒绝原因至少 10 个字"]);
      return;
    }
    setDeclineBusy(true);
    try {
      await signApi("/decline", { method: "POST", csrf: ctx.sign_csrf, body: JSON.stringify({ reason: declineReason.trim() }) });
      setDeclineOpen(false);
      setDeclineReason("");
      viewedRef.current = false;
      await loadContext();
    } catch (e) {
      setServerErrors([e instanceof ApiError ? e.detail : "拒绝失败，请稍后重试"]);
    } finally {
      setDeclineBusy(false);
    }
  };

  const saveAndExit = async () => {
    if (!ctx) return;
    setSaveExitBusy(true);
    try {
      if (lockState === "mine") {
        await signApi("/values", { method: "PATCH", csrf: ctx.sign_csrf, body: JSON.stringify({ values, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }) });
      }
      lockInitForRef.current = "";
      setLockState("none");
      setSavedExit(true);
      if (savedTimeoutRef.current) window.clearTimeout(savedTimeoutRef.current);
      savedTimeoutRef.current = window.setTimeout(() => setSavedExit(false), 4000);
    } catch (e) {
      setServerErrors([e instanceof ApiError ? e.detail : "暂存失败，请稍后重试"]);
    } finally {
      setSaveExitBusy(false);
    }
  };

  const continueEditing = async () => {
    setSavedExit(false);
    await loadContext();
  };

  if (loading) {
    return (
      <div className="sign-state-shell">
        <div className="sign-state-card"><Spinner label="正在打开签署页面…" /></div>
      </div>
    );
  }
  if (error || !ctx) {
    const err = error instanceof ApiError ? error : null;
    return (
      <SignStatusPage
        tone="muted"
        icon={<Lock size={38} />}
        title="签署链接无效或已过期"
        desc={err?.detail || "请从最新一封邮件重新打开专属签署链接。若链接已失效，请联系发件人重发邀请。"}
        actions={<span className="fine-print">Envelope 链接仅限对应收件人使用，请勿转发。</span>}
      />
    );
  }

  const envStatus = ctx.envelope.display_status;
  const statusInfo = statusMeta("envelope", envStatus);

  if (stage === "terminal" || stage === "declined") {
    return (
      <SignStatusPage
        tone="muted"
        icon={stage === "declined" ? <X size={38} /> : <Lock size={38} />}
        title={stage === "declined" ? t("signing.declinedTitle", {}, "你已拒绝签署") : envStatus === "expired" ? "这封信封已过期" : t("signing.terminalTitle", {}, "这封信封已结束")}
        desc={stage === "declined" ? t("signing.declinedHelp", {}, "流程已终止，发件人将收到你的拒绝原因。") : t("signing.terminalHelp", {}, "流程已终止，无法继续查看或签署文档。")}
      >
        <div className="state-summary">
          <StatusBadge status={envStatus} />
          <span>{ctx.envelope.title}</span>
          {ctx.envelope.void_reason ? <span>原因：{ctx.envelope.void_reason}</span> : null}
          {ctx.envelope.decline_reason ? <span>原因：{ctx.envelope.decline_reason}</span> : null}
        </div>
      </SignStatusPage>
    );
  }
  if (stage === "correcting") {
    return (
      <SignStatusPage
        tone="amber"
        icon={<RefreshCw size={38} />}
        title={t("signing.correctingTitle", {}, "发件人正在更正")}
        desc={t("signing.correctingHelp", {}, "签署暂时暂停，请稍后从邮件链接重新进入。")}
        actions={<Button variant="outline" icon={<RefreshCw size={15} />} onClick={() => { setLoading(true); void loadContext(); }}>重新检查状态</Button>}
      />
    );
  }
  if (stage === "waiting") {
    return (
      <SignStatusPage
        tone="indigo"
        icon={<ShieldCheck size={38} />}
        title={t("signing.waitingTitle", {}, "还没有轮到你")}
        desc={t("signing.waitingHelp", {}, "当前轮次完成后，你会收到新的通知。")}
      >
        <div className="state-summary">
          <span>{ctx.envelope.title}</span>
          <span>{ctx.recipient.name} · {roleLabel(ctx.recipient.role)} · 第 {ctx.recipient.routing_order} 组</span>
        </div>
        <Button variant="outline" icon={<RefreshCw size={15} />} onClick={() => { setLoading(true); void loadContext(); }}>刷新状态</Button>
      </SignStatusPage>
    );
  }
  if (stage === "completed_waiting" || stage === "completed") {
    const artifacts = ctx.artifacts || [];
    return (
      <SignStatusPage
        tone="seal"
        icon={<SealLogo size={52} />}
        title={stage === "completed" ? (ctx.recipient.role === "certified_delivery" ? "文件已完成，可供查阅下载" : ctx.recipient.role === "reviewer" ? t("signing.reviewerDoneTitle", {}, "已完成审阅") : t("signing.doneTitle", {}, "已完成签署")) : ctx.recipient.role === "reviewer" ? t("signing.reviewerDoneWaiting", {}, "已完成审阅，等待其他参与方。") : t("signing.doneWaiting", {}, "你已完成，正在等待其他参与方。")}
        desc={
          stage === "completed"
            ? ctx.artifacts_restricted
              ? t("signing.doneRequestAccess", {}, "根据权限策略，已完成文件需在控制台提交查看申请，由发起人或交接受让人同意后查看与下载。")
              : artifacts.length >= 2
                ? "最终副本已生成，可下载合并 PDF 与完成证书。"
                : t("signing.doneDownloading", {}, "副本生成中，请稍候…")
            : t("signing.doneWaiting", {}, "你已完成，正在等待其他参与方。")
        }
      >
        <div className="state-summary">
          <StatusBadge status={ctx.envelope.display_status} />
          <span>{ctx.envelope.title}</span>
          <span>{ctx.recipient.name} · {roleLabel(ctx.recipient.role)}</span>
          {ctx.envelope.completed_at ? <span>完成于 {formatDateTime(ctx.envelope.completed_at)}</span> : null}
        </div>
        {stage === "completed" ? (
          ctx.artifacts_restricted ? (
            <div className="done-actions">
              <a className="btn btn-primary btn-md" href={`/app/envelopes/${ctx.envelope.id}`}>
                <ShieldCheck size={15} /> <span>{t("signing.doneGoConsole", {}, "前往控制台")}</span>
              </a>
            </div>
          ) : artifacts.length >= 2 ? (
            <div className="done-actions">
              {artifacts.map((a: any) => (
                <a key={a.kind} className={cx("btn", a.kind === "combined_pdf" ? "btn-primary" : "btn-outline", "btn-md")} href={a.url} download>
                  <Download size={15} /> <span>{a.kind === "combined_pdf" ? t("signing.doneDownload", {}, "下载合并 PDF") : t("signing.doneCertificate", {}, "下载完成证书")}</span>
                </a>
              ))}
            </div>
          ) : (
            <div className="artifact-pending"><Spinner label="正在生成副本并封存证据…" center={false} /></div>
          )
        ) : null}
      </SignStatusPage>
    );
  }
  if (stage === "cc_current") {
    if (ctx.auth.required && !ctx.auth.passed) {
      return <GateScreen ctx={ctx} onDone={loadContext} />;
    }
    const doc = currentDoc;
    return (
      <div className="signing-shell is-cc">
        <header className="signing-topbar">
          <div className="sign-top-left">
            <div className="sign-brand"><SealLogo size={30} /><span>{config.params.brandWordmark || config.params.brandName}</span></div>
            <div className="sign-title-block">
              <strong>{ctx.envelope.title}</strong>
              <span>当前副本 · {roleLabel(ctx.recipient.role)} {ctx.recipient.name}</span>
            </div>
          </div>
          <div className="sign-top-right"><span className="sign-secure"><ShieldCheck size={14} /> {t("signing.eyebrow", {}, "安全签署")}</span></div>
        </header>
        <div className="cc-banner">{ctx.recipient.role === "certified_delivery" ? "你被列为需查看方：打开本页将记录送达查阅时间、IP 与设备信息；全部参与方完成后可下载最终副本。" : "这是当前进度的副本。全部参与方完成后，最终版本与完成证书将发送到你的邮箱，也可再次打开本链接下载。"}</div>
        {doc ? (
          <main className="cc-viewer">
            <div className="stage-toolbar">
              <div className="stage-page-nav">
                <button type="button" className="icon-btn" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))} aria-label="上一页"><ChevronLeft size={17} /></button>
                <span>第 {page} / {doc.page_count} 页</span>
                <button type="button" className="icon-btn" disabled={page >= doc.page_count} onClick={() => setPage((p) => Math.min(doc.page_count, p + 1))} aria-label="下一页"><ChevronRight size={17} /></button>
              </div>
              <div className="stage-tools">
                <button type="button" className="icon-btn" onClick={() => setZoom((z) => Math.max(0.6, Number((z - 0.1).toFixed(2))))}>−</button>
                <span className="zoom-label">{Math.round(zoom * 100)}%</span>
                <button type="button" className="icon-btn" onClick={() => setZoom((z) => Math.min(1.8, Number((z + 0.1).toFixed(2))))}>+</button>
              </div>
            </div>
            <div className="stage-scroll">
              <PdfCanvas
                key={doc.id}
                fileUrl={`/api/v1/signing/documents/${doc.id}/file`}
                page={page}
                zoom={zoom}
                onRendered={() => void markViewed()}
                overlay={
                  <div className="sign-layer">
                    {(ctx.prior_fields || [])
                      .filter((f: any) => f.document_id === doc.id && f.page_number === page)
                      .map((f: any) => (
                        <PriorFieldBox key={`cc-prior-${f.id}`} field={f} />
                      ))}
                  </div>
                }
              />
            </div>
          </main>
        ) : <Spinner label="正在加载文档…" />}
      </div>
    );
  }

  if (ctx.auth.required && !ctx.auth.passed) {
    return <GateScreen ctx={ctx} onDone={loadContext} />;
  }
  if (consentRequired(ctx) && !ctx.consent.accepted) {
    return <ConsentScreen ctx={ctx} onDone={loadContext} />;
  }

  // Active editing ceremony
  const doc = currentDoc;
  const previewValues = { ...values };
  const sigNode = (kind: "signature" | "initial", sig: any) => (
    <img src={`${sig.url}?v=${sig.asset_id}`} alt={kind === "signature" ? "签名" : "首字母"} className="sig-img" />
  );

  return (
    <div className="signing-shell">
      <header className="signing-topbar">
        <div className="sign-top-left">
          <div className="sign-brand"><SealLogo size={30} /><span>{config.params.brandWordmark || config.params.brandName}</span></div>
          <div className="sign-title-block">
            <strong>{ctx.envelope.title}</strong>
            <span>{ctx.recipient.name} · {roleLabel(ctx.recipient.role)} · 第 {ctx.recipient.routing_order} 组</span>
          </div>
        </div>
        <div className="sign-progress">
          <span>已完成 {doneFields}/{totalFields} 个字段</span>
          <div className="sign-progress-bar"><span style={{ width: `${totalFields ? Math.round((doneFields / totalFields) * 100) : 0}%` }} /></div>
        </div>
        <div className="sign-top-right">
          <span className="sign-secure"><ShieldCheck size={14} /> {t("signing.eyebrow", {}, "安全签署")}</span>
        </div>
      </header>

      {lockState === "other" ? (
        <div className="lock-bar">
          <div><Lock size={16} /><span>{t("signing.lockedTitle", {}, "正在其他窗口填写")} · {lockUntil ? t("signing.lockedUntil", { time: formatDateTime(lockUntil) }, `占用至 ${formatDateTime(lockUntil)}`) : ""}</span></div>
          <Button variant="outline" size="sm" onClick={() => void takeOver()}>{t("signing.lockedTakeover", {}, "在此窗口接管编辑")}</Button>
        </div>
      ) : lockState !== "mine" ? (
        <div className="lock-bar is-acquiring"><LoaderCircle size={15} className="spin" /> 正在获取编辑锁…</div>
      ) : null}

      <div className="sign-layout">
        <main className="sign-doc-pane">
          <div className="stage-toolbar sign-toolbar">
            <div className="stage-page-nav">
              <button type="button" className="icon-btn" disabled={docIdx <= 0} onClick={() => { setDocIdx((i) => Math.max(0, i - 1)); setPage(1); }} aria-label="上一份文档"><ChevronLeft size={17} /></button>
              <span className="doc-pos">{docIdx + 1}/{ctx.documents.length} {doc?.display_name}</span>
              <button type="button" className="icon-btn" disabled={docIdx >= ctx.documents.length - 1} onClick={() => { setDocIdx((i) => Math.min(ctx.documents.length - 1, i + 1)); setPage(1); }} aria-label="下一份文档"><ChevronRight size={17} /></button>
            </div>
            <div className="stage-tools">
              <div className="stage-page-nav">
                <button type="button" className="icon-btn" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))} aria-label="上一页"><ChevronLeft size={17} /></button>
                <span>第 {page} / {doc?.page_count || 1} 页</span>
                <button type="button" className="icon-btn" disabled={!doc || page >= doc.page_count} onClick={() => setPage((p) => Math.min(doc?.page_count || 1, p + 1))} aria-label="下一页"><ChevronRight size={17} /></button>
              </div>
              <span className="toolbar-sep" />
              <button type="button" className="icon-btn" onClick={() => setZoom((z) => Math.max(0.6, Number((z - 0.1).toFixed(2))))} aria-label="缩小">−</button>
              <span className="zoom-label">{Math.round(zoom * 100)}%</span>
              <button type="button" className="icon-btn" onClick={() => setZoom((z) => Math.min(1.8, Number((z + 0.1).toFixed(2))))} aria-label="放大">+</button>
            </div>
          </div>
          <div className="sign-doc-scroll">
            {doc ? (
              <PdfCanvas
                key={doc.id}
                fileUrl={`/api/v1/signing/documents/${doc.id}/file`}
                page={page}
                zoom={zoom}
                onRendered={markViewed}
                overlay={
                  <div className="sign-layer">
                    {priorPageFields.map((f: any) => (
                      <PriorFieldBox key={`prior-${f.id}`} field={f} />
                    ))}
                    {pageFields.map((f) => {
                      const active = activeFieldId === f.id;
                      const err = fieldErrors[f.id!];
                      const sig = f.type === "signature" || f.type === "initial" ? signatures[f.type] : null;
                      const display = f.type === "attachment" ? (ctx.attachments?.[f.id!]?.original_name || "") : fieldDisplayValue(f, values, signatures, ctx.server_date);
                      return (
                        <button
                          type="button"
                          key={f.id}
                          className={cx("sign-field-box", `ftype-${f.type}`, active && "is-active", err && "has-error", !!display || !!sig ? "is-filled" : "")}
                          style={{ left: `${f.x * 100}%`, top: `${f.y * 100}%`, width: `${f.width * 100}%`, height: `${f.height * 100}%` }}
                          onClick={() => focusField(f)}
                          aria-label={`${f.label}${f.required ? "（必填）" : ""}`}
                        >
                          <span className="sign-field-tag">{f.label}{f.required ? " *" : ""}</span>
                          {f.type === "signature" && sig ? (
                            <SignatureStamp
                              style={f.signature_style || DEFAULT_SIGNATURE_STYLE}
                              imageUrl={`${sig.url}?v=${sig.asset_id}`}
                              name={ctx.recipient.name}
                              email={ctx.recipient.email}
                              reason={ctx.recipient.signing_reason || "我批准此文档"}
                              timeText={formatStampTime(ctx.server_time)}
                              refId={ctx.recipient.signature_id || ""}
                            />
                          ) : sig ? (
                            sigNode(f.type as "signature" | "initial", sig)
                          ) : null}
                          {!sig && display ? <span className={cx("sign-field-value", f.type === "checkbox" && "is-check")}>{display}</span> : null}
                          {!sig && !display ? <span className="sign-field-placeholder">{f.type === "checkbox" ? "☐" : "点击填写"}</span> : null}
                        </button>
                      );
                    })}
                  </div>
                }
              />
            ) : (
              <Spinner label="正在加载文档…" />
            )}
          </div>
        </main>

        <aside className="sign-rail">
          <div className="sign-rail-head">
            <div>
              <div className="eyebrow">YOUR FIELDS</div>
              <h2>{t("signing.fields", {}, "待填写字段")}</h2>
            </div>
            <span className="rail-count">{doneFields}/{totalFields}</span>
          </div>
          <div className="sign-rail-scroll">
            {ctx.reading_attachments?.length ? (
              <div className="sign-field-card sign-reading-card">
                <div className="sfc-head">
                  <div>
                    <span className="sfc-label">{t("signing.reading.title", {}, "阅读附件")}</span>
                    <span className="sfc-type">{ctx.reading_attachments.length} 份 · 仅供阅读</span>
                  </div>
                </div>
                <p className="sfc-help">{t("signing.reading.help", {}, "发起人提供的参考资料，仅供阅读，无需签署。")}</p>
                <div className="sign-reading-list">
                  {ctx.reading_attachments.map((a: any) => (
                    <a key={a.id} className="sign-reading-item" href={a.url} target="_blank" rel="noreferrer">
                      <FileText size={15} />
                      <span className="sign-reading-name" title={a.original_name}>{a.original_name}</span>
                      <span className="sign-reading-size">{formatBytes(a.size_bytes)}</span>
                    </a>
                  ))}
                </div>
              </div>
            ) : null}
            {isApprover ? (
              <div className={cx("sign-field-card approval-card", "is-approval")} id="sf-approval">
                <div className="sfc-head">
                  <div><span className="sfc-label">{t("signing.approvalTitle", {}, "审批意见")}</span><span className="sfc-type">审批动作</span></div>
                </div>
                <p className="sfc-help">{t("signing.approvalHelp", {}, "请明确选择同意或拒绝；拒绝后流程将终止。")}</p>
                <Textarea rows={3} value={approvalComment} onChange={(e) => setApprovalComment(e.target.value)} placeholder={t("signing.approvalCommentPlaceholder", {}, "可填写你的意见或附加说明。")} maxLength={1000} disabled={!editable} />
                <span className="field-hint">{t("signing.approvalComment", {}, "审批意见（选填）")}</span>
              </div>
            ) : null}
            {isReviewer ? (
              <div className={cx("sign-field-card approval-card", "is-approval")} id="sf-reviewer">
                <div className="sfc-head">
                  <div><span className="sfc-label">{t("signing.reviewerTitle", {}, "审阅确认")}</span><span className="sfc-type">审阅动作</span></div>
                </div>
                <p className="sfc-help">{t("signing.reviewerHelp", {}, "请查阅文档后点击「确认已审阅」；无需手写签名，确认后流程将继续。")}</p>
              </div>
            ) : null}
            {orderedFields.length === 0 && !isApprover && !isReviewer ? <p className="muted small">这封信封没有需要你填写的字段。</p> : null}
            {orderedFields.map((f) => {
              const err = fieldErrors[f.id!];
              const active = activeFieldId === f.id;
              const sig = f.type === "signature" || f.type === "initial" ? signatures[f.type] : null;
              const val = values[f.id!];
              return (
                <div
                  key={f.id}
                  id={`sf-${f.id}`}
                  className={cx("sign-field-card", active && "is-active", err && "has-error")}
                  onClick={() => setActiveFieldId(f.id || null)}
                >
                  <div className="sfc-head">
                    <div>
                      <span className="sfc-label">{f.label}{f.required ? <em> *</em> : <em className="optional"> 选填</em>}</span>
                      <span className="sfc-type">{config.fieldDefinitions[f.type]?.label || f.type} · 第 {f.page_number} 页</span>
                    </div>
                    {active ? <span className="sfc-current">当前</span> : null}
                  </div>
                  {f.type === "signature" || f.type === "initial" ? (
                    <div className="sig-picker">
                      {sig ? (
                        <div className="sig-thumb">{sigNode(f.type as "signature" | "initial", sig)}</div>
                      ) : (
                        <div className="sig-empty"><PenLine size={18} /><span>{t("signing.optionalSign", {}, "未手写签名（可选，确认时自动生成电子签名）")}</span></div>
                      )}
                      <div className="sig-actions">
                        {sig ? <span className="sig-method">{sig.method === "drawn" ? "手写绘制" : sig.method === "typed" ? "键入样式" : "上传图片"}</span> : <span />}
                        <button type="button" className="link-btn" disabled={!editable} onClick={(e) => { e.stopPropagation(); setAdoptKind(f.type as "signature" | "initial"); }}>
                          {sig ? t("signing.adoptAgain", {}, "更改签名") : t("signing.chooseSign", {}, "点击设置签名")}
                        </button>
                      </div>
                      {!sig ? <p className="fine-print">{t("signing.optionalSignHelp", {}, "不强制手写签名；可点击设置，也可直接完成确认，系统会按你的验证身份自动生成电子签名。")}</p> : null}
                    </div>
                  ) : f.type === "date" ? (
                    <div className="sfc-static">
                      <span>{f.date_preview || ctx.server_date}</span>
                      <small>{f.date_format || DEFAULT_DATE_FORMAT} · {t("signing.dateAuto", {}, "完成签署时自动填入")}</small>
                    </div>
                  ) : f.type === "attachment" ? (
                    <div className="sf-attachment">
                      {ctx.attachments?.[f.id!] ? (
                        <div className="sf-attachment-file">
                          <FileText size={15} />
                          <a href={ctx.attachments[f.id!].url} target="_blank" rel="noreferrer" download>{ctx.attachments[f.id!].original_name}</a>
                          <span>{Math.max(1, Math.ceil((ctx.attachments[f.id!].size_bytes || 0) / 1024))} KB</span>
                        </div>
                      ) : ctx.pending_attachments?.[f.id!] ? (
                        <div className="sf-attachment-pending" role="status">
                          <LoaderCircle className="spin" size={15} />
                          <span>{t("signing.attachmentScanning", {}, "正在安全扫描…")} · {ctx.pending_attachments[f.id!].original_name}</span>
                        </div>
                      ) : ctx.rejected_attachments?.[f.id!] ? (
                        <div className="sf-attachment-rejected" role="alert">
                          <AlertTriangle size={15} />
                          <span>{ctx.rejected_attachments[f.id!].scan_status === "infected" ? t("signing.attachmentRejected", {}, "附件未通过安全扫描，请更换文件") : t("signing.attachmentScanFailed", {}, "扫描服务暂不可用，请稍后重试")} · {ctx.rejected_attachments[f.id!].original_name}</span>
                        </div>
                      ) : <span className="muted small">{t("signing.attachmentEmpty", {}, "尚未上传附件")}</span>}
                      <label className={cx("btn btn-outline btn-sm", (!editable || f.readonly) && "is-disabled")}>
                        <Upload size={14} /> {attachmentBusy === f.id ? "上传中…" : ctx.attachments?.[f.id!] || ctx.rejected_attachments?.[f.id!] ? t("signing.attachmentReplace", {}, "更换附件") : t("signing.attachmentUpload", {}, "上传附件")}
                        <input
                          type="file"
                          hidden
                          disabled={!editable || f.readonly || attachmentBusy === f.id}
                          accept=".pdf,.png,.jpg,.jpeg,.webp,.txt,.docx"
                          onChange={(e) => { const file = e.target.files?.[0]; if (file) void uploadAttachment(f, file); e.target.value = ""; }}
                        />
                      </label>
                      <span className="field-hint">支持 PDF / PNG / JPG / WEBP / TXT / DOCX；上传后自动进行安全扫描</span>
                    </div>
                  ) : f.type === "checkbox" ? (
                    <label className="sf-check">
                      <input type="checkbox" id={`sf-input-${f.id}`} checked={Boolean(val)} disabled={!editable || f.readonly} onChange={(e) => updateValue(f, e.target.checked)} />
                      <span>{f.options?.[0] || f.placeholder || f.label}</span>
                    </label>
                  ) : f.type === "radio" ? (
                    <div className="sf-radio-group" role="radiogroup" aria-label={f.label}>
                      {(f.options || []).map((opt) => (
                        <label key={opt} className={cx("sf-radio", val === opt && "is-selected")}>
                          <input type="radio" name={`radio-${f.id}`} checked={val === opt} disabled={!editable || f.readonly} onChange={() => updateValue(f, opt)} />
                          <span>{opt}</span>
                        </label>
                      ))}
                    </div>
                  ) : f.type === "dropdown" ? (
                    <select id={`sf-input-${f.id}`} className="select" value={val ?? ""} disabled={!editable || f.readonly} onChange={(e) => updateValue(f, e.target.value)}>
                      <option value="">{t("signing.selectOption", {}, "请选择…")}</option>
                      {(f.options || []).map((o) => <option key={o} value={o}>{o}</option>)}
                    </select>
                  ) : (
                    <input
                      id={`sf-input-${f.id}`}
                      className="input"
                      type={f.type === "number" ? "number" : f.type === "email" ? "email" : "text"}
                      inputMode={f.type === "number" ? "decimal" : f.type === "email" ? "email" : undefined}
                      value={val ?? ""}
                      disabled={!editable || f.readonly}
                      placeholder={f.readonly ? "只读字段" : f.placeholder || `请输入${f.label}`}
                      maxLength={f.validation?.maxLength || undefined}
                      onChange={(e) => updateValue(f, e.target.value)}
                    />
                  )}
                  {err ? <span className="field-error" role="alert">{err}</span> : null}
                </div>
              );
            })}
            {serverErrors.length ? (
              <div className="notice notice-error"><AlertTriangle size={16} /><div><ul>{serverErrors.map((m, i) => <li key={i}>{m}</li>)}</ul></div></div>
            ) : null}
          </div>
          <div className="sign-rail-foot">
            <Button variant="ghost" size="sm" icon={<Save size={15} />} onClick={() => void saveAndExit()} loading={saveExitBusy} disabled={!editable}>
              {t("signing.saveExit", {}, "暂存并退出")}
            </Button>
            <Button variant="primary" icon={<Check size={16} />} onClick={tryFinish} disabled={!editable}>
              {isApprover ? t("signing.approve", {}, "同意") + "并完成" : isReviewer ? t("signing.reviewerFinish", {}, "确认已审阅") : t("signing.finish", {}, "完成签署")}
            </Button>
          </div>
        </aside>
      </div>

      <div className="sign-mobile-bar">
        <Button variant="ghost" size="sm" icon={<Save size={15} />} onClick={() => void saveAndExit()} loading={saveExitBusy} disabled={!editable}>{t("signing.saveExit", {}, "暂存并退出")}</Button>
        <Button variant="primary" onClick={tryFinish} disabled={!editable} icon={<Check size={16} />}>
          {isApprover ? t("signing.approve", {}, "同意") + "并完成" : isReviewer ? t("signing.reviewerFinish", {}, "确认已审阅") : t("signing.finish", {}, "完成签署")}
        </Button>
      </div>

      {savedExit ? (
        <div className="saved-overlay" role="status">
          <div className="saved-card">
            <div className="saved-icon"><Check size={26} /></div>
            <h2 className="display">{t("signing.savedTitle", {}, "已暂存")}</h2>
            <p>{t("signing.savedHelp", {}, "已填写内容已保存，可关闭页面，之后从原邮件链接继续。")}</p>
            <div className="saved-actions">
              <Button variant="outline" onClick={() => void continueEditing()}>继续填写</Button>
              <Button variant="primary" onClick={() => window.close()}>关闭页面</Button>
            </div>
          </div>
        </div>
      ) : null}

      {adoptKind ? (
        <AdoptSignatureModal
          open={Boolean(adoptKind)}
          kind={adoptKind}
          ctx={ctx}
          onClose={() => setAdoptKind(null)}
          onAdopted={onAdopted}
        />
      ) : null}

      <Modal
        open={confirmOpen}
        onClose={() => !submitting && setConfirmOpen(false)}
        title={isReviewer ? t("signing.reviewerConfirmTitle", {}, "确认已完成审阅？") : t("signing.finishConfirmTitle", {}, "确认完成本次签署？")}
        eyebrow={isApprover ? "APPROVE" : isReviewer ? "REVIEW" : "FINISH"}
        size="sm"
        footer={
          <>
            <Button variant="outline" onClick={() => setConfirmOpen(false)} disabled={submitting}>{t("signing.cancel", {}, "再检查一下")}</Button>
            <Button variant="seal" onClick={() => void submitComplete()} loading={submitting} disabled={Boolean(ctx?.intent?.required) && !intentChecked}>{submitting ? t("signing.submitting", {}, "正在提交…") : isApprover ? t("signing.approve", {}, "同意") + "并提交" : isReviewer ? t("signing.reviewerFinish", {}, "确认已审阅") : t("signing.finishConfirm", {}, "确认并完成")}</Button>
          </>
        }
      >
        <p>{t("signing.finishConfirmHelp", {}, "确认后，你填写的字段与签名将被封存，不能在此信封中修改。")}</p>
        <div className="confirm-summary">
          <div><span>参与方</span><strong>{ctx.recipient.name}（{roleLabel(ctx.recipient.role)}）</strong></div>
          <div><span>已填字段</span><strong>{totalFields} 项</strong></div>
          <div><span>已采用签名</span><strong>{Object.keys(signatures).length > 0 ? Object.keys(signatures).map((k) => (k === "signature" ? "签名" : "首字母")).join("、") : "未手写（确认时自动生成电子签名）"}</strong></div>
          {isApprover ? <div><span>审批决定</span><strong>同意</strong></div> : null}
          {isReviewer ? <div><span>审阅动作</span><strong>确认已审阅</strong></div> : null}
        </div>
        {ctx?.intent?.required ? (
          <div className="intent-block">
            <p className="intent-text">{ctx.intent.text || "我确认已审阅本信封的全部文档，并有意以电子签名签署或确认本文件。"}</p>
            <label className="consent-check intent-check">
              <input type="checkbox" checked={intentChecked} onChange={(e) => setIntentChecked(e.target.checked)} />
              <span>{t("signing.intent.checkbox", {}, "我确认已审阅文档，并有意以电子签名签署本文件。")}</span>
            </label>
            <p className="fine-print">{t("signing.intent.help", {}, "你的确认将连同时间、IP 与意图声明摘要写入证据链。")}</p>
          </div>
        ) : null}
        {serverErrors.length ? (
          <div className="notice notice-error"><AlertTriangle size={16} /><div><ul>{serverErrors.map((m, i) => <li key={i}>{m}</li>)}</ul></div></div>
        ) : null}
      </Modal>

      <Modal
        open={declineOpen}
        onClose={() => !declineBusy && setDeclineOpen(false)}
        title={isApprover ? t("signing.reject", {}, "拒绝") + "这封信封？" : t("signing.declineTitle", {}, "拒绝签署这封信封？")}
        eyebrow="DECLINE"
        size="sm"
        footer={
          <>
            <Button variant="outline" onClick={() => setDeclineOpen(false)} disabled={declineBusy}>{t("common.cancel", {}, "取消")}</Button>
            <Button variant="danger" onClick={() => void doDecline()} loading={declineBusy}>{declineBusy ? t("signing.declining", {}, "正在提交…") : t("signing.declineConfirm", {}, "确认拒绝")}</Button>
          </>
        }
      >
        <p>{t("signing.declineHelp", {}, "拒绝将终止整份流程，其他参与方将无法继续签署。请填写原因。")}</p>
        <Field label={t("signing.declineReason", {}, "拒绝原因")} error={declineReason.length > 0 && declineReason.trim().length < 10 ? "至少 10 个字" : undefined}>
          <Textarea rows={4} value={declineReason} onChange={(e) => setDeclineReason(e.target.value)} placeholder={t("signing.declineReasonPlaceholder", {}, "请说明拒绝的原因（至少 10 个字）。")} maxLength={500} data-autofocus />
        </Field>
        {serverErrors.length ? <div className="notice notice-error"><AlertTriangle size={16} /><div><ul>{serverErrors.map((m, i) => <li key={i}>{m}</li>)}</ul></div></div> : null}
      </Modal>

      <div className="sign-decline-fab">
        <button type="button" className="link-btn danger" onClick={() => { setServerErrors([]); setDeclineOpen(true); }} disabled={!editable}>
          {isApprover ? t("signing.reject", {}, "拒绝") : t("signing.decline", {}, "拒绝签署")}
        </button>
      </div>
    </div>
  );
}

function consentRequired(ctx: SignCtx): boolean {
  return ctx.consent?.required !== false;
}
