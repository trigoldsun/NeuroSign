import React, { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { AlertTriangle, Check, ChevronDown, ChevronUp, Image as ImageIcon, Palette, Plus, RefreshCw, RotateCcw, Save, SlidersHorizontal, Trash2, Upload } from "lucide-react";
import { useConfig } from "../config/ConfigProvider";
import { Button, ErrorNotice, Field, Input, Modal, Select, Spinner, Textarea, Toggle, useToast } from "../components/ui";
import { ServicesConfigPanel } from "../components/ServicesConfigPanel";
import { useStepUp } from "../components/StepUp";
import { api, ApiError } from "../lib/api";
import { cx, formatDateTime } from "../lib/format";
import { DATE_FORMAT_OPTIONS, DEFAULT_DATE_FORMAT, DEFAULT_SIGNATURE_STYLE, SIGNATURE_STYLE_OPTIONS } from "../lib/fieldOptions";

type Tab = "features" | "permissions" | "params" | "services" | "copy" | "fields" | "rules" | "mappings" | "json";

const TAB_DEFS: { key: Tab; label: string }[] = [
  { key: "features", label: "功能开关" },
  { key: "permissions", label: "权限矩阵" },
  { key: "params", label: "参数" },
  { key: "services", label: "消息服务" },
  { key: "copy", label: "文案" },
  { key: "fields", label: "字段定义" },
  { key: "rules", label: "展示规则" },
  { key: "mappings", label: "数据映射" },
  { key: "json", label: "JSON 预览" },
];

const COPY_GROUPS: { key: string; match: (k: string) => boolean }[] = [
  { key: "auth", match: (k) => k.startsWith("auth.") },
  { key: "dashboard", match: (k) => k.startsWith("dashboard.") },
  { key: "envelopes", match: (k) => k.startsWith("envelopes.") },
  { key: "builder", match: (k) => k.startsWith("builder.") },
  { key: "detail", match: (k) => k.startsWith("detail.") },
  { key: "signing", match: (k) => k.startsWith("signing.") },
  { key: "verify", match: (k) => k.startsWith("verify.") },
  { key: "audit", match: (k) => k.startsWith("audit.") },
  { key: "storage", match: (k) => k.startsWith("storage.") },
  { key: "members", match: (k) => k.startsWith("members.") },
  { key: "settings", match: (k) => k.startsWith("settings.") },
  { key: "config", match: (k) => k.startsWith("config.") },
  { key: "nav", match: (k) => k.startsWith("nav.") },
  { key: "email", match: (k) => k.startsWith("email.") },
  { key: "general", match: (k) => k.startsWith("common.") || k.startsWith("brand.") },
];
function copyGroupOf(key: string): string {
  for (const g of COPY_GROUPS) if (g.match(key)) return g.key;
  return "other";
}

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v));
}

