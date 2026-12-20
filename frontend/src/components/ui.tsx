import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, Check, Copy, LoaderCircle, X } from "lucide-react";
import { useConfig } from "../config/ConfigProvider";
import { ApiError } from "../lib/api";
import { cx } from "../lib/format";

export function SealLogo({ size = 40, light = false }: { size?: number; light?: boolean }) {
  const { config } = useConfig();
  const logoSha = String(config.params.brandLogoBlobSha256 || "");
  if (/^[0-9a-f]{64}$/.test(logoSha)) {
    return (
      <img
        src={`/api/v1/config/public/brand-logo?v=${logoSha.slice(0, 8)}`}
        width={size}
        height={size}
        alt={config.params.brandWordmark || config.params.brandName || "品牌 Logo"}
        className={`seal-logo brand-logo-img${light ? " is-light" : ""}`}
        style={{ width: size, height: size }}
      />
    );
  }
  const mark = String(config.params.brandMark || "契").slice(0, 2) || "契";
  const fontSize = mark.length > 1 ? 15 : 23;
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" className="seal-logo">
      <rect x="3" y="3" width="42" height="42" rx="5" fill="var(--seal)" />
      <rect x="7.5" y="7.5" width="33" height="33" rx="2.5" fill="none" stroke={light ? "#FBF4E8" : "#FBF9F4"} strokeWidth="1.4" />
      <rect x="10.5" y="10.5" width="27" height="27" rx="1.5" fill="none" stroke={light ? "#FBF4E8" : "#FBF9F4"} strokeWidth="0.7" opacity="0.65" />
      <text x="24" y={mark.length > 1 ? "30.4" : "33.2"} textAnchor="middle" fontSize={fontSize} fontFamily="'Noto Serif SC', 'Songti SC', serif" fontWeight="700" fill={light ? "#FBF4E8" : "#FBF9F4"}>{mark}</text>
    </svg>
  );
}

type ButtonVariant = "primary" | "seal" | "ghost" | "outline" | "danger" | "text";
export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: "sm" | "md" | "lg";
  loading?: boolean;
  icon?: React.ReactNode;
}
export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "primary", size = "md", loading = false, icon, className, children, disabled, ...rest },
  ref
) {
  return (
    <button ref={ref} className={cx("btn", `btn-${variant}`, `btn-${size}`, loading && "is-loading", className)} disabled={disabled || loading} {...rest}>
      {loading ? <LoaderCircle size={16} className="spin" /> : icon ? <span className="btn-icon">{icon}</span> : null}
      <span>{children}</span>
    </button>
  );
});

export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(function Input(
  { className, ...rest },
  ref
) {
  return <input ref={ref} className={cx("input", className)} {...rest} />;
});

export const Textarea = React.forwardRef<HTMLTextAreaElement, React.TextareaHTMLAttributes<HTMLTextAreaElement>>(function Textarea(
  { className, ...rest },
  ref
) {
  return <textarea ref={ref} className={cx("textarea", className)} {...rest} />;
});

export const Select = React.forwardRef<HTMLSelectElement, React.SelectHTMLAttributes<HTMLSelectElement>>(function Select(
  { className, children, ...rest },
  ref
) {
  return (
    <select ref={ref} className={cx("select", className)} {...rest}>
      {children}
    </select>
  );
});

export function Field({
  label,
  hint,
  error,
  children,
  className,
  optional,
}: {
  label?: React.ReactNode;
  hint?: React.ReactNode;
  error?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  optional?: boolean;
}) {
  return (
    <label className={cx("field", Boolean(error) && "has-error", className)}>
      {label ? (
        <span className="field-label">
          {label}
          {optional ? <em className="field-optional">选填</em> : null}
        </span>
      ) : null}
      {children}
      {error ? <span className="field-error" role="alert">{error}</span> : hint ? <span className="field-hint">{hint}</span> : null}
    </label>
  );
}

export function StatusBadge({ status, kind = "envelope", dot = true }: { status: string; kind?: "envelope" | "recipient"; dot?: boolean }) {
  const { statusMeta } = useConfig();
  const meta = statusMeta(kind, status);
  return (
    <span className={cx("status-badge", `tone-${meta.tone}`)} title={meta.description}>
      {dot ? <span className="status-dot" /> : null}
      {meta.label}
    </span>
  );
}

export function Spinner({ label, center = true }: { label?: string; center?: boolean }) {
  return (
    <div className={cx("spinner-wrap", center && "is-center")} role="status">
      <LoaderCircle size={22} className="spin" />
      {label ? <span>{label}</span> : null}
    </div>
  );
}

export function EmptyState({
  seal,
  title,
  desc,
  action,
}: {
  seal?: React.ReactNode;
  title: string;
  desc?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="empty-state">
      {seal ? <div className="empty-seal">{seal}</div> : null}
      <h3>{title}</h3>
      {desc ? <p>{desc}</p> : null}
      {action ? <div className="empty-action">{action}</div> : null}
    </div>
  );
}

