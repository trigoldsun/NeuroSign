import React, { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useQuery, keepPreviousData } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Clock, FileKey, FilePlus2, Search, Send } from "lucide-react";
import { useAuth } from "../auth/AuthProvider";
import { useConfig } from "../config/ConfigProvider";
import { Button, EmptyState, ErrorNotice, Field, Input, Modal, SealLogo, Spinner, StatusBadge, Textarea, useToast } from "../components/ui";
import { api, ApiError } from "../lib/api";
import { formatDateTime, shortId } from "../lib/format";
import type { EnvelopeBrief, ParticipatingEnvelope } from "../lib/types";

const TABS = [
  { key: "all", label: "全部" },
  { key: "draft", label: "草稿" },
  { key: "active", label: "进行中" },
  { key: "completed", label: "已完成" },
  { key: "declined", label: "已拒绝" },
  { key: "voided", label: "已作废" },
];

export function EnvelopesPage() {
  const { t, feature } = useConfig();
  const { me } = useAuth();
  const navigate = useNavigate();
  const [tab, setTab] = useState("all");
  const [searchInput, setSearchInput] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const canSend = Boolean(me?.permissions?.send) && feature("pdfUpload");
  const { push } = useToast();
  const [requestTarget, setRequestTarget] = useState<ParticipatingEnvelope | null>(null);
  const [reason, setReason] = useState("");
  const [reqBusy, setReqBusy] = useState(false);
  const [reqErr, setReqErr] = useState("");
  const restrictedViewer = Boolean(me && !["owner", "auditor"].includes(me.role)) && feature("envelopeAccessControl");

  const participatingQuery = useQuery<{ items: ParticipatingEnvelope[] }>({
    queryKey: ["participating-envelopes"],
    queryFn: () => api("/me/participating-envelopes"),
    enabled: feature("envelopeAccessControl"),
  });

  const openRequest = (env: ParticipatingEnvelope) => {
    setRequestTarget(env);
    setReason("");
    setReqErr("");
  };

  const submitRequest = async () => {
    if (!requestTarget) return;
    const text = reason.trim();
    if (text.length < 2) {
      setReqErr(t("access.reasonInvalid", {}, "请填写至少 2 个字符的申请理由。"));
      return;
    }
    setReqBusy(true);
    setReqErr("");
    try {
      await api(`/envelopes/${requestTarget.id}/access-requests`, { method: "POST", body: JSON.stringify({ reason: text }) });
      push(t("envelopes.requestCreated", {}, "查看申请已提交，审批邮件已发送给发起人。"), "success");
      setRequestTarget(null);
      setReason("");
      await participatingQuery.refetch();
    } catch (e2) {
      setReqErr(e2 instanceof ApiError ? e2.detail : t("access.submitFailed", {}, "提交失败，请稍后重试。"));
    } finally {
      setReqBusy(false);
    }
  };

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setQ(searchInput.trim());
      setPage(1);
    }, 320);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ["envelopes", tab, q, page],
    queryFn: () => api(`/envelopes?status=${tab}&q=${encodeURIComponent(q)}&page=${page}`),
    placeholderData: keepPreviousData,
  });

  return (
    <div className="page envelopes-page">
      <div className="page-head">
        <div>
          <div className="eyebrow">{t("envelopes.eyebrow", {}, "信封档案")}</div>
          <h1 className="display page-title">{t("envelopes.title", {}, "所有信封")}</h1>
          <p className="page-sub">{t("envelopes.subtitle", {}, "按状态、标题或收件人检索每一次签署。")}</p>
        </div>
        {canSend ? (
          <Button variant="primary" icon={<FilePlus2 size={16} />} onClick={() => navigate("/app/envelopes/new")}>
            {t("envelopes.create", {}, "新建信封")}
          </Button>
        ) : null}
      </div>

      <div className="list-toolbar">
        <div className="tabs" role="tablist">
          {TABS.map((item) => (
            <button
              key={item.key}
              type="button"
              role="tab"
              aria-selected={tab === item.key}
              className={`tab ${tab === item.key ? "is-active" : ""}`}
              onClick={() => {
                setTab(item.key);
                setPage(1);
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
        <Field className="search-field">
          <Search size={16} className="search-icon" />
          <Input value={searchInput} onChange={(e) => setSearchInput(e.target.value)} placeholder={t("envelopes.searchPlaceholder", {}, "搜索标题、收件人邮箱或 Envelope ID")} aria-label="搜索信封" />
        </Field>
      </div>

      {restrictedViewer ? (
        <div className="notice notice-info access-limited-note" role="status">
          <FileKey size={18} />
          <div>{t("envelopes.accessLimited", {}, "当前仅显示你发起或获授权查看的信封；他人发起且你参与签署的信封可在下方提交查看申请。")}</div>
        </div>
      ) : null}

      {error ? <ErrorNotice error={error} onRetry={() => void refetch()} /> : null}

      <section className="panel table-panel">
        {isLoading ? (
          <Spinner label="正在加载信封…" />
        ) : data?.items?.length ? (
          <>
            <div className="table-scroll">
              <table className="table env-table">
                <thead>
                  <tr>
                    <th>信封</th>
                    <th>状态</th>
                    <th>参与方</th>
                    <th>更新时间</th>
                    <th aria-label="打开" />
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((env: EnvelopeBrief) => (
                    <tr key={env.id} onClick={() => navigate(`/app/envelopes/${env.id}`)} className="clickable-row">
                      <td>
                        <div className="env-cell-title">
                          <SealLogo size={24} />
                          <div>
                            <strong>{env.title}</strong>
                            <span className="mono">{shortId(env.id)}</span>
                          </div>
                        </div>
                      </td>
                      <td><StatusBadge status={env.display_status} /></td>
                      <td>
                        <div className="recipient-stack">
                          <div className="mini-avatars">
                            {env.recipients_preview.slice(0, 3).map((r) => (
                              <span key={r.id} className="mini-avatar" title={`${r.name} · ${r.email}`}>{r.name.slice(0, 1)}</span>
                            ))}
                          </div>
                          <span>{env.completed_count}/{env.recipient_count} 完成</span>
                        </div>
                      </td>
                      <td className="nowrap">{formatDateTime(env.updated_at, me?.user.timezone)}</td>
                      <td className="cell-arrow"><ChevronRight size={16} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="pagination">
              <span>
                共 {data.total} 封 · 第 {data.page}/{data.pages} 页
              </span>
              <div className="pagination-btns">
                <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))} icon={<ChevronLeft size={14} />}>上一页</Button>
                <Button variant="outline" size="sm" disabled={page >= data.pages} onClick={() => setPage((p) => p + 1)}>下一页 <ChevronRight size={14} /></Button>
              </div>
            </div>
          </>
        ) : (
          <EmptyState
            seal={<SealLogo size={44} />}
            title={t("envelopes.emptyTitle", {}, "这里空无一物")}
            desc={t("envelopes.emptyDesc", {}, "调整筛选条件，或创建一封新的信封。")}
            action={
              canSend ? (
                <Button variant="primary" icon={<FilePlus2 size={16} />} onClick={() => navigate("/app/envelopes/new")}>
                  {t("envelopes.create", {}, "新建信封")}
                </Button>
              ) : null
            }
          />
        )}
      </section>

      {feature("envelopeAccessControl") && (participatingQuery.data?.items?.length || 0) > 0 ? (
        <section className="panel participating-panel" data-participating-envelopes>
          <div className="participating-head">
            <div>
              <div className="eyebrow">PARTICIPATING</div>
              <h2>{t("envelopes.participating.title", {}, "我参与签署的信封")}</h2>
              <p>{t("envelopes.participating.help", {}, "以下信封由他人发起且你曾参与签署；出于隐私保护，查看与下载文件需提交申请并由发起人（离职后为交接受让人）审批。")}</p>
            </div>
            <Link to="/app/access-requests" className="text-link">{t("nav.accessRequests", {}, "查看申请")} →</Link>
          </div>
          <div className="participating-list">
            {participatingQuery.data?.items?.map((env) => {
              const pending = env.pending_request;
              const latest = env.latest_request;
              const rejected = latest?.status === "rejected";
              const expired = latest?.status === "expired";
              const approvedExpired = latest?.status === "approved" && latest.granted_until && new Date(latest.granted_until).getTime() <= Date.now();
              const statusText = pending
                ? t("envelopes.requestPending", {}, "待审批")
                : rejected
                  ? t("envelopes.requestRejected", {}, "已拒绝")
                  : expired || approvedExpired
                    ? t("envelopes.requestExpired", {}, "已过期")
                    : "";
              return (
                <article key={env.id} className="participating-row" data-participating-id={env.id}>
                  <div className="participating-main">
                    <strong>{env.title}</strong>
                    <span className="muted small">
                      {t("access.gate.sender", { name: env.sender?.name || "—" }, `发起人：${env.sender?.name || "—"}`)}
                      {env.updated_at ? ` · ${formatDateTime(env.updated_at, me?.user.timezone)}` : ""}
                    </span>
                  </div>
                  <StatusBadge status={env.display_status} />
                  {statusText ? (
                    <span className={`access-status ${pending ? "is-pending" : rejected ? "is-rejected" : "is-expired"}`}>
                      {pending ? <Clock size={13} /> : null} {statusText}
                    </span>
                  ) : null}
                  {pending ? (
                    <Button variant="outline" size="sm" disabled>{t("envelopes.requestPending", {}, "待审批")}</Button>
                  ) : (
                    <Button variant="primary" size="sm" icon={<Send size={14} />} onClick={() => openRequest(env)}>
                      {statusText ? t("access.gate.reapply", {}, "重新提交申请") : t("envelopes.requestView", {}, "申请查看")}
                    </Button>
                  )}
                </article>
              );
            })}
          </div>
        </section>
      ) : null}

      <Modal
        open={Boolean(requestTarget)}
        onClose={() => !reqBusy && setRequestTarget(null)}
        title={t("access.requestTitle", {}, "申请查看信封文件")}
        eyebrow="ACCESS REQUEST"
        size="sm"
        footer={
          <>
            <Button variant="outline" onClick={() => setRequestTarget(null)} disabled={reqBusy}>{t("common.cancel", {}, "取消")}</Button>
            <Button variant="primary" icon={<Send size={15} />} loading={reqBusy} onClick={() => void submitRequest()}>
              {reqBusy ? t("access.submitting", {}, "正在提交…") : t("access.submit", {}, "提交查看申请")}
            </Button>
          </>
        }
      >
        {requestTarget ? (
          <div className="access-request-form">
            <p className="muted small">{requestTarget.title} · {t("access.gate.sender", { name: requestTarget.sender?.name || "—" }, `发起人：${requestTarget.sender?.name || "—"}`)}</p>
            <Field label={t("access.reason", {}, "申请理由")}>
              <Textarea rows={4} value={reason} maxLength={500} onChange={(e) => { setReason(e.target.value); setReqErr(""); }} placeholder={t("access.reasonPlaceholder", {}, "说明需要查看或下载该信封文件的原因…")} />
            </Field>
            {reqErr ? <div className="field-error" role="alert">{reqErr}</div> : null}
            <p className="fine-print">{t("access.submitHelp", {}, "提交后将通过邮件通知发起人（离职后为交接受让人），由其在邮件链接中同意或拒绝。")}</p>
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
