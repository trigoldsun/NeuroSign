import React, { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowLeft,
  ArrowUpRight,
  Ban,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock,
  Download,
  FileText,
  GitBranch,
  LayoutTemplate,
  MessageSquare,
  PencilLine,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldCheck,
  Users,
  X,
} from "lucide-react";
import { useAuth } from "../auth/AuthProvider";
import { useConfig } from "../config/ConfigProvider";
import { Button, CopyButton, ErrorNotice, Field, Modal, SealLogo, SectionTitle, Select, Spinner, StatusBadge, Textarea, useToast } from "../components/ui";
import { EnvelopeAccessGate } from "../components/EnvelopeAccessGate";
import { PdfCanvas } from "../components/PdfCanvas";
import { api, ApiError } from "../lib/api";
import { useStepUp } from "../components/StepUp";
import { cx, formatBytes, formatDateTime, shortId } from "../lib/format";
import type { DocItem, EnvelopeDetail, EventItem, Recipient } from "../lib/types";

const NON_ACTION_ROLES = new Set(["cc", "certified_delivery"]);

function eventSummary(ev: EventItem, recipients: Recipient[], senderName: string): { actor: string; detail: string } {
  const p = ev.payload || {};
  let actor = "系统";
  if (ev.actor_type === "sender") actor = senderName || "发件人";
  else if (ev.actor_type === "recipient") actor = recipients.find((r) => r.id === ev.actor_id || r.id === p.recipient_id)?.name || "参与方";
  else if (ev.actor_type === "user") actor = senderName || "成员";
  let detail = "";
  if (p.reason) detail = `原因：${p.reason}`;
  else if (p.decliner_name) detail = `由 ${p.decliner_name} 拒绝`;
  else if (p.method) detail = `验证方式：${p.method === "email_otp" ? "邮箱验证码" : p.method === "access_code" ? "访问码" : p.method}`;
  else if (p.kind) detail = `采用${p.kind === "signature" ? "签名" : "首字母"}（${p.method === "drawn" ? "绘制" : p.method === "typed" ? "输入" : "上传"}）`;
  else if (p.saved_count !== undefined) detail = `已保存 ${p.saved_count} 个字段`;
  else if (p.recipient_ids) detail = `通知 ${p.recipient_ids.length} 位参与方`;
  else if (p.changes) detail = `调整 ${p.changes.length} 项参与方信息`;
  else if (p.risk) detail = String(p.risk);
  else if (p.reason_code === "sender_voided") detail = "发件人作废";
  return { actor, detail };
}

