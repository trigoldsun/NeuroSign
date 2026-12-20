import React, { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { BarChart3, Download, RefreshCw } from "lucide-react";
import { useConfig } from "../config/ConfigProvider";
import { useAuth } from "../auth/AuthProvider";
import { Button, EmptyState, ErrorNotice, Input, Spinner, useToast } from "../components/ui";
import { api, apiBlob, ApiError } from "../lib/api";

function utcDay(offsetDays = 0): string {
  return new Date(Date.now() + offsetDays * 86400000).toISOString().slice(0, 10);
}

function pct(v: number | null | undefined): string {
  if (v === null || v === undefined) return "—";
  return `${(v * 100).toFixed(1)}%`;
}

function dur(sec: number | null | undefined): string {
  if (sec === null || sec === undefined) return "—";
  if (sec < 60) return `${sec} 秒`;
  if (sec < 3600) return `${Math.floor(sec / 60)} 分 ${sec % 60} 秒`;
  if (sec < 86400) return `${(sec / 3600).toFixed(1)} 小时`;
  return `${(sec / 86400).toFixed(1)} 天`;
}

export function ReportsPage() {
  const { t, feature } = useConfig();
  const { me } = useAuth();
  const { push } = useToast();
  const [fromDate, setFromDate] = useState(utcDay(-29));
  const [toDate, setToDate] = useState(utcDay(0));
  const [applied, setApplied] = useState({ from: utcDay(-29), to: utcDay(0) });
  const [exporting, setExporting] = useState(false);
  const enabled = feature("reports") && Boolean(me?.permissions?.view_reports);
  const canExport = Boolean(me?.permissions?.export_reports);
  const query = useQuery({
    queryKey: ["reports-overview", applied.from, applied.to],
    queryFn: () => api(`/reports/overview?from_date=${applied.from}&to_date=${applied.to}`),
    enabled,
  });
  const data = query.data;

  const chart = useMemo(() => {
    const daily = data?.daily || [];
    const max = Math.max(1, ...daily.map((d: any) => Math.max(d.created || 0, d.completed || 0, d.declined || 0, d.voided || 0)));
    const barW = daily.length > 60 ? 2 : daily.length > 31 ? 4 : 9;
    const groupW = barW * 2 + 2;
    const width = Math.max(320, daily.length * (groupW + 2) + 20);
    const height = 150;
    const baseY = 120;
    return { daily, max, barW, groupW, width, height, baseY };
  }, [data]);

  const exportLedger = async () => {
    if (!canExport) return;
    setExporting(true);
    try {
      const params = new URLSearchParams({ format: "csv", from_date: applied.from, to_date: applied.to });
      const blob = await apiBlob(`/reports/envelopes?${params.toString()}`);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `envelope-ledger-${applied.from}-${applied.to}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      push(t("reports.exported", {}, "合规台账已导出。"), "success");
    } catch (e) {
      push(e instanceof ApiError ? e.detail : "导出失败", "error");
    } finally {
      setExporting(false);
    }
  };

  if (!enabled) {
    return <div className="page"><EmptyState title="报表分析不可用" desc="报表分析未启用，或当前角色没有 reports.view 权限。" /></div>;
  }

  const totals = data?.totals || {};
  const kpis = data?.kpis || {};
  const cards = [
    { key: "created", label: t("reports.created", {}, "期内创建"), value: totals.created ?? "—", tone: "indigo" },
    { key: "completed", label: t("reports.completed", {}, "期内完成"), value: totals.completed ?? "—", tone: "seal" },
    { key: "inProgress", label: t("reports.inProgress", {}, "进行中"), value: totals.in_progress ?? "—", tone: "teal" },
    { key: "declined", label: t("reports.declined", {}, "已拒绝"), value: totals.declined ?? "—", tone: "amber" },
    { key: "voided", label: t("reports.voided", {}, "已作废"), value: totals.voided ?? "—", tone: "ink" },
  ];

  return (
    <div className="page reports-page">
      <div className="page-head">
        <div>
          <div className="eyebrow">ANALYTICS</div>
          <h1 className="display page-title">{t("reports.title", {}, "报表分析")}</h1>
          <p className="page-sub">{t("reports.subtitle", {}, "基于当前可见范围内信封的运营指标与合规台账。所有日期边界按 UTC 日切。")}</p>
        </div>
        <div className="report-actions">
          <Button variant="outline" icon={<RefreshCw size={15} />} onClick={() => { setApplied({ from: fromDate, to: toDate }); void query.refetch(); }}>{t("reports.apply", {}, "应用")}</Button>
          {canExport ? (
            <Button variant="primary" icon={<Download size={15} />} loading={exporting} onClick={() => void exportLedger()}>{t("reports.exportCsv", {}, "导出台账 CSV")}</Button>
          ) : null}
        </div>
      </div>

      <div className="report-filters">
        <label><span>{t("reports.from", {}, "开始日期")}</span><Input type="date" value={fromDate} max={toDate} onChange={(e) => setFromDate(e.target.value)} aria-label={t("reports.from", {}, "开始日期")} /></label>
        <label><span>{t("reports.to", {}, "结束日期")}</span><Input type="date" value={toDate} min={fromDate} max={utcDay(0)} onChange={(e) => setToDate(e.target.value)} aria-label={t("reports.to", {}, "结束日期")} /></label>
        <span className="muted small">UTC · {applied.from} → {applied.to}</span>
      </div>

      {data?.scope?.visibility === "restricted" ? <div className="notice notice-info"><BarChart3 size={16} /><div><p>{t("reports.accessLimited", {}, "当前仅统计你有权查看的信封。")}</p></div></div> : null}
      {query.error ? <ErrorNotice error={query.error} onRetry={() => void query.refetch()} /> : null}

      <section className="stat-grid report-stats" aria-label="运营指标">
        {cards.map((c) => (
          <div key={c.key} className={`stat-card tone-${c.tone}`}>
            <span className="stat-label">{c.label}</span>
            <strong className="stat-value">{query.isLoading ? "—" : c.value}</strong>
            <span className="stat-rule" />
          </div>
        ))}
      </section>

      <section className="panel report-kpis">
        <div><span>{t("reports.completionRate", {}, "完成率")}</span><strong>{query.isLoading ? "—" : pct(kpis.completion_rate)}</strong></div>
        <div><span>{t("reports.declineRate", {}, "拒绝率")}</span><strong>{query.isLoading ? "—" : pct(kpis.decline_rate)}</strong></div>
        <div><span>{t("reports.avgDuration", {}, "平均完成时长")}</span><strong>{query.isLoading ? "—" : dur(kpis.avg_completion_seconds)}</strong></div>
        <div><span>{t("reports.medianDuration", {}, "中位完成时长")}</span><strong>{query.isLoading ? "—" : dur(kpis.median_completion_seconds)}</strong></div>
        <div><span>作废率</span><strong>{query.isLoading ? "—" : pct(kpis.void_rate)}</strong></div>
      </section>

      {query.isLoading ? <Spinner label="正在加载报表…" /> : (
        <div className="report-grid">
          <section className="panel report-card">
            <div className="panel-heading compact"><div className="eyebrow">DAILY</div><h2>{t("reports.daily", {}, "按日趋势")}</h2></div>
            {chart.daily.length ? (
              <>
                <div className="chart-legend">
                  <span><i className="lg-created" /> 创建</span>
                  <span><i className="lg-completed" /> 完成</span>
                  <span><i className="lg-declined" /> 拒绝</span>
                  <span><i className="lg-voided" /> 作废</span>
                </div>
                <div className="report-chart-scroll">
                  <svg className="report-chart" viewBox={`0 0 ${chart.width} ${chart.height}`} role="img" aria-label="按日趋势图">
                    <line x1="0" y1={chart.baseY} x2={chart.width} y2={chart.baseY} className="chart-axis" />
                    {chart.daily.map((d: any, i: number) => {
                      const x = 10 + i * (chart.groupW + 2);
                      const h = (v: number) => Math.round(((v || 0) / chart.max) * 92);
                      return (
                        <g key={d.date}>
                          <title>{`${d.date} · 创建 ${d.created} · 完成 ${d.completed} · 拒绝 ${d.declined} · 作废 ${d.voided}`}</title>
                          <rect x={x} y={chart.baseY - h(d.created)} width={chart.barW} height={Math.max(0, h(d.created))} className="bar-created" />
                          <rect x={x + chart.barW + 1} y={chart.baseY - h(d.completed)} width={chart.barW} height={Math.max(0, h(d.completed))} className="bar-completed" />
                          {d.declined ? <rect x={x} y={chart.baseY - h(d.declined)} width={chart.barW} height={2} className="bar-declined" /> : null}
                          {d.voided ? <rect x={x + chart.barW + 1} y={chart.baseY - h(d.voided)} width={chart.barW} height={2} className="bar-voided" /> : null}
                        </g>
                      );
                    })}
                  </svg>
                </div>
                <div className="chart-range"><span>{chart.daily[0]?.date}</span><span>{chart.daily[chart.daily.length - 1]?.date}</span></div>
              </>
            ) : <EmptyState title="区间内暂无数据" />}
          </section>

          <section className="panel report-card">
            <div className="panel-heading compact"><div className="eyebrow">BY INITIATOR</div><h2>{t("reports.byInitiator", {}, "按发起人")}</h2></div>
            {data?.by_initiator?.length ? (
              <div className="table-scroll">
                <table className="table">
                  <thead><tr><th>发起人</th><th>创建</th><th>完成</th><th>拒绝</th><th>作废</th><th>完成率</th><th>平均时长</th></tr></thead>
                  <tbody>
                    {data.by_initiator.map((r: any) => (
                      <tr key={r.user_id}>
                        <td><strong>{r.name}</strong></td>
                        <td>{r.created}</td>
                        <td>{r.completed}</td>
                        <td>{r.declined}</td>
                        <td>{r.voided}</td>
                        <td>{pct(r.completion_rate)}</td>
                        <td>{dur(r.avg_completion_seconds)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : <EmptyState title="区间内暂无发起记录" />}
          </section>
        </div>
      )}

      {data?.definitions ? (
        <section className="panel report-definitions">
          <div className="eyebrow">DEFINITIONS</div>
          <h2>{t("reports.definitions", {}, "口径说明")}</h2>
          <ul>{Object.entries(data.definitions).map(([k, v]) => <li key={k}><code className="mono">{k}</code><span>{String(v)}</span></li>)}</ul>
          <p className="fine-print">统计区间 {data.period?.from} → {data.period?.to}（UTC，{data.period?.days} 天）；生成于 {data.generated_at}。当前用户 {me?.user.name}（{me?.role}）。</p>
        </section>
      ) : null}
    </div>
  );
}
