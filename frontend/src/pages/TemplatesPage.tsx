import React, { useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { Download, FileSpreadsheet, LayoutTemplate, RefreshCw, Send, Trash2, UploadCloud } from "lucide-react";
import { useAuth } from "../auth/AuthProvider";
import { useConfig } from "../config/ConfigProvider";
import { Button, EmptyState, Field, Input, Modal, Select, Spinner, Textarea, useToast } from "../components/ui";
import { api, ApiError } from "../lib/api";
import { formatDateTime } from "../lib/format";

type SlotValue = { name: string; email: string; access_code?: string };

export function TemplatesPage() {
  const { t, config, feature } = useConfig();
  const { me } = useAuth();
  const { push } = useToast();
  const navigate = useNavigate();
  const [tab, setTab] = useState<"library" | "bulk">("library");
  const [busyId, setBusyId] = useState("");
  const [useTpl, setUseTpl] = useState<any | null>(null);
  const [useTitle, setUseTitle] = useState("");
  const [slotValues, setSlotValues] = useState<Record<number, SlotValue>>({});
  const [useBusy, setUseBusy] = useState(false);
  const [bulkId, setBulkId] = useState("");
  const [bulkFile, setBulkFile] = useState<File | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkResult, setBulkResult] = useState<any | null>(null);

  const canUse = Boolean(me?.permissions?.send);
  const templatesQuery = useQuery({ queryKey: ["templates"], queryFn: () => api("/templates"), enabled: feature("templates") });
  const items: any[] = templatesQuery.data?.items || [];
  const showBulk = feature("bulkSend") && canUse;

  useEffect(() => {
    if (!bulkId && items.length) setBulkId(items[0].id);
  }, [items, bulkId]);

  const canDelete = (tpl: any) => me?.role === "owner" || me?.role === "admin" || tpl.created_by === me?.user.id;
  const roleLabel = (r: string) => config.dataMappings.roles?.[r] || r;

  const openUse = async (id: string) => {
    setBusyId(id);
    try {
      const detail = await api<any>(`/templates/${id}`);
      setUseTpl(detail);
      setUseTitle(detail.snapshot?.title || detail.name);
      const initial: Record<number, SlotValue> = {};
      for (const r of detail.recipients || []) {
        initial[r.slot] = { name: r.name || "", email: r.email || "", access_code: "" };
      }
      setSlotValues(initial);
    } catch (e) {
      push(e instanceof ApiError ? e.detail : "模板加载失败", "error");
    } finally {
      setBusyId("");
    }
  };

  const submitUse = async () => {
    if (!useTpl || useBusy) return;
    setUseBusy(true);
    try {
      const recipients = (useTpl.recipients || []).map((r: any) => {
        const v = slotValues[r.slot] || { name: "", email: "" };
        return {
          slot: r.slot,
          name: v.name,
          email: v.email,
          ...(r.auth_method === "access_code" ? { access_code: v.access_code || "" } : {}),
        };
      });
      const env = await api<any>(`/templates/${useTpl.id}/use`, {
        method: "POST",
        body: JSON.stringify({ title: useTitle, recipients }),
      });
      push(t("templates.created", {}, "已从模板创建草稿信封。"), "success");
      setUseTpl(null);
      navigate(`/app/envelopes/${env.id}/build`);
    } catch (e) {
      push(e instanceof ApiError ? e.detail : "从模板创建失败", "error");
    } finally {
      setUseBusy(false);
    }
  };

  const removeTemplate = async (tpl: any) => {
    if (!window.confirm(`确定删除模板「${tpl.name}」？已创建的信封不受影响。`)) return;
    setBusyId(tpl.id);
    try {
      await api(`/templates/${tpl.id}`, { method: "DELETE" });
      push("模板已删除", "success");
      void templatesQuery.refetch();
    } catch (e) {
      push(e instanceof ApiError ? e.detail : "删除失败", "error");
    } finally {
      setBusyId("");
    }
  };

  const submitBulk = async () => {
    if (!bulkId || !bulkFile || bulkBusy) return;
    setBulkBusy(true);
    setBulkResult(null);
    try {
      const fd = new FormData();
      fd.append("file", bulkFile);
      const res = await api<any>(`/templates/${bulkId}/bulk`, { method: "POST", body: fd });
      setBulkResult(res);
      push(t("templates.bulk.done", { sent: res.sent, failed: res.failed }, `批量发送完成：成功 ${res.sent} 封，失败 ${res.failed} 封。`), res.failed ? "info" : "success");
    } catch (e) {
      push(e instanceof ApiError ? e.detail : "批量发送失败", "error");
    } finally {
      setBulkBusy(false);
    }
  };

  const selectedBulk = useMemo(() => items.find((i) => i.id === bulkId), [items, bulkId]);

  return (
    <div className="page templates-page">
      <div className="page-head">
        <div>
          <div className="eyebrow">TEMPLATES & BULK</div>
          <h1 className="display page-title">{t("templates.title", {}, "模板与批量发送")}</h1>
          <p className="page-sub">{t("templates.subtitle", {}, "从草稿沉淀可复用模板，按模板创建信封或通过 CSV 批量发送。")}</p>
        </div>
        <Button variant="outline" icon={<RefreshCw size={15} />} onClick={() => void templatesQuery.refetch()}>刷新</Button>
      </div>

      {showBulk ? (
        <div className="tpl-tabs" role="tablist">
          <button type="button" className={tab === "library" ? "is-active" : ""} onClick={() => setTab("library")}>{t("templates.tab.library", {}, "模板库")}</button>
          <button type="button" className={tab === "bulk" ? "is-active" : ""} onClick={() => setTab("bulk")}>{t("templates.tab.bulk", {}, "批量发送")}</button>
        </div>
      ) : null}

      {tab === "library" || !showBulk ? (
        templatesQuery.isLoading ? <Spinner label="正在加载模板…" /> : items.length === 0 ? (
          <section className="panel">
            <EmptyState
              seal={<LayoutTemplate size={38} />}
              title={t("templates.empty", {}, "还没有模板。可在草稿信封详情页另存为模板。")}
              desc={t("templates.saveHint", {}, "仅草稿信封可另存为模板；模板会保存文档、角色、字段布局与邮件设置。")}
              action={<Link className="btn btn-primary btn-md" to="/app/envelopes">前往信封列表</Link>}
            />
          </section>
        ) : (
          <div className="tpl-grid">
            {items.map((tpl: any) => (
              <article key={tpl.id} className="panel tpl-card">
                <div className="tpl-card-head">
                  <div className="tpl-icon"><LayoutTemplate size={18} /></div>
                  <div>
                    <h2>{tpl.name}</h2>
                    <p>{tpl.description || "未填写说明"}</p>
                  </div>
                </div>
                <div className="tpl-meta">
                  <span>{tpl.summary?.document_count || 0} 份文档</span>
                  <span>{tpl.summary?.recipient_count || 0} 位参与方</span>
                  <span>{tpl.summary?.field_count || 0} 个字段</span>
                </div>
                <div className="tpl-foot">
                  <span className="fine-print">更新于 {formatDateTime(tpl.updated_at, me?.user.timezone)}</span>
                  <div className="tpl-actions">
                    {canDelete(tpl) ? (
                      <button type="button" className="icon-btn danger" disabled={busyId === tpl.id} onClick={() => void removeTemplate(tpl)} title="删除模板" aria-label="删除模板"><Trash2 size={15} /></button>
                    ) : null}
                    <Button variant="primary" size="sm" loading={busyId === tpl.id} onClick={() => void openUse(tpl.id)}>{t("templates.use", {}, "使用模板")}</Button>
                  </div>
                </div>
              </article>
            ))}
          </div>
        )
      ) : null}

      {tab === "bulk" && showBulk ? (
        <section className="panel bulk-panel">
          <div className="panel-heading compact">
            <div className="eyebrow">BULK SEND</div>
            <h2>{t("templates.bulk.title", {}, "按模板批量发送")}</h2>
            <p>{t("templates.bulk.desc", {}, "上传 CSV，每人一行；需包含模板中各参与方的 slot{n}_name、slot{n}_email（访问码模板还需 slot{n}_code），可选 title 列。")}</p>
          </div>
          {items.length === 0 ? <p className="muted">请先创建至少一个模板。</p> : (
            <>
              <div className="form-grid two bulk-form">
                <Field label="选择模板">
                  <Select value={bulkId} onChange={(e) => { setBulkId(e.target.value); setBulkResult(null); }} aria-label="选择模板">
                    {items.map((tpl) => <option key={tpl.id} value={tpl.id}>{tpl.name}</option>)}
                  </Select>
                </Field>
                <Field label="上传 CSV" hint="UTF-8 或 GB18030；单次最多 100 行，文件 ≤ 1MB。">
                  <div className="bulk-file-row">
                    <input type="file" accept=".csv,text/csv" onChange={(e) => setBulkFile(e.target.files?.[0] || null)} aria-label="上传 CSV" />
                    {bulkId ? (
                      <a className="btn btn-outline btn-sm" href={`/api/v1/templates/${bulkId}/bulk-template`} download><Download size={14} /> 下载模板 CSV</a>
                    ) : null}
                  </div>
                </Field>
              </div>
              <div className="bulk-actions">
                <Button variant="seal" icon={<UploadCloud size={16} />} loading={bulkBusy} disabled={!bulkId || !bulkFile} onClick={() => void submitBulk()}>
                  {t("templates.bulk.submit", {}, "上传并批量发送")}
                </Button>
                {selectedBulk ? <span className="fine-print">将使用模板「{selectedBulk.name}」创建并发送信封；每个成功行都会立即发送当前轮次邀请。</span> : null}
              </div>
              {bulkResult ? (
                <div className="bulk-result">
                  <div className="notice notice-info">
                    <FileSpreadsheet size={18} />
                    <div>
                      <strong>{t("templates.bulk.done", { sent: bulkResult.sent, failed: bulkResult.failed }, `批量发送完成：成功 ${bulkResult.sent} 封，失败 ${bulkResult.failed} 封。`)}</strong>
                    </div>
                  </div>
                  {bulkResult.items?.length ? (
                    <div className="table-scroll">
                      <table className="table">
                        <thead><tr><th>行</th><th>信封</th><th>状态</th><th /></tr></thead>
                        <tbody>
                          {bulkResult.items.map((it: any) => (
                            <tr key={it.envelope_id}>
                              <td>#{it.row}</td>
                              <td>{it.title}</td>
                              <td>{it.status}</td>
                              <td className="cell-action"><Link className="link-btn" to={`/app/envelopes/${it.envelope_id}`}>查看<Send size={13} /></Link></td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : null}
                  {bulkResult.errors?.length ? (
                    <div className="notice notice-error">
                      <div>
                        <strong>失败行</strong>
                        <ul>
                          {bulkResult.errors.map((err: any, i: number) => <li key={i}>第 {err.row} 行：{err.message}</li>)}
                        </ul>
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </>
          )}
        </section>
      ) : null}

      <Modal
        open={Boolean(useTpl)}
        onClose={() => !useBusy && setUseTpl(null)}
        title={useTpl ? `使用模板：${useTpl.name}` : ""}
        eyebrow="CREATE FROM TEMPLATE"
        size="lg"
        footer={
          <>
            <Button variant="outline" onClick={() => setUseTpl(null)} disabled={useBusy}>取消</Button>
            <Button variant="primary" onClick={() => void submitUse()} loading={useBusy}>创建草稿信封</Button>
          </>
        }
      >
        {useTpl ? (
          <div className="form-stack">
            <Field label="信封标题">
              <Input value={useTitle} onChange={(e) => setUseTitle(e.target.value)} maxLength={150} />
            </Field>
            {(useTpl.recipients || []).map((r: any) => {
              const v = slotValues[r.slot] || { name: "", email: "", access_code: "" };
              return (
                <div key={r.slot} className="tpl-slot">
                  <div className="tpl-slot-head">槽位 {r.slot} · {roleLabel(r.role)} · 第 {r.routing_order} 组</div>
                  <div className="form-grid two">
                    <Field label="姓名">
                      <Input value={v.name} onChange={(e) => setSlotValues((prev) => ({ ...prev, [r.slot]: { ...v, name: e.target.value } }))} maxLength={60} />
                    </Field>
                    <Field label="邮箱">
                      <Input type="email" value={v.email} onChange={(e) => setSlotValues((prev) => ({ ...prev, [r.slot]: { ...v, email: e.target.value } }))} maxLength={254} />
                    </Field>
                  </div>
                  {r.auth_method === "access_code" ? (
                    <Field label="访问码（6–12 位字母或数字）">
                      <Input value={v.access_code || ""} onChange={(e) => setSlotValues((prev) => ({ ...prev, [r.slot]: { ...v, access_code: e.target.value } }))} maxLength={12} autoComplete="off" />
                    </Field>
                  ) : null}
                </div>
              );
            })}
            <p className="fine-print">创建后进入设计器，可检查/调整草稿后再发送；模板本身保持不变。</p>
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