export function EnvelopeDetailPage() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const { me } = useAuth();
  const { t, config, feature, eventLabel, roleLabel, authLabel } = useConfig();
  const { push } = useToast();
  const { withStepUp } = useStepUp();
  const [voidOpen, setVoidOpen] = useState(false);
  const [voidReason, setVoidReason] = useState("");
  const [voidBusy, setVoidBusy] = useState(false);
  const [resendBusy, setResendBusy] = useState(false);
  const [correctBusy, setCorrectBusy] = useState(false);
  const [holdOpen, setHoldOpen] = useState(false);
  const [holdReason, setHoldReason] = useState("");
  const [holdBusy, setHoldBusy] = useState(false);
  const [tplOpen, setTplOpen] = useState(false);
  const [tplName, setTplName] = useState("");
  const [tplDesc, setTplDesc] = useState("");
  const [tplBusy, setTplBusy] = useState(false);
  const [commentText, setCommentText] = useState("");
  const [commentBusy, setCommentBusy] = useState(false);
  const [previewDoc, setPreviewDoc] = useState<DocItem | null>(null);
  const [timelineLimit, setTimelineLimit] = useState(20);
  const [handoverUserId, setHandoverUserId] = useState("");
  const [handoverBusy, setHandoverBusy] = useState(false);

  const { data: env, isLoading, error, refetch } = useQuery<EnvelopeDetail>({
    queryKey: ["envelope", id],
    queryFn: () => api(`/envelopes/${id}`),
    refetchInterval: (query) => {
      const d = query.state.data as EnvelopeDetail | undefined;
      if (d && d.status === "completed" && d.artifacts.length < 2) return 2200;
      return false;
    },
  });

  const commentsQuery = useQuery({
    queryKey: ["comments", id],
    queryFn: () => api(`/envelopes/${id}/comments`),
    enabled: Boolean(env) && feature("comments"),
  });

  const canHandover = Boolean(
    env && me && feature("envelopeAccessControl") && (me.role === "owner" || env.sender?.id === me.user.id)
  );
  const membersQuery = useQuery<{ items: { user_id: string; name: string; email: string; role: string }[] }>({
    queryKey: ["members"],
    queryFn: () => api("/members"),
    enabled: canHandover,
  });

  useEffect(() => {
    setHandoverUserId(env?.handover?.user_id || "");
  }, [env?.handover?.user_id]);

  const groups = useMemo(() => {
    if (!env) return [] as { order: number; members: Recipient[] }[];
    const orders = Array.from(new Set(env.recipients.map((r) => r.routing_order))).sort((a, b) => a - b);
    return orders.map((order) => ({ order, members: env.recipients.filter((r) => r.routing_order === order) }));
  }, [env]);

  if (isLoading) {
    return (
      <div className="page">
        <Spinner label="正在加载信封…" />
      </div>
    );
  }
  if (error instanceof ApiError && error.code === "envelope_access_denied") {
    return (
      <div className="page">
        <div className="detail-access-nav">
          <Button variant="outline" icon={<ArrowLeft size={15} />} onClick={() => navigate("/app/envelopes")}>返回列表</Button>
        </div>
        <EnvelopeAccessGate envId={id} />
      </div>
    );
  }
  if (error || !env) {
    return (
      <div className="page">
        <ErrorNotice error={error || "信封不存在"} onRetry={() => void refetch()} />
        <Button variant="outline" icon={<ArrowLeft size={15} />} onClick={() => navigate("/app/envelopes")}>返回列表</Button>
      </div>
    );
  }

  const status = env.display_status;
  const isOwner = me?.role === "owner";
  const isEnvSender = env.sender?.id === me?.user.id;
  const isHandoverApprover = env.handover?.user_id === me?.user.id;
  const canManage = Boolean(me?.permissions?.send) && (isOwner || isEnvSender || isHandoverApprover);
  const isActive = ["sent", "delivered", "correcting"].includes(env.status);
  const isCompleted = env.status === "completed";
  const artifactsMap = Object.fromEntries(env.artifacts.map((a) => [a.kind, a]));
  const combined = artifactsMap.combined_pdf;
  const certificate = artifactsMap.certificate_pdf;
  const events = env.events || [];
  const visibleEvents = events.slice().reverse().slice(0, timelineLimit);
  const roleName = (r: Recipient) => roleLabel(r.role);

  const saveHandover = async () => {
    setHandoverBusy(true);
    try {
      await api(`/envelopes/${env.id}/handover`, { method: "PUT", body: JSON.stringify({ user_id: handoverUserId || null }) });
      push(t("access.handover.saved", {}, "交接受让人已更新。"), "success");
      await refetch();
    } catch (e) {
      push(e instanceof ApiError ? e.detail : t("access.handover.saveFailed", {}, "保存交接人失败"), "error");
    } finally {
      setHandoverBusy(false);
    }
  };

  const resend = async () => {
    setResendBusy(true);
    try {
      const res = await api<EnvelopeDetail>(`/envelopes/${env.id}/resend`, { method: "POST", body: JSON.stringify({}) });
      push(t("detail.resendSuccess", {}, "已重新发送当前轮次的邀请。"), "success");
      void refetch();
    } catch (e) {
      push(e instanceof ApiError ? e.detail : "重发失败", "error");
    } finally {
      setResendBusy(false);
    }
  };

  const startCorrect = async () => {
    setCorrectBusy(true);
    try {
      await api(`/envelopes/${env.id}/correction/start`, { method: "POST", body: JSON.stringify({}) });
      navigate(`/app/envelopes/${env.id}/correct`);
    } catch (e) {
      push(e instanceof ApiError ? e.detail : "无法发起更正", "error");
    } finally {
      setCorrectBusy(false);
    }
  };

  const doVoid = async () => {
    if (voidReason.trim().length < 10) {
      push("作废原因至少 10 个字", "error");
      return;
    }
    setVoidBusy(true);
    try {
      await api(`/envelopes/${env.id}/void`, { method: "POST", body: JSON.stringify({ reason: voidReason.trim() }) });
      setVoidOpen(false);
      setVoidReason("");
      push(t("detail.voidedSuccess", {}, "信封已作废。"), "success");
      void refetch();
    } catch (e) {
      push(e instanceof ApiError ? e.detail : "作废失败", "error");
    } finally {
      setVoidBusy(false);
    }
  };

  const retryArtifacts = async () => {
    try {
      await withStepUp(() => api(`/envelopes/${env.id}/artifacts/retry`, { method: "POST", body: JSON.stringify({}) }));
      push("已重新排队生成副本", "success");
      void refetch();
    } catch (e) {
      push(e instanceof ApiError ? e.detail : "重试失败", "error");
    }
  };

  const canLegalHold = Boolean(isOwner || (me?.role === "admin" && canManage));

  const saveLegalHold = async () => {
    if (holdReason.trim().length < 3) {
      push("请填写至少 3 个字符的保全原因", "error");
      return;
    }
    setHoldBusy(true);
    try {
      await withStepUp(() => api(`/envelopes/${env.id}/legal-hold`, { method: "POST", body: JSON.stringify({ reason: holdReason.trim() }) }));
      setHoldOpen(false);
      setHoldReason("");
      push("已设置法律保全并记录审计", "success");
      void refetch();
    } catch (e) {
      if (!(e instanceof ApiError && e.code === "step_up_required")) push(e instanceof ApiError ? e.detail : "设置保全失败", "error");
    } finally {
      setHoldBusy(false);
    }
  };

  const clearLegalHold = async () => {
    if (!window.confirm("确定解除该信封的法律保全？解除操作将写入审计日志。")) return;
    setHoldBusy(true);
    try {
      await withStepUp(() => api(`/envelopes/${env.id}/legal-hold`, { method: "DELETE" }));
      push("已解除法律保全", "success");
      void refetch();
    } catch (e) {
      if (!(e instanceof ApiError && e.code === "step_up_required")) push(e instanceof ApiError ? e.detail : "解除保全失败", "error");
    } finally {
      setHoldBusy(false);
    }
  };

  const saveAsTemplate = async () => {
    if (!tplName.trim()) {
      push("请填写模板名称", "error");
      return;
    }
    setTplBusy(true);
    try {
      await api(`/templates/from-envelope/${env.id}`, { method: "POST", body: JSON.stringify({ name: tplName.trim(), description: tplDesc.trim() }) });
      push(t("templates.saveSuccess", {}, "已保存为模板。"), "success");
      setTplOpen(false);
      setTplName("");
      setTplDesc("");
      navigate("/app/templates");
    } catch (e) {
      push(e instanceof ApiError ? e.detail : "保存模板失败", "error");
    } finally {
      setTplBusy(false);
    }
  };

  const addComment = async () => {
    if (!commentText.trim()) return;
    setCommentBusy(true);
    try {
      await api(`/envelopes/${env.id}/comments`, { method: "POST", body: JSON.stringify({ body: commentText.trim() }) });
      setCommentText("");
      push("评论已添加", "success");
      void commentsQuery.refetch();
    } catch (e) {
      push(e instanceof ApiError ? e.detail : "添加评论失败", "error");
    } finally {
      setCommentBusy(false);
    }
  };

  const toggleComment = async (c: any) => {
    try {
      await api(`/comments/${c.id}`, { method: "PATCH", body: JSON.stringify({ resolved: !c.resolved }) });
      void commentsQuery.refetch();
    } catch (e) {
      push(e instanceof ApiError ? e.detail : "更新评论失败", "error");
    }
  };

  const deleteComment = async (c: any) => {
    if (!window.confirm("确定删除这条评论？")) return;
    try {
      await api(`/comments/${c.id}`, { method: "DELETE" });
      push("评论已删除", "success");
      void commentsQuery.refetch();
    } catch (e) {
      push(e instanceof ApiError ? e.detail : "删除评论失败", "error");
    }
  };

  return (
    <div className="page detail-page">
      <div className="detail-top">
        <button type="button" className="link-btn" onClick={() => navigate("/app/envelopes")}>
          <ArrowLeft size={15} /> {t("detail.back", {}, "返回信封列表")}
        </button>
      </div>

      <header className="detail-head">
        <div className="detail-title-block">
          <div className="eyebrow">ENVELOPE · <span className="mono">{env.id}</span></div>
          <h1 className="display detail-title">{env.title}</h1>
          <div className="detail-subline">
            <StatusBadge status={status} />
            <span>{env.sender?.name} · {formatDateTime(env.sent_at || env.created_at, me?.user.timezone)}</span>
            {env.expires_at && isActive ? <span>有效期至 {formatDateTime(env.expires_at, me?.user.timezone)}</span> : null}
          </div>
        </div>
        <div className="detail-head-actions">
          {env.status === "draft" && canManage ? (
            <>
              <Button variant="primary" icon={<PencilLine size={15} />} onClick={() => navigate(`/app/envelopes/${env.id}/build`)}>继续编辑草稿</Button>
              {feature("templates") ? (
                <Button variant="outline" icon={<LayoutTemplate size={15} />} onClick={() => setTplOpen(true)}>{t("templates.save", {}, "另存为模板")}</Button>
              ) : null}
            </>
          ) : null}
          {isActive && canManage ? (
            <>
              <Button variant="outline" icon={<RefreshCw size={15} />} onClick={() => void resend()} loading={resendBusy}>{t("detail.resend", {}, "重发邀请")}</Button>
              {env.status !== "correcting" ? (
                <Button variant="outline" icon={<Users size={15} />} onClick={() => void startCorrect()} loading={correctBusy}>{t("detail.correct", {}, "更正收件人")}</Button>
              ) : (
                <Button variant="primary" icon={<PencilLine size={15} />} onClick={() => navigate(`/app/envelopes/${env.id}/correct`)}>继续更正</Button>
              )}
              <Button variant="danger" icon={<Ban size={15} />} onClick={() => setVoidOpen(true)}>{t("detail.void", {}, "作废信封")}</Button>
            </>
          ) : null}
          {canLegalHold ? (
            env.legal_hold ? (
              <Button variant="outline" icon={<ShieldCheck size={15} />} onClick={() => void clearLegalHold()} loading={holdBusy}>解除法律保全</Button>
            ) : (
              <Button variant="outline" icon={<ShieldCheck size={15} />} onClick={() => setHoldOpen(true)}>法律保全</Button>
            )
          ) : null}
          {isCompleted ? (
            <>
              {combined ? (
                <a className="btn btn-primary btn-md" href={combined.download_url} download>
                  <Download size={15} /> <span>{t("detail.downloadCombined", {}, "下载合并 PDF")}</span>
                </a>
              ) : null}
              {certificate ? (
                <a className="btn btn-outline btn-md" href={certificate.download_url} download>
                  <Download size={15} /> <span>{t("detail.downloadCertificate", {}, "下载完成证书")}</span>
                </a>
              ) : null}
            </>
          ) : null}
        </div>
      </header>

      {(env.status === "declined" || env.status === "voided") ? (
        <div className={cx("terminal-banner", status === "expired" && "is-expired")}>
          {env.status === "declined" ? <X size={18} /> : <Ban size={18} />}
          <div>
            <strong>{env.status === "declined" ? "参与方拒绝，流程已终止" : status === "expired" ? "信封已过期并终止" : "信封已作废，流程已终止"}</strong>
            <p>
              {env.status === "declined"
                ? `拒绝原因：${env.decline_reason || "—"}`
                : status === "expired"
                  ? `到期时间：${formatDateTime(env.expires_at, me?.user.timezone)}`
                  : `作废原因：${env.void_reason || "—"}`}
            </p>
          </div>
        </div>
      ) : null}

      {env.legal_hold ? (
        <div className="notice notice-warn">
          <ShieldCheck size={18} />
          <div><strong>法律保全中</strong><p>原因：{env.legal_hold_reason || "—"} · 设置时间：{formatDateTime(env.legal_hold_set_at, me?.user.timezone)}</p></div>
        </div>
      ) : null}

      {env.status === "correcting" ? (
        <div className="notice notice-warn">
          <Clock size={18} />
          <div><strong>更正暂停中</strong><p>签署入口已暂停，请完成或放弃更正以恢复流程。</p></div>
        </div>
      ) : null}

      <div className="detail-grid">
        <div className="detail-main">
          <section className="panel">
            <SectionTitle
              eyebrow="ROUTING"
              title={t("detail.recipients", {}, "参与方与路由")}
              desc={`${env.recipients.length} 位参与方 · ${groups.length} 个轮次`}
            />
            <div className="route-timeline">
              {groups.map((group) => {
                const isCurrent = env.current_order === group.order && isActive;
                const hasAction = group.members.some((r) => !NON_ACTION_ROLES.has(r.role));
                return (
                  <div key={group.order} className={cx("route-row", isCurrent && "is-current")}>
                    <div className="route-marker">
                      <span className="route-marker-num">{group.order}</span>
                      <span className="route-marker-line" />
                    </div>
                    <div className="route-content">
                      <div className="route-content-head">
                        <strong>第 {group.order} 组 {hasAction ? (group.members.filter((r) => !NON_ACTION_ROLES.has(r.role)).length > 1 ? "· 并行" : "· 顺序") : "· 仅抄送/查看"}</strong>
                        {isCurrent ? <span className="current-pill"><span className="pulse-dot" />{t("detail.currentTurn", {}, "当前轮次")}</span> : null}
                      </div>
                      <div className="recipient-row-list">
                        {group.members.map((r) => (
                          <div key={r.id} className={cx("recipient-row", `is-${r.status}`)}>
                            <div className={cx("avatar", `role-${r.role}`)}>{r.name.slice(0, 1)}</div>
                            <div className="recipient-row-main">
                              <div className="recipient-row-name">
                                <strong>{r.name}</strong>
                                <span className={`role-chip role-${r.role}`}>{roleName(r)}</span>
                                {r.auth_method !== "none" ? <span className="auth-chip">{authLabel(r.auth_method)}</span> : null}
                              </div>
                              <span className="recipient-row-email">{r.email}</span>
                              {r.decline_reason ? <span className="decline-note">拒绝原因：{r.decline_reason}</span> : null}
                              {r.approval_comment ? <span className="decline-note">审批意见：{r.approval_comment}</span> : null}
                            </div>
                            <div className="recipient-row-side">
                              <StatusBadge status={r.status} kind="recipient" />
                              <span className="recipient-time">
                                {r.completed_at ? `完成 ${formatDateTime(r.completed_at, me?.user.timezone)}` : r.viewed_at ? `查看 ${formatDateTime(r.viewed_at, me?.user.timezone)}` : r.declined_at ? `拒绝 ${formatDateTime(r.declined_at, me?.user.timezone)}` : r.last_notified_at ? `已通知 ${formatDateTime(r.last_notified_at, me?.user.timezone)}` : "尚未通知"}
                              </span>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          <section className="panel">
            <SectionTitle eyebrow="DOCUMENTS" title={t("detail.documents", {}, "文档")} desc={`${env.documents.length} 份文档 · 发送时已冻结并记录哈希`} />
            <div className="detail-doc-list">
              {env.documents.map((d, i) => (
                <div key={d.id} className="detail-doc-row">
                  <span className="doc-index">{String(i + 1).padStart(2, "0")}</span>
                  <div className="detail-doc-icon"><FileText size={18} /></div>
                  <div className="detail-doc-text">
                    <strong>{d.display_name}</strong>
                    <span>{d.page_count} 页 · {formatBytes(d.size_bytes)} · <span className="mono" title={d.sha256}>{d.sha256.slice(0, 16)}…</span></span>
                  </div>
                  <Button variant="outline" size="sm" onClick={() => setPreviewDoc(d)}>{t("detail.documentPreview", {}, "文档预览")}</Button>
                </div>
              ))}
            </div>
          </section>

          {feature("readingAttachments") && (env.reading_attachments || []).length ? (
            <section className="panel reading-attachments-panel">
              <SectionTitle eyebrow="READING MATERIAL" title={t("detail.readingAttachments", {}, "阅读附件")} desc={`${(env.reading_attachments || []).length} 份发起人提供的阅读材料 · 无需签字`} />
              <div className="detail-doc-list">
                {(env.reading_attachments || []).map((a, i) => (
                  <div key={a.id} className="detail-doc-row">
                    <span className="doc-index">{String(i + 1).padStart(2, "0")}</span>
                    <div className="detail-doc-icon"><FileText size={18} /></div>
                    <div className="detail-doc-text">
                      <strong>{a.original_name}</strong>
                      <span>{formatBytes(a.size_bytes)} · {a.mime} · <span className="mono" title={a.sha256}>{String(a.sha256).slice(0, 16)}…</span></span>
                    </div>
                    <div className="detail-reading-actions">
                      <a className="btn btn-outline btn-sm" href={a.view_url || `/api/v1/envelopes/${env.id}/reading-attachments/${a.id}/file`} target="_blank" rel="noreferrer"><FileText size={14} /> 打开阅读</a>
                      <a className="btn btn-outline btn-sm" href={a.download_url || `/api/v1/envelopes/${env.id}/reading-attachments/${a.id}/file?download=1`} download><Download size={14} /> 下载</a>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {(env.attachments || []).length ? (
            <section className="panel attachments-panel">
              <SectionTitle eyebrow="ATTACHMENTS" title="附件" desc={`${(env.attachments || []).length} 份签署人上传的附件 · 已记录哈希`} />
              <div className="detail-doc-list">
                {(env.attachments || []).map((a, i) => (
                  <div key={a.id} className="detail-doc-row">
                    <span className="doc-index">{String(i + 1).padStart(2, "0")}</span>
                    <div className="detail-doc-icon"><FileText size={18} /></div>
                    <div className="detail-doc-text">
                      <strong>{a.original_name}</strong>
                      <span>{formatBytes(a.size_bytes)} · {a.mime} · <span className="mono" title={a.sha256}>{a.sha256.slice(0, 16)}…</span></span>
                      {a.scan_status && a.scan_status !== "clean" ? (
                        <span className={cx("scan-chip", `is-${a.scan_status}`)}>
                          {a.scan_status === "pending" || a.scan_status === "scanning" ? "正在安全扫描" : a.scan_status === "infected" ? "未通过安全扫描" : "扫描服务不可用"}
                        </span>
                      ) : null}
                    </div>
                    {(!a.scan_status || a.scan_status === "clean") ? (
                      <a className="btn btn-outline btn-sm" href={a.download_url} download><Download size={14} /> 下载</a>
                    ) : (
                      <span className="btn btn-outline btn-sm is-disabled" aria-disabled="true"><Download size={14} /> 暂不可下载</span>
                    )}
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {feature("comments") ? (
            <section className="panel comments-panel">
              <SectionTitle eyebrow="COMMENTS" title={t("comments.title", {}, "内部评论")} desc={t("comments.subtitle", {}, "仅工作区成员可见，不进入签署证据链。")} />
              {commentsQuery.isLoading ? <Spinner label="正在加载评论…" /> : null}
              {!(commentsQuery.data?.items || []).length && !commentsQuery.isLoading ? (
                <p className="fine-print">{t("comments.empty", {}, "暂无评论。")}</p>
              ) : null}
              <div className="comment-list">
                {(commentsQuery.data?.items || []).map((c: any) => (
                  <div key={c.id} className={cx("comment-item", c.resolved && "is-resolved")}>
                    <div className="comment-head">
                      <strong>{c.author_name}</strong>
                      <span>{formatDateTime(c.created_at, me?.user.timezone)}</span>
                      {c.resolved ? <span className="comment-chip"><CheckCircle2 size={12} /> 已解决</span> : null}
                    </div>
                    <p>{c.body}</p>
                    {(commentsQuery.data?.can_write) ? (
                      <div className="comment-actions">
                        <button type="button" className="link-btn" onClick={() => void toggleComment(c)}>{c.resolved ? t("comments.reopen", {}, "重新打开") : t("comments.resolve", {}, "标记已解决")}</button>
                        {c.can_delete ? <button type="button" className="link-btn danger" onClick={() => void deleteComment(c)}>删除</button> : null}
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
              {commentsQuery.data?.can_write ? (
                <div className="comment-form">
                  <Textarea rows={2} value={commentText} onChange={(e) => setCommentText(e.target.value)} placeholder={t("comments.placeholder", {}, "输入评论或备注…")} maxLength={2000} />
                  <Button variant="primary" icon={<MessageSquare size={15} />} loading={commentBusy} disabled={!commentText.trim()} onClick={() => void addComment()}>{t("comments.submit", {}, "添加评论")}</Button>
                </div>
              ) : null}
            </section>
          ) : null}

          <section className="panel">
            <SectionTitle eyebrow="AUDIT TRAIL" title={t("detail.timeline", {}, "活动时间线")} desc={`${events.length} 条证据事件 · 按追加顺序封存`} />
            {visibleEvents.length ? (
              <ol className="timeline">
                {visibleEvents.map((ev) => {
                  const sum = eventSummary(ev, env.recipients, env.sender?.name || "");
                  return (
                    <li key={ev.seq} className={cx("timeline-item", ev.type === "evidence.finalized" && "is-final", ev.type === "recipient.declined" && "is-danger")}>
                      <span className="timeline-dot" />
                      <div className="timeline-body">
                        <div className="timeline-head">
                          <strong>{eventLabel(ev.type)}</strong>
                          <span className="timeline-seq">#{String(ev.seq).padStart(2, "0")}</span>
                        </div>
                        <div className="timeline-meta">
                          <span>{formatDateTime(ev.occurred_at, me?.user.timezone)}</span>
                          <span>{sum.actor}</span>
                          {sum.detail ? <span>{sum.detail}</span> : null}
                        </div>
                        <span className="timeline-hash mono" title={`hash: ${ev.hash}\nprev: ${ev.prev_hash}`}>{ev.hash.slice(0, 20)}…</span>
                      </div>
                    </li>
                  );
                })}
              </ol>
            ) : (
              <p className="muted">{t("detail.eventEmpty", {}, "还没有活动记录。")}</p>
            )}
            {events.length > timelineLimit ? (
              <div className="timeline-more">
                <Button variant="outline" size="sm" onClick={() => setTimelineLimit((n) => n + 30)}>显示更早的事件（还有 {events.length - timelineLimit} 条）</Button>
              </div>
            ) : null}
          </section>
        </div>

        <aside className="detail-side">
          {isCompleted || env.evidence_head_hash ? (
            <section className="panel evidence-card">
              <div className="evidence-seal"><SealLogo size={38} /></div>
              <div className="eyebrow">EVIDENCE</div>
              <h3>{isCompleted ? "证据链已封存" : "证据留存进行中"}</h3>
              {env.verification_code ? (
                <div className="verify-code-box">
                  <span>{t("detail.verifyCode", {}, "证据校验码")}</span>
                  <div><code>{env.verification_code}</code><CopyButton text={env.verification_code} label="复制" /></div>
                </div>
              ) : null}
              <p className="fine-print">{t("detail.verifyHint", {}, "任何人持有 Envelope ID 与校验码，都可在校验页核验证据链。")}</p>
              {env.evidence_head_hash ? (
                <div className="hash-row">
                  <span>链头哈希</span>
                  <code className="mono" title={env.evidence_head_hash}>{env.evidence_head_hash.slice(0, 24)}…</code>
                </div>
              ) : null}
              {feature("evidenceVerify") ? (
                <Link to="/verify" className="text-link">{t("nav.verify", {}, "证据校验")} <ArrowUpRight size={14} /></Link>
              ) : null}
            </section>
          ) : null}

          {isCompleted ? (
            <section className="panel artifacts-card">
              <div className="eyebrow">ARTIFACTS</div>
              <h3>完成副本</h3>
              {combined || certificate ? (
                <div className="artifact-list">
                  {combined ? (
                    <div className="artifact-row">
                      <div><strong>{t("detail.downloadCombined", {}, "下载合并 PDF")}</strong><span>{formatBytes(combined.size_bytes)} · {combined.filename}</span></div>
                      <a className="btn btn-primary btn-sm" href={combined.download_url} download><Download size={14} /><span>下载</span></a>
                    </div>
                  ) : null}
                  {certificate ? (
                    <div className="artifact-row">
                      <div><strong>{t("detail.downloadCertificate", {}, "下载完成证书")}</strong><span>{formatBytes(certificate.size_bytes)} · {certificate.filename}</span></div>
                      <a className="btn btn-outline btn-sm" href={certificate.download_url} download><Download size={14} /><span>下载</span></a>
                    </div>
                  ) : null}
                </div>
              ) : (
                <div className="artifact-pending">
                  <Spinner label={t("detail.artifactPending", {}, "副本正在生成，请稍候刷新…")} center={false} />
                  <Button variant="outline" size="sm" icon={<RotateCcw size={14} />} onClick={() => void retryArtifacts()}>{t("detail.retryArtifact", {}, "重试生成副本")}</Button>
                </div>
              )}
              <p className="fine-print">{t("detail.securityNote", {}, "证据文件一经生成不可修改；下载行为将记录到审计日志。")}</p>
            </section>
          ) : env.status === "draft" ? (
            <section className="panel artifacts-card">
              <div className="eyebrow">DRAFT</div>
              <h3>草稿尚未发送</h3>
              <p className="muted small">{t("detail.noArtifacts", {}, "信封完成后，将在这里提供合并 PDF 与完成证书。")}</p>
              <Button variant="primary" onClick={() => navigate(`/app/envelopes/${env.id}/build`)}>继续编辑</Button>
            </section>
          ) : null}

          <section className="panel policy-card">
            <div className="eyebrow">POLICY</div>
            <h3>路由与留存策略</h3>
            <dl className="review-dl">
              <div><dt>路由模式</dt><dd>{{ sequential: "顺序", parallel: "并行", mixed: "混合" }[env.routing_mode] || env.routing_mode}</dd></div>
              <div><dt>有效天数</dt><dd>{env.expire_days} 天</dd></div>
              <div><dt>自动提醒</dt><dd>{env.reminder_enabled ? `已发 ${env.reminder_count} 次 / 上限 ${env.max_reminders} 次` : "未开启"}</dd></div>
              <div><dt>快照哈希</dt><dd className="mono" title={env.snapshot_hash || ""}>{env.snapshot_hash ? `${env.snapshot_hash.slice(0, 18)}…` : "发送时生成"}</dd></div>
            </dl>
          </section>

          {canHandover ? (
            <section className="panel policy-card handover-card">
              <div className="eyebrow">HANDOVER</div>
              <h3>{t("access.handover.title", {}, "发起人交接")}</h3>
              <p className="muted small">{t("access.handover.help", {}, "发起人离职（不再是工作区成员）后，由交接受让人审批该信封的查看申请。")}</p>
              <Field label={t("access.handover.select", {}, "交接受让人")}>
                <Select value={handoverUserId} onChange={(e) => setHandoverUserId(e.target.value)} disabled={handoverBusy}>
                  <option value="">{t("access.handover.none", {}, "未设置交接受让人")}</option>
                  {(membersQuery.data?.items || [])
                    .filter((m) => m.user_id !== env.sender?.id)
                    .map((m) => (
                      <option key={m.user_id} value={m.user_id}>{m.name} · {m.email}</option>
                    ))}
                </Select>
              </Field>
              <Button variant="outline" size="sm" loading={handoverBusy} onClick={() => void saveHandover()}>
                {t("access.handover.save", {}, "保存交接人")}
              </Button>
            </section>
          ) : null}

          <section className="panel policy-card">
            <div className="eyebrow">SOURCE</div>
            <h3>信封标识</h3>
            <div className="kv-list">
              <div><span>Envelope ID</span><code className="mono">{shortId(env.id)}</code><CopyButton text={env.id} label="复制" /></div>
              <div><span>发件人</span><strong>{env.sender?.name}</strong></div>
              <div><span>创建时间</span><span>{formatDateTime(env.created_at, me?.user.timezone)}</span></div>
              {env.sent_at ? <div><span>发送时间</span><span>{formatDateTime(env.sent_at, me?.user.timezone)}</span></div> : null}
              {env.completed_at ? <div><span>完成时间</span><span>{formatDateTime(env.completed_at, me?.user.timezone)}</span></div> : null}
            </div>
          </section>
        </aside>
      </div>

      <Modal
        open={voidOpen}
        onClose={() => !voidBusy && setVoidOpen(false)}
        title={t("detail.voidTitle", {}, "作废这封信封？")}
        eyebrow="VOID ENVELOPE"
        size="sm"
        footer={
          <>
            <Button variant="outline" onClick={() => setVoidOpen(false)} disabled={voidBusy}>{t("common.cancel", {}, "取消")}</Button>
            <Button variant="danger" onClick={() => void doVoid()} loading={voidBusy}>{voidBusy ? t("detail.voiding", {}, "正在作废…") : t("detail.voidConfirm", {}, "确认作废")}</Button>
          </>
        }
      >
        <p>{t("detail.voidHelp", {}, "作废后所有未完成收件人将无法继续签署，流程不可恢复。请填写作废原因。")}</p>
        <label className="field">
          <span className="field-label">{t("detail.voidReason", {}, "作废原因")}</span>
          <Textarea rows={4} value={voidReason} onChange={(e) => setVoidReason(e.target.value)} placeholder={t("detail.voidReasonPlaceholder", {}, "例如：合同金额需调整，重新发起。")} maxLength={500} data-autofocus />
          <span className="field-hint">{voidReason.trim().length}/500 · 至少 10 个字</span>
        </label>
      </Modal>

      <Modal
        open={holdOpen}
        onClose={() => !holdBusy && setHoldOpen(false)}
        title="设置法律保全"
        eyebrow="LEGAL HOLD"
        size="sm"
        footer={
          <>
            <Button variant="outline" onClick={() => setHoldOpen(false)} disabled={holdBusy}>取消</Button>
            <Button variant="primary" onClick={() => void saveLegalHold()} loading={holdBusy}>确认保全</Button>
          </>
        }
      >
        <p>法律保全用于标记该信封及其证据不得因保留期清理而被删除；后续清理任务必须尊重此标记。请填写保全原因（如争议、审计、监管调取）。</p>
        <label className="field">
          <span className="field-label">保全原因</span>
          <Textarea rows={3} value={holdReason} onChange={(e) => setHoldReason(e.target.value)} placeholder="例如：合同争议诉讼证据保全" maxLength={500} data-autofocus />
        </label>
      </Modal>

      <Modal
        open={tplOpen}
        onClose={() => !tplBusy && setTplOpen(false)}
        title="另存为模板"
        eyebrow="SAVE AS TEMPLATE"
        size="sm"
        footer={
          <>
            <Button variant="outline" onClick={() => setTplOpen(false)} disabled={tplBusy}>取消</Button>
            <Button variant="primary" onClick={() => void saveAsTemplate()} loading={tplBusy} disabled={!tplName.trim()}>保存模板</Button>
          </>
        }
      >
        <p>{t("templates.saveHint", {}, "仅草稿信封可另存为模板；模板会保存文档、角色、字段布局与邮件设置。")}</p>
        <div className="form-stack">
          <label className="field">
            <span className="field-label">模板名称</span>
            <input className="input" value={tplName} onChange={(e) => setTplName(e.target.value)} placeholder="例如：标准技术服务合同模板" maxLength={120} data-autofocus />
          </label>
          <label className="field">
            <span className="field-label">模板说明（可选）</span>
            <Textarea rows={3} value={tplDesc} onChange={(e) => setTplDesc(e.target.value)} placeholder="适用场景、注意事项…" maxLength={500} />
          </label>
        </div>
      </Modal>

      <Modal
        open={Boolean(previewDoc)}
        onClose={() => setPreviewDoc(null)}
        title={previewDoc?.display_name}
        eyebrow={t("detail.documentPreview", {}, "文档预览")}
        size="xl"
      >
        {previewDoc ? (
          <PdfCanvas
            key={previewDoc.id}
            fileUrl={`/api/v1/envelopes/${env.id}/documents/${previewDoc.id}/file`}
            page={1}
            compact
          />
        ) : null}
      </Modal>
    </div>
  );
}