export function ErrorNotice({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  let title = "操作未完成";
  let detail = "请稍后重试。";
  let items: string[] = [];
  if (error instanceof ApiError) {
    detail = error.detail;
    items = error.errors.map((e) => e.message).filter(Boolean);
  } else if (error instanceof Error) {
    detail = error.message;
  } else if (typeof error === "string") {
    detail = error;
  }
  return (
    <div className="notice notice-error" role="alert">
      <AlertCircle size={18} />
      <div>
        <strong>{title}</strong>
        <p>{detail}</p>
        {items.length > 0 ? (
          <ul>
            {items.slice(0, 6).map((m, i) => (
              <li key={i}>{m}</li>
            ))}
          </ul>
        ) : null}
        {onRetry ? (
          <button type="button" className="link-btn" onClick={onRetry}>
            重试
          </button>
        ) : null}
      </div>
    </div>
  );
}

export function Modal({
  open,
  onClose,
  title,
  eyebrow,
  children,
  footer,
  size = "md",
  closable = true,
}: {
  open: boolean;
  onClose?: () => void;
  title?: React.ReactNode;
  eyebrow?: React.ReactNode;
  children: React.ReactNode;
  footer?: React.ReactNode;
  size?: "sm" | "md" | "lg" | "xl";
  closable?: boolean;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && closable && onClose) onClose();
    };
    document.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const timer = window.setTimeout(() => {
      const target = dialogRef.current?.querySelector<HTMLElement>("[data-autofocus], input:not([type=hidden]), textarea, select, button:not(.modal-close)");
      target?.focus();
    }, 60);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
      window.clearTimeout(timer);
    };
  }, [open, closable, onClose]);
  if (!open) return null;
  return createPortal(
    <div className={cx("modal-backdrop")} onMouseDown={(e) => e.target === e.currentTarget && closable && onClose?.()}>
      <div className={cx("modal", `modal-${size}`)} role="dialog" aria-modal="true" ref={dialogRef} aria-label={typeof title === "string" ? title : "对话框"}>
        {eyebrow ? <div className="eyebrow modal-eyebrow">{eyebrow}</div> : null}
        <div className="modal-head">
          {title ? <h2 className="modal-title">{title}</h2> : <span />}
          {closable && onClose ? (
            <button type="button" className="icon-btn modal-close" onClick={onClose} aria-label="关闭">
              <X size={18} />
            </button>
          ) : null}
        </div>
        <div className="modal-body">{children}</div>
        {footer ? <div className="modal-foot">{footer}</div> : null}
      </div>
    </div>,
    document.body
  );
}

interface ToastItem {
  id: number;
  message: string;
  tone: "success" | "error" | "info";
}
const ToastContext = createContext<{ push: (message: string, tone?: ToastItem["tone"]) => void } | null>(null);

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const push = useCallback((message: string, tone: ToastItem["tone"] = "success") => {
    const id = Date.now() + Math.random();
    setItems((prev) => [...prev.slice(-3), { id, message, tone }]);
    window.setTimeout(() => setItems((prev) => prev.filter((x) => x.id !== id)), 4200);
  }, []);
  const value = useMemo(() => ({ push }), [push]);
  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="toast-stack" aria-live="polite">
        {items.map((t) => (
          <div key={t.id} className={cx("toast", `toast-${t.tone}`)}>
            {t.tone === "success" ? <Check size={16} /> : t.tone === "error" ? <AlertCircle size={16} /> : null}
            <span>{t.message}</span>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error("useToast must be used within ToastProvider");
  return ctx;
}

export function CopyButton({ text, label = "复制", className, onCopied }: { text: string; label?: string; className?: string; onCopied?: () => void }) {
  const [copied, setCopied] = useState(false);
  const { push } = useToast();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    setCopied(true);
    push("已复制", "success");
    onCopied?.();
    window.setTimeout(() => setCopied(false), 1800);
  };
  return (
    <button type="button" className={cx("btn btn-outline btn-sm", className)} onClick={copy}>
      {copied ? <Check size={14} /> : <Copy size={14} />}
      <span>{copied ? "已复制" : label}</span>
    </button>
  );
}

export function Toggle({
  checked,
  onChange,
  disabled,
  label,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  label?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={cx("toggle", checked && "is-on")}
      onClick={() => onChange(!checked)}
    >
      <span className="toggle-thumb" />
    </button>
  );
}

export function SectionTitle({ eyebrow, title, desc, right }: { eyebrow?: string; title: React.ReactNode; desc?: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="section-head">
      <div>
        {eyebrow ? <div className="eyebrow">{eyebrow}</div> : null}
        <h2 className="section-title">{title}</h2>
        {desc ? <p className="section-desc">{desc}</p> : null}
      </div>
      {right ? <div className="section-right">{right}</div> : null}
    </div>
  );
}
