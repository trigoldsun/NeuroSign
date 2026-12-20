export interface FieldFormatOption {
  value: string;
  label: string;
}

export const DATE_FORMAT_OPTIONS: FieldFormatOption[] = [
  { value: "YYYY-MM-DD HH:mm:ss UTC", label: "完整 UTC 时间（年-月-日 时:分:秒 UTC）" },
  { value: "YYYY年MM月DD日 HH:mm:ss", label: "中文年月日 时:分:秒" },
  { value: "YYYY年MM月DD日", label: "中文年月日" },
  { value: "YYYY-MM-DD HH:mm:ss", label: "年-月-日 时:分:秒（签署时区）" },
  { value: "YYYY-MM-DD HH:mm", label: "年-月-日 时:分" },
  { value: "YYYY-MM-DD", label: "年-月-日" },
  { value: "YYYY/MM/DD HH:mm:ss", label: "斜线日期 时:分:秒" },
  { value: "YYYY/MM/DD", label: "斜线日期" },
  { value: "MM/DD/YYYY", label: "月/日/年" },
  { value: "DD/MM/YYYY", label: "日/月/年" },
];
export const DEFAULT_DATE_FORMAT = "YYYY-MM-DD HH:mm:ss UTC";

export const SIGNATURE_STYLE_OPTIONS: FieldFormatOption[] = [
  { value: "standard", label: "普通模块签名（ElectronicSigned by / 签名 / 邮箱 / ID）" },
  { value: "detailed", label: "详细模块签名（签名者名称 / 邮箱 / 签名原因 / 签名时间 / ID）" },
];
export const DEFAULT_SIGNATURE_STYLE = "standard";

export function shortenText(text: string | null | undefined, limit: number): string {
  const value = String(text ?? "").trim();
  if (value.length <= limit) return value;
  return `${value.slice(0, Math.max(1, limit - 1))}…`;
}

export function formatStampTime(iso?: string | null): string {
  const d = iso ? new Date(iso) : new Date();
  const date = Number.isNaN(d.getTime()) ? new Date() : d;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${date.getUTCFullYear()}/${p(date.getUTCMonth() + 1)}/${p(date.getUTCDate())} | ${p(date.getUTCHours())}:${p(date.getUTCMinutes())} UTC`;
}
