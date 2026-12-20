import React, { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, ChevronLeft, ChevronRight, Download, Search, ShieldAlert, ShieldCheck } from "lucide-react";
import { useAuth } from "../auth/AuthProvider";
import { useConfig } from "../config/ConfigProvider";
import { Button, EmptyState, ErrorNotice, Input, Spinner, useToast } from "../components/ui";
import { useStepUp } from "../components/StepUp";
import { api, apiBlob, ApiError } from "../lib/api";
import { formatDateTime } from "../lib/format";

export function AuditPage() {
  const { t, feature } = useConfig();
  const { me } = useAuth();
  const { push } = useToast();
  const { withStepUp } = useStepUp();
  const [search, setSearch] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const [chain, setChain] = useState<any>(null);
  const [verifying, setVerifying] = useState(false);
  const [anchoring, setAnchoring] = useState(false);
  const [exporting, setExporting] = useState("");
  const canExport = Boolean(me?.permissions?.export_audit);
  const enabled = feature("auditLog");

  const verifyChain = async () => {
    setVerifying(true);
    try {
      const res = await api("/audit-logs/verify");
      setChain(res);
      push(res.valid ? t("audit.chainOk", {}, "审计链完整") : t("audit.chainBad", {}, "审计链异常"), res.valid ? "success" : "error");
      void refetch();
    } catch (e) {
      push(e instanceof ApiError ? e.detail : "校验失败", "error");
    } finally {
      setVerifying(false);
    }
  };

  const anchorNow = async () => {
    setAnchoring(true);
    try {
      const res = await withStepUp(() => api("/audit-logs/anchor", { method: "POST", body: JSON.stringify({}) }));
      push(res.created === false ? t("audit.anchored", {}, "已写入外部锚定") : `${t("audit.anchored", {}, "已写入外部锚定")} #${res.anchor_seq}`, "success");
      const latest = await api("/audit-logs/verify");
      setChain(latest);
      void refetch();
    } catch (e) {
      if (!(e instanceof ApiError && (e.code === "step_up_required" || e.code === "step_up_strong_required"))) {
        push(e instanceof ApiError ? e.detail : "锚定写入失败", "error");
      }
    } finally {
      setAnchoring(false);
    }
  };

  const exportLogs = async (format: "csv" | "json") => {
    setExporting(format);
    try {
      const blob = await withStepUp(() => apiBlob(`/audit-logs/export?format=${format}&q=${encodeURIComponent(q)}`));
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `audit-logs.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      push(t("audit.exported", {}, "审计日志已导出。"), "success");
      void refetch();
    } catch (e) {
      if (!(e instanceof ApiError && e.code === "step_up_required")) {
        push(e instanceof ApiError ? e.detail : "导出失败", "error");
      }
    } finally {
      setExporting("");
    }
  };
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setQ(search.trim());
      setPage(1);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [search]);
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ["audit", q, page],
    queryFn: () => api(`/audit-logs?q=${encodeURIComponent(q)}&page=${page}&page_size=30`),
    enabled,
  });
  if (!enabled) {
    return <div className="page"><EmptyState title="审计日志未启用" desc="管理员可在配置中心开启 auditLog 功能开关。" /></div>;
  }
  return (
    <div className="page audit-page">
      <div className="page-head">
        <div>
          <div className="eyebrow">SECURITY AUDIT</div>
          <h1 className="display page-title">{t("audit.title", {}, "审计日志")}</h1>
          <p className="page-sub">{t("audit.subtitle", {}, "记录登录、配置、成员、信封与签名相关的敏感操作。")}</p>
        </div>
      </div>
      <div className="list-toolbar">
        <div className="search-field">
          <Search size={16} className="search-icon" />
          <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder={t("audit.searchPlaceholder", {}, "搜索动作或资源 ID")} aria-label="搜索审计日志" />
        </div>
        <div className="audit-toolbar-actions">
          <Button variant="outline" icon={<ShieldCheck size={15} />} loading={verifying} onClick={() => void verifyChain()}>{t("audit.verify", {}, "校验链完整性")}</Button>
          {canExport ? (
            <Button variant="outline" icon={<ShieldCheck size={15} />} loading={anchoring} onClick={() => void anchorNow()}>{t("audit.anchorNow", {}, "立即写入外部锚定")}</Button>
          ) : null}
          {canExport ? (
            <>
              <Button variant="outline" icon={<Download size={15} />} loading={exporting === "csv"} onClick={() => void exportLogs("csv")}>{t("audit.exportCsv", {}, "导出 CSV")}</Button>
              <Button variant="outline" icon={<Download size={15} />} loading={exporting === "json"} onClick={() => void exportLogs("json")}>{t("audit.exportJson", {}, "导出 JSON")}</Button>
            </>
          ) : null}
        </div>
      </div>
      {chain ? (
        <div className={`notice ${chain.valid ? "notice-info" : "notice-error"} chain-banner`} role="status">
          {chain.valid ? <CheckCircle2 size={18} /> : <ShieldAlert size={18} />}
          <div>
            <strong>{chain.valid ? t("audit.chainOk", {}, "审计链完整") : t("audit.chainBad", {}, "审计链异常")}</strong>
            <p className="small">
              {t("audit.chainCount", {}, "事件数")} {chain.entries} · {t("audit.chainHead", {}, "链头")} <code className="mono">{chain.head_hash ? `${String(chain.head_hash).slice(0, 16)}…` : "—"}</code>
              {chain.first_invalid_id ? <> · {t("audit.chainFirstBad", {}, "首个异常行")} #{chain.first_invalid_id}（{chain.reason}）</> : null}
            </p>
            {chain.anchor ? (
              <p className="small">
                {chain.anchor.anchored ? (
                  chain.anchor.valid ? (
                    <strong>✓ {t("audit.anchorAnchored", {}, "已外部锚定")} · #{chain.anchor.latest?.anchor_seq} · {chain.anchor.anchors_checked} 次 · <code className="mono">{String(chain.anchor.latest?.object_key || "").slice(0, 42)}…</code> · {chain.anchor.latest?.lock_mode || "no-lock"}</strong>
                  ) : (
                    <strong className="inline-error">{t("audit.anchorMismatch", {}, "外部锚定不一致")} · {chain.anchor.reason} · {chain.anchor.first_invalid_anchor_id}</strong>
                  )
                ) : (
                  <span className="muted">{t("audit.anchorNotAnchored", {}, "尚未外部锚定")} · {t("audit.anchorHelp", {}, "锚定会把审计链头写入启用了对象保留策略的外部对象存储，即使数据库被重写也可比对出异常。")}</span>
                )}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}
      {error ? <ErrorNotice error={error} onRetry={() => void refetch()} /> : null}
      <section className="panel table-panel">
        {isLoading ? <Spinner label="正在加载审计日志…" /> : data?.items?.length ? (
          <>
            <div className="table-scroll">
              <table className="table">
                <thead><tr><th>时间</th><th>动作</th><th>操作者</th><th>资源</th><th>结果</th><th>IP</th></tr></thead>
                <tbody>
                  {data.items.map((a: any) => (
                    <tr key={a.id}>
                      <td className="nowrap">{formatDateTime(a.created_at, me?.user.timezone)}</td>
                      <td><code className="action-code">{a.action}</code></td>
                      <td>
                        <div>{a.actor_name || a.actor_type}</div>
                        {a.actor_email ? <div className="muted small mono">{a.actor_email}</div> : null}
                      </td>
                      <td>
                        {a.resource_type ? (
                          <div>
                            <span>{a.resource_type}<span className="muted mono"> · {a.resource_id ? `${String(a.resource_id).slice(0, 10)}…` : "—"}</span></span>
                            {a.object_label ? <div className="small muted">{a.object_label}</div> : null}
                          </div>
                        ) : "—"}
                      </td>
                      <td><span className={`result-pill ${a.result === "ok" ? "ok" : "bad"}`}>{a.result}</span></td>
                      <td className="mono small">{a.ip || "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="pagination">
              <span>共 {data.total} 条 · 第 {data.page}/{data.pages} 页</span>
              <div className="pagination-btns">
                <button type="button" className="btn btn-outline btn-sm" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}><ChevronLeft size={14} /> 上一页</button>
                <button type="button" className="btn btn-outline btn-sm" disabled={page >= data.pages} onClick={() => setPage((p) => p + 1)}>下一页 <ChevronRight size={14} /></button>
              </div>
            </div>
          </>
        ) : (
          <EmptyState title={t("audit.empty", {}, "没有符合条件的审计记录。")} />
        )}
      </section>
    </div>
  );
}