export function ConfigPage() {
  const { t, refresh: refreshPublic } = useConfig();
  const { push } = useToast();
  const { withStepUp } = useStepUp();
  const { data, isLoading, error, refetch } = useQuery({ queryKey: ["config-admin"], queryFn: () => api("/config/admin") });
  const [draft, setDraft] = useState<any>(null);
  const [dirty, setDirty] = useState(false);
  const [searchParams, setSearchParams] = useSearchParams();
  const queryTab = searchParams.get("tab");
  const tab: Tab = TAB_DEFS.some((td) => td.key === queryTab) ? (queryTab as Tab) : "features";
  const setTab = (next: Tab) => {
    const params = new URLSearchParams(searchParams);
    if (next === "features") params.delete("tab");
    else params.set("tab", next);
    setSearchParams(params, { replace: true });
  };
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [saveErrors, setSaveErrors] = useState<{ path?: string; message: string }[]>([]);
  const [copyGroup, setCopyGroup] = useState("all");
  const [copySearch, setCopySearch] = useState("");
  const [jsonText, setJsonText] = useState("");
  const [jsonError, setJsonError] = useState("");
  const [resetOpen, setResetOpen] = useState(false);
  const [logoBusy, setLogoBusy] = useState(false);

  useEffect(() => {
    if (data?.config) {
      setDraft(clone(data.config));
      setDirty(false);
      setSaveErrors([]);
    }
  }, [data]);

  useEffect(() => {
    if (tab === "json" && draft) {
      setJsonText(JSON.stringify(draft, null, 2));
      setJsonError("");
    }
  }, [tab]);

  const patch = (fn: (d: any) => void) => {
    setDraft((prev: any) => {
      const next = clone(prev);
      fn(next);
      return next;
    });
    setDirty(true);
  };
  const errorFor = (path: string) => saveErrors.find((e) => e.path === path)?.message;

  const copyStats = useMemo(() => {
    if (!draft) return { groups: [] as { key: string; count: number }[], keys: [] as string[] };
    const counts: Record<string, number> = {};
    for (const k of Object.keys(draft.copy || {})) {
      const g = copyGroupOf(k);
      counts[g] = (counts[g] || 0) + 1;
    }
    const groups = [{ key: "all", count: Object.keys(draft.copy || {}).length }, ...COPY_GROUPS.map((g) => ({ key: g.key, count: counts[g.key] || 0 })), { key: "other", count: counts.other || 0 }].filter((g) => g.count > 0 || g.key === "all");
    let keys = Object.keys(draft.copy || {});
    if (copyGroup !== "all") keys = keys.filter((k) => copyGroupOf(k) === copyGroup);
    if (copySearch.trim()) {
      const term = copySearch.trim().toLowerCase();
      keys = keys.filter((k) => k.toLowerCase().includes(term) || String(draft.copy[k]).toLowerCase().includes(term));
    }
    return { groups, keys };
  }, [draft, copyGroup, copySearch]);

  if (isLoading || !draft) return <div className="page"><Spinner label="正在加载配置中心…" /></div>;
  if (error) return <div className="page"><ErrorNotice error={error} onRetry={() => void refetch()} /></div>;

  const { descriptors, revisions } = data;
  const groupLabel = (key: string) => t(`config.copyGroup.${key}`, {}, key === "general" ? "通用" : key === "other" ? "其他" : key === "all" ? "全部" : key);

  const save = async () => {
    setSaving(true);
    setSaveErrors([]);
    try {
      const res = await withStepUp(() => api("/config/admin", { method: "PUT", body: JSON.stringify(draft) }));
      push(t("config.saved", { version: res.version }, `配置已保存（版本 ${res.version}）。`), "success");
      setDirty(false);
      await refetch();
      await refreshPublic();
    } catch (e) {
      if (e instanceof ApiError && e.code === "step_up_required") return;
      if (e instanceof ApiError) {
        setSaveErrors(e.errors.length ? e.errors : [{ message: e.detail }]);
      } else {
        setSaveErrors([{ message: "保存失败，请稍后重试" }]);
      }
      push("配置校验未通过", "error");
    } finally {
      setSaving(false);
    }
  };

  const reset = async () => {
    setResetting(true);
    try {
      await withStepUp(() => api("/config/admin/reset", { method: "POST", body: JSON.stringify({}) }));
      setResetOpen(false);
      setDirty(false);
      await refetch();
      await refreshPublic();
      push(t("config.resetDone", {}, "已恢复默认配置。"), "success");
    } catch (e) {
      if (!(e instanceof ApiError && e.code === "step_up_required")) push(e instanceof ApiError ? e.detail : "恢复默认失败", "error");
    } finally {
      setResetting(false);
    }
  };

  const uploadLogo = async (file: File) => {
    setLogoBusy(true);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const res = await withStepUp(() => api<{ sha256: string; url: string; size_bytes: number }>("/config/admin/brand-logo", { method: "POST", body: fd }));
      patch((d) => { d.params.brandLogoBlobSha256 = res.sha256; });
      push("Logo 已上传，请点击保存配置生效。", "success");
    } catch (e) {
      if (!(e instanceof ApiError && e.code === "step_up_required")) push(e instanceof ApiError ? e.detail : "Logo 上传失败", "error");
    } finally {
      setLogoBusy(false);
    }
  };

  const updateFieldDef = (type: string, updater: (def: any) => void) => patch((d) => updater(d.fieldDefinitions[type]));

  const folders = Array.from(new Set<string>((descriptors.params || []).map((p: any) => String(p.group))));

  const applyJson = () => {
    try {
      const parsed = JSON.parse(jsonText);
      setDraft(parsed);
      setDirty(true);
      setJsonError("");
      push("已应用到草稿，请点击保存配置", "info");
    } catch (e) {
      setJsonError("JSON 格式无效：" + (e instanceof Error ? e.message : ""));
    }
  };

  const updateRule = (idx: number, updater: (rule: any) => void) => patch((d) => updater(d.displayRules[idx]));

  const statusKeys = ["draft", "sent", "delivered", "correcting", "completed", "declined", "voided", "expired"];
  const paramKeys = (descriptors.params || []).map((p: any) => p.key);
  const featureKeys = (descriptors.features || []).map((f: any) => f.key);
  const conditionOptions = (kind: string) =>
    kind === "feature" ? featureKeys : kind === "param" ? paramKeys : [...statusKeys, "recipient"];

  return (
    <div className="page config-page">
      <div className="page-head">
        <div>
          <div className="eyebrow">CONFIGURATION AS DATA</div>
          <h1 className="display page-title">{t("config.title", {}, "配置中心")}</h1>
          <p className="page-sub">{t("config.subtitle", {}, "功能开关、参数、文案、字段与展示规则都在这里调整，保存后即时生效，无需改代码。")}</p>
        </div>
        {tab !== "services" ? (
          <div className="config-head-actions">
            <Button variant="outline" icon={<RotateCcw size={15} />} onClick={() => setResetOpen(true)}>{t("config.reset", {}, "恢复默认配置")}</Button>
            <Button variant="primary" icon={<Save size={15} />} loading={saving} onClick={() => void save()} disabled={!dirty}>{t("config.save", {}, "保存配置")}</Button>
          </div>
        ) : null}
      </div>

      {tab !== "services" ? (
        <>
          <div className="config-statusbar">
            <div className="config-version"><SlidersHorizontal size={15} /> {t("config.version", { version: data.version }, `当前生效版本：v${data.version}`)}{dirty ? <span className="dirty-dot">{t("config.unsaved", {}, "有未保存的更改")}</span> : <span className="synced"><Check size={13} /> {t("config.inSync", {}, "当前配置已是最新")}</span>}</div>
            <span className="muted small">{t("config.help", {}, "字段结构由后端模型校验；非法值会被拒绝并指出位置。")}</span>
          </div>

          {saveErrors.length ? (
            <div className="notice notice-error" role="alert">
              <AlertTriangle size={18} />
              <div>
                <strong>{t("config.validationFailed", {}, "校验未通过，请修正后再保存。")}</strong>
                <ul>{saveErrors.map((er, i) => <li key={i}>{er.path ? <code>{er.path}</code> : null} {er.message}</li>)}</ul>
              </div>
            </div>
          ) : null}
        </>
      ) : null}

      <div className="config-tabs" role="tablist">
        {TAB_DEFS.map((td) => (
          <button key={td.key} type="button" role="tab" aria-selected={tab === td.key} className={cx("tab", tab === td.key && "is-active")} onClick={() => setTab(td.key)}>
            {t(`config.tabs.${td.key}`, {}, td.label)}
          </button>
        ))}
      </div>

      <div className="config-layout">
        {tab === "services" ? (
          <ServicesConfigPanel />
        ) : (
        <section className="panel config-main">
          {tab === "features" ? (
            <div className="config-section">
              <div className="config-section-head"><h2>功能开关</h2><p>关闭后同时隐藏界面入口并在服务端拒绝相关操作。演示收件箱还要求服务端 DEMO_MODE=true。</p></div>
              <div className="feature-list">
                {(descriptors.features || []).map((f: any) => (
                  <div key={f.key} className="feature-row">
                    <div>
                      <strong>{f.label} <code className="mono key-code">{f.key}</code></strong>
                      <p>{f.description}</p>
                    </div>
                    <Toggle checked={Boolean(draft.features[f.key])} onChange={(v) => patch((d) => { d.features[f.key] = v; })} label={f.label} />
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {tab === "permissions" ? (
            <div className="config-section permissions-section">
              <div className="config-section-head">
                <h2>{t("permissions.title", {}, "角色权限矩阵")}</h2>
                <p>{t("permissions.help", {}, "所有者始终拥有全部权限；可勾选管理员、发件人、审计员的权限点。保存后立即对后端接口与前端入口生效。")}</p>
              </div>
              <div className="notice notice-info"><strong>{t("permissions.ownerNote", {}, "所有者（owner）固定拥有全部权限，不可取消。")}</strong></div>
              <div className="perm-table-scroll">
                <table className="perm-table">
                  <thead>
                    <tr>
                      <th>权限点</th>
                      {(descriptors.permissions?.roles || []).map((r: any) => <th key={r.key}>{r.label}<code className="mono key-code">{r.key}</code></th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {(descriptors.permissions?.items || []).map((item: any) => (
                      <tr key={item.key}>
                        <td><strong>{item.label}</strong><code className="mono key-code">{item.key}</code><p className="fine-print">{item.description}</p></td>
                        {(descriptors.permissions?.roles || []).map((r: any) => {
                          const isOwner = r.key === "owner";
                          const checked = isOwner || (draft.permissions?.[r.key] || []).includes(item.key);
                          return (
                            <td key={r.key} className="perm-cell">
                              <input
                                type="checkbox"
                                aria-label={`${r.label} ${item.label}`}
                                checked={checked}
                                disabled={isOwner}
                                onChange={(e) => patch((d) => {
                                  if (!d.permissions) d.permissions = { admin: [], sender: [], auditor: [] };
                                  const list: string[] = d.permissions[r.key] || [];
                                  d.permissions[r.key] = e.target.checked ? Array.from(new Set([...list, item.key])) : list.filter((k) => k !== item.key);
                                })}
                              />
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}

          {tab === "params" ? (
            <div className="config-section">
              <div className="config-section-head"><h2>配置参数</h2><p>参数带类型与范围校验；跨字段约束（如首次提醒天数必须小于有效天数）在服务端二次校验。</p></div>
              {folders.map((folder) => (
                <div key={String(folder)} className="param-group">
                  <h3 className="param-group-title">{folder === "品牌调色板" ? <><Palette size={15} /> {folder}</> : folder}</h3>
                  {folder === "品牌调色板" ? (
                    <div className="palette-preview" aria-label={t("config.palette.preview", {}, "调色板预览")}>
                      {[
                        { key: "brandAccentColor", label: t("config.palette.primary", {}, "主色调"), fallback: "#B53A2D" },
                        { key: "brandAccentDeep", label: "主色深", fallback: "#8A2A20" },
                        { key: "brandSecondaryColor", label: t("config.palette.secondary", {}, "次色调"), fallback: "#1F3A4D" },
                        { key: "brandAuxColor", label: t("config.palette.auxiliary", {}, "辅助色调"), fallback: "#2F6B5E" },
                      ].map((item) => {
                        const val = String(draft.params[item.key] || "");
                        const ok = /^#[0-9A-Fa-f]{6}$/.test(val);
                        return (
                          <div key={item.key} className="palette-preview-item">
                            <span className="palette-chip" style={{ background: ok ? val : item.fallback }} />
                            <div><strong>{item.label}</strong><code className="mono">{ok ? val.toUpperCase() : item.fallback}</code></div>
                          </div>
                        );
                      })}
                    </div>
                  ) : null}
                  <div className="param-grid">
                    {(descriptors.params || []).filter((p: any) => p.group === folder).map((p: any) => (
                      <div key={p.key} className="param-item">
                        <div className="param-label"><strong>{p.label}</strong><code className="mono key-code">{p.key}</code></div>
                        {p.type === "logo" ? (
                          <div className="logo-param">
                            {String(draft.params[p.key] || "") && /^[0-9a-f]{64}$/.test(String(draft.params[p.key])) ? (
                              <div className="logo-param-current">
                                <img src={`/api/v1/config/public/brand-logo?v=${String(draft.params[p.key]).slice(0, 8)}`} alt="品牌 Logo 预览" />
                                <div className="logo-param-actions">
                                  <label className={cx("btn btn-outline btn-sm", logoBusy && "is-disabled")}>
                                    <Upload size={14} /> {logoBusy ? "上传中…" : t("config.logo.replace", {}, "更换 Logo")}
                                    <input type="file" hidden accept="image/png,image/webp" disabled={logoBusy} onChange={(e) => { const f = e.target.files?.[0]; if (f) void uploadLogo(f); e.target.value = ""; }} />
                                  </label>
                                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => patch((d) => { d.params[p.key] = ""; })}><Trash2 size={14} /> {t("config.logo.remove", {}, "移除 Logo")}</button>
                                </div>
                              </div>
                            ) : (
                              <label className={cx("logo-upload-box", logoBusy && "is-busy")}>
                                <ImageIcon size={20} />
                                <span>{logoBusy ? "正在上传…" : t("config.logo.upload", {}, "上传 Logo")}</span>
                                <input type="file" hidden accept="image/png,image/webp" disabled={logoBusy} onChange={(e) => { const f = e.target.files?.[0]; if (f) void uploadLogo(f); e.target.value = ""; }} />
                              </label>
                            )}
                            <span className="field-hint">{t("config.logo.hint", {}, "PNG 或 WebP，不超过 256KB；不允许 SVG。")}</span>
                          </div>
                        ) : p.type === "color" ? (
                          <div className="color-param">
                            <input
                              type="color"
                              className="color-input"
                              aria-label={p.label}
                              value={/^#[0-9A-Fa-f]{6}$/.test(String(draft.params[p.key] || "")) ? String(draft.params[p.key]) : "#B53A2D"}
                              onChange={(e) => patch((d) => { d.params[p.key] = e.target.value.toUpperCase(); })}
                            />
                            <Input
                              value={String(draft.params[p.key] ?? "")}
                              maxLength={7}
                              placeholder="#RRGGBB"
                              onChange={(e) => patch((d) => { d.params[p.key] = e.target.value.toUpperCase(); })}
                            />
                          </div>
                        ) : p.type === "bool" ? (
                          <Toggle checked={Boolean(draft.params[p.key])} onChange={(v) => patch((d) => { d.params[p.key] = v; })} label={p.label} />
                        ) : p.type === "string" ? (
                          <Input value={String(draft.params[p.key] ?? "")} maxLength={p.maxLength || 200} onChange={(e) => patch((d) => { d.params[p.key] = e.target.value; })} />
                        ) : (
                          <Input
                            type="number"
                            min={p.min}
                            max={p.max}
                            step={p.type === "number" ? 0.5 : 1}
                            value={draft.params[p.key] ?? ""}
                            onChange={(e) => patch((d) => { d.params[p.key] = e.target.value === "" ? "" : Number(e.target.value); })}
                          />
                        )}
                        <span className="field-hint">
                          {p.type === "logo" ? "PNG / WebP · ≤256KB" : p.type === "color" ? "十六进制 #RRGGBB；保存后即时应用主题变量" : p.type === "bool" ? "开 / 关" : p.type === "string" ? `最多 ${p.maxLength || 200} 字` : `${p.type === "int" ? "整数" : "数字"} · ${p.min}–${p.max}`}
                        </span>
                        {errorFor(`params.${p.key}`) ? <span className="field-error">{errorFor(`params.${p.key}`)}</span> : null}
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          ) : null}

          {tab === "copy" ? (
            <div className="config-section">
              <div className="config-section-head"><h2>文案内容</h2><p>覆盖登录、工作台、设计器、签署仪式与邮件模板。支持 <code>{"{变量}"}</code> 占位符；缺失的键会回退到内置文案。</p></div>
              <div className="copy-toolbar">
                <Select value={copyGroup} onChange={(e) => setCopyGroup(e.target.value)} aria-label="文案分组">
                  {copyStats.groups.map((g) => <option key={g.key} value={g.key}>{groupLabel(g.key)}（{g.count}）</option>)}
                </Select>
                <Input value={copySearch} onChange={(e) => setCopySearch(e.target.value)} placeholder="搜索键名或文案内容…" aria-label="搜索文案" />
              </div>
              <div className="copy-list">
                {copyStats.keys.map((key) => (
                  <div key={key} className="copy-row">
                    <div className="copy-key"><code className="mono">{key}</code><span>{groupLabel(copyGroupOf(key))}</span></div>
                    <Textarea
                      rows={key.includes(".body") || key.includes("Help") || key.includes("legalNote") || key.includes("help") ? 3 : 1}
                      value={draft.copy[key] ?? ""}
                      onChange={(e) => patch((d) => { d.copy[key] = e.target.value; })}
                    />
                    {errorFor(`copy.${key}`) ? <span className="field-error">{errorFor(`copy.${key}`)}</span> : null}
                  </div>
                ))}
                {copyStats.keys.length === 0 ? <p className="muted">没有匹配的文案键。</p> : null}
              </div>
            </div>
          ) : null}

          {tab === "fields" ? (
            <div className="config-section">
              <div className="config-section-head"><h2>字段定义</h2><p>控制字段面板的显隐、排序、默认必填/只读、默认尺寸、默认选项与校验规则；已创建字段保留自身快照，不受配置变更影响。</p></div>
              <div className="notice notice-info"><AlertTriangle size={16} /><div><p>{t("config.field.lockedNote", {}, "签名、首字母与日期由后端强制必填；签名与首字母不可只读。")}</p></div></div>
              <div className="field-def-grid">
                {(descriptors.fieldTypes || []).map((type: string) => {
                  const def = draft.fieldDefinitions[type];
                  if (!def) return null;
                  const lockedRequired = (descriptors.lockedRequired || []).includes(type);
                  const lockedNotReadonly = (descriptors.lockedNotReadonly || []).includes(type);
                  return (
                    <article key={type} className={cx("field-def-card", (!def.enabled || def.hidden) && "is-disabled")}>
                      <div className="field-def-head">
                        <div><span className="field-def-type">{type}</span><h3>{def.label || type}</h3></div>
                        <div className="field-def-toggles">
                          <label className="check-line"><input type="checkbox" checked={Boolean(def.enabled)} onChange={(e) => updateFieldDef(type, (df) => { df.enabled = e.target.checked; })} /><span>启用</span></label>
                          <label className="check-line"><input type="checkbox" checked={Boolean(def.hidden)} onChange={(e) => updateFieldDef(type, (df) => { df.hidden = e.target.checked; })} /><span>隐藏</span></label>
                        </div>
                      </div>
                      <div className="form-grid two">
                        <Field label="名称"><Input value={def.label || ""} maxLength={20} onChange={(e) => updateFieldDef(type, (df) => { df.label = e.target.value; })} /></Field>
                        <Field label="排序"><Input type="number" min={1} max={999} value={def.order ?? 10} onChange={(e) => updateFieldDef(type, (df) => { df.order = Number(e.target.value) || 1; })} /></Field>
                      </div>
                      <Field label="说明"><Input value={def.description || ""} maxLength={80} onChange={(e) => updateFieldDef(type, (df) => { df.description = e.target.value; })} /></Field>
                      <div className="form-grid two">
                        <Field label="默认宽度（0–1）"><Input type="number" min={0.02} max={1} step={0.01} value={def.defaultWidth} onChange={(e) => updateFieldDef(type, (df) => { df.defaultWidth = Number(e.target.value); })} /></Field>
                        <Field label="默认高度（0–1）"><Input type="number" min={0.02} max={1} step={0.01} value={def.defaultHeight} onChange={(e) => updateFieldDef(type, (df) => { df.defaultHeight = Number(e.target.value); })} /></Field>
                      </div>
                      <div className="checks-row">
                        <label className={cx("check-line", lockedRequired && "is-disabled")}><input type="checkbox" checked={Boolean(def.defaultRequired)} disabled={lockedRequired} onChange={(e) => updateFieldDef(type, (df) => { df.defaultRequired = e.target.checked; })} /><span>默认必填</span></label>
                        <label className={cx("check-line", lockedNotReadonly && "is-disabled")}><input type="checkbox" checked={Boolean(def.defaultReadonly)} disabled={lockedNotReadonly} onChange={(e) => updateFieldDef(type, (df) => { df.defaultReadonly = e.target.checked; })} /><span>默认只读</span></label>
                      </div>
                      {(def.options || []).length > 0 || ["radio", "dropdown", "checkbox"].includes(type) ? (
                        <Field label="默认选项（每行一个）" hint={type === "checkbox" ? "第一条将作为勾选显示文案。" : "新增单选/下拉字段时默认带入，至少保留 1 项。"}>
                          <Textarea rows={3} value={(def.options || []).join("\n")} onChange={(e) => updateFieldDef(type, (df) => { df.options = e.target.value.split("\n").map((s: string) => s.trim()).filter(Boolean); })} />
                        </Field>
                      ) : null}
                      <div className="field-def-validation">
                        <span className="props-subhead">默认校验</span>
                        <div className="form-grid three">
                          <Field label="最大长度"><Input type="number" min={0} max={2000} value={def.validation?.maxLength ?? 0} onChange={(e) => updateFieldDef(type, (df) => { df.validation = { ...(df.validation || {}), maxLength: Number(e.target.value) || 0 }; })} /></Field>
                          <Field label="最小值"><Input type="number" value={def.validation?.min ?? ""} placeholder="不限" onChange={(e) => updateFieldDef(type, (df) => { df.validation = { ...(df.validation || {}), min: e.target.value === "" ? null : Number(e.target.value) }; })} /></Field>
                          <Field label="最大值"><Input type="number" value={def.validation?.max ?? ""} placeholder="不限" onChange={(e) => updateFieldDef(type, (df) => { df.validation = { ...(df.validation || {}), max: e.target.value === "" ? null : Number(e.target.value) }; })} /></Field>
                        </div>
                        <Field label="正则表达式（可选）"><Input className="mono" value={def.validation?.pattern || ""} maxLength={200} placeholder="例如：^[A-Z]{2}-\d{4}$" onChange={(e) => updateFieldDef(type, (df) => { df.validation = { ...(df.validation || {}), pattern: e.target.value }; })} /></Field>
                      </div>
                      {type === "date" ? (
                        <Field label="默认日期格式" hint="新添加日期字段的默认格式；默认含年、月、日、时、分、秒的 UTC 时间。">
                          <Select
                            value={def.dateFormat || DEFAULT_DATE_FORMAT}
                            onChange={(e) => updateFieldDef(type, (df) => { df.dateFormat = e.target.value; })}
                          >
                            {DATE_FORMAT_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}（{o.value}）</option>)}
                          </Select>
                        </Field>
                      ) : null}
                      {type === "signature" ? (
                        <Field label="默认签名样式" hint="新添加签名字段的默认外观样式。">
                          <Select
                            value={def.signatureStyle || DEFAULT_SIGNATURE_STYLE}
                            onChange={(e) => updateFieldDef(type, (df) => { df.signatureStyle = e.target.value; })}
                          >
                            {SIGNATURE_STYLE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                          </Select>
                        </Field>
                      ) : null}
                      {errorFor(`fieldDefinitions.${type}`) ? <span className="field-error">{errorFor(`fieldDefinitions.${type}`)}</span> : null}
                    </article>
                  );
                })}
              </div>
            </div>
          ) : null}

          {tab === "rules" ? (
            <div className="config-section">
              <div className="config-section-head"><h2>展示规则</h2><p>规则按顺序评估：条件命中后将 <code>effect.hide</code> 中的值隐藏。目标支持验证方式、收件人角色、导航与页面区块。</p></div>
              <div className="rules-list">
                {(draft.displayRules || []).map((rule: any, idx: number) => {
                  const condKind = rule.when?.feature !== undefined ? "feature" : rule.when?.param !== undefined ? "param" : "status";
                  const condKey = condKind === "feature" ? rule.when.feature : condKind === "param" ? rule.when.param : rule.when.status;
                  const eq = rule.when?.equals;
                  return (
                    <article key={idx} className="rule-card">
                      <div className="rule-head">
                        <span className="rule-index">{String(idx + 1).padStart(2, "0")}</span>
                        <Input className="mono" value={rule.id} onChange={(e) => updateRule(idx, (r) => { r.id = e.target.value.replace(/[^a-zA-Z0-9_-]/g, ""); })} aria-label="规则 ID" />
                        <Select value={rule.target} onChange={(e) => updateRule(idx, (r) => { r.target = e.target.value; })} aria-label="规则目标">
                          <option value="authMethods">验证方式 authMethods</option>
                          <option value="recipientRoles">收件人角色 recipientRoles</option>
                          <option value="nav">导航 nav</option>
                          <option value="section">页面区块 section</option>
                        </Select>
                        <button type="button" className="icon-btn danger" onClick={() => patch((d) => { d.displayRules.splice(idx, 1); })} aria-label="移除规则"><Trash2 size={16} /></button>
                      </div>
                      <div className="rule-body">
                        <div className="rule-when">
                          <span className="rule-connector">当</span>
                          <Select value={condKind} onChange={(e) => {
                            const kind = e.target.value;
                            updateRule(idx, (r) => {
                              const key = conditionOptions(kind)[0];
                              r.when = { [kind]: key, equals: kind === "feature" ? true : "" };
                            });
                          }} aria-label="条件类型">
                            <option value="feature">功能开关</option>
                            <option value="param">配置参数</option>
                            <option value="status">状态 / 上下文</option>
                          </Select>
                          <Select value={condKey || ""} onChange={(e) => updateRule(idx, (r) => { r.when = { [condKind]: e.target.value, equals: r.when.equals }; })} aria-label="条件键">
                            {conditionOptions(condKind).map((k: string) => <option key={k} value={k}>{k}</option>)}
                          </Select>
                          <span className="rule-connector">等于</span>
                          {condKind === "feature" ? (
                            <Select value={String(Boolean(eq))} onChange={(e) => updateRule(idx, (r) => { r.when = { [condKind]: condKey, equals: e.target.value === "true" }; })} aria-label="条件值">
                              <option value="true">开启 true</option>
                              <option value="false">关闭 false</option>
                            </Select>
                          ) : (
                            <Input value={eq === undefined || eq === null ? "" : String(eq)} onChange={(e) => {
                              const raw = e.target.value;
                              let parsed: any = raw;
                              if (raw === "true") parsed = true;
                              else if (raw === "false") parsed = false;
                              else if (raw !== "" && !Number.isNaN(Number(raw))) parsed = Number(raw);
                              updateRule(idx, (r) => { r.when = { [condKind]: condKey, equals: parsed }; });
                            }} placeholder="比较值" aria-label="条件值" />
                          )}
                        </div>
                        <div className="rule-then">
                          <span className="rule-connector">则隐藏</span>
                          <Input value={(rule.effect?.hide || []).join(", ")} onChange={(e) => updateRule(idx, (r) => { r.effect = { ...(r.effect || {}), hide: e.target.value.split(/[,，]/).map((s) => s.trim()).filter(Boolean) }; })} placeholder="例如：storage, audit" />
                        </div>
                      </div>
                    </article>
                  );
                })}
                {(draft.displayRules || []).length === 0 ? <p className="muted">尚未配置展示规则。功能开关仍会在服务端生效。</p> : null}
              </div>
              <Button variant="outline" icon={<Plus size={15} />} onClick={() => patch((d) => { d.displayRules.push({ id: `rule-${Date.now()}`, target: "nav", when: { feature: "storageManagement", equals: false }, effect: { hide: ["storage"] } }); })}>{t("config.addRule", {}, "添加展示规则")}</Button>
              {errorFor("displayRules") ? <span className="field-error">{errorFor("displayRules")}</span> : null}
            </div>
          ) : null}

          {tab === "mappings" ? (
            <div className="config-section">
              <div className="config-section-head"><h2>数据映射</h2><p>把内部状态、角色、验证方式与事件类型映射为界面标签与语气。缺失的键会回退为原始值，不会报错。</p></div>
              {(["envelopeStatus", "recipientStatus"] as const).map((kind) => (
                <div key={kind} className="mapping-block">
                  <h3 className="param-group-title">{kind === "envelopeStatus" ? "信封状态 envelopeStatus" : "收件人状态 recipientStatus"}</h3>
                  <div className="mapping-table">
                    {Object.entries(draft.dataMappings[kind] || {}).map(([key, val]: any) => (
                      <div key={key} className="mapping-row status-map-row">
                        <code className="mono mapping-key">{key}</code>
                        <Input value={val.label || ""} placeholder="标签" maxLength={20} onChange={(e) => patch((d) => { d.dataMappings[kind][key].label = e.target.value; })} aria-label={`${key} 标签`} />
                        <Input value={val.description || ""} placeholder="说明" maxLength={120} onChange={(e) => patch((d) => { d.dataMappings[kind][key].description = e.target.value; })} aria-label={`${key} 说明`} />
                        <Select value={val.tone || "muted"} onChange={(e) => patch((d) => { d.dataMappings[kind][key].tone = e.target.value; })} aria-label={`${key} 语气`}>
                          {(descriptors.tones || []).map((tn: string) => <option key={tn} value={tn}>{tn}</option>)}
                        </Select>
                        <span className={`status-badge tone-${val.tone || "muted"}`}><span className="status-dot" />{val.label || key}</span>
                      </div>
                    ))}
                  </div>
                  {errorFor(`dataMappings.${kind}`) ? <span className="field-error">{errorFor(`dataMappings.${kind}`)}</span> : null}
                </div>
              ))}
              {(["roles", "authMethods", "events"] as const).map((kind) => (
                <div key={kind} className="mapping-block">
                  <h3 className="param-group-title">{kind === "roles" ? "角色标签 roles" : kind === "authMethods" ? "验证方式 authMethods" : "事件标签 events"}</h3>
                  <div className="mapping-table is-two">
                    {Object.entries(draft.dataMappings[kind] || {}).map(([key, val]: any) => (
                      <div key={key} className="mapping-row kv-row">
                        <code className="mono mapping-key">{key}</code>
                        <Input value={String(val ?? "")} maxLength={80} onChange={(e) => patch((d) => { d.dataMappings[kind][key] = e.target.value; })} aria-label={`${key} 标签`} />
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          ) : null}

          {tab === "json" ? (
            <div className="config-section">
              <div className="config-section-head"><h2>JSON 预览与高级编辑</h2><p>适合批量调整或新增映射键。修改后点击“应用到草稿”，再点击顶部“保存配置”才会生效并通过服务端校验。</p></div>
              <Textarea className="json-editor mono" rows={26} value={jsonText} onChange={(e) => setJsonText(e.target.value)} spellCheck={false} />
              {jsonError ? <div className="field-error">{jsonError}</div> : null}
              <div className="settings-actions"><Button variant="outline" onClick={applyJson}>应用 JSON 到草稿</Button></div>
            </div>
          ) : null}
        </section>
        )}

        <aside className="config-aside">
          <div className="panel">
            <div className="eyebrow">HOW IT WORKS</div>
            <h3>配置即数据</h3>
            <ul className="config-tips">
              <li><strong>默认配置</strong><code>config/default-config.json</code> 是唯一真源，缺失字段用默认值兜底。</li>
              <li><strong>校验</strong>后端严格校验类型、范围与枚举；非法配置不会覆盖当前生效版本。</li>
              <li><strong>即时生效</strong>保存后界面与接口立即使用新配置；已发送信封的字段与披露版本不受影响。</li>
              <li><strong>安全边界</strong>展示规则只控制界面；服务端功能门禁与不可变规则始终生效。</li>
            </ul>
          </div>
          <div className="panel">
            <div className="eyebrow">REVISIONS</div>
            <h3>最近变更</h3>
            <ul className="revision-list">
              {(revisions || []).map((r: any) => (
                <li key={r.id}>
                  <span className="rev-version">v{r.version}</span>
                  <div><strong>{r.note || "配置更新"}</strong><span>{formatDateTime(r.created_at)}</span></div>
                </li>
              ))}
            </ul>
          </div>
        </aside>
      </div>

      <Modal
        open={resetOpen}
        onClose={() => !resetting && setResetOpen(false)}
        title={t("config.reset", {}, "恢复默认配置")}
        eyebrow="RESET"
        size="sm"
        footer={
          <>
            <Button variant="outline" onClick={() => setResetOpen(false)} disabled={resetting}>取消</Button>
            <Button variant="danger" onClick={() => void reset()} loading={resetting}>{t("config.reset", {}, "恢复默认配置")}</Button>
          </>
        }
      >
        <p>{t("config.resetConfirm", {}, "确定放弃当前修改并恢复默认配置？这会生成一个新版本。")}</p>
      </Modal>
    </div>
  );
}
