import React, { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { Check, Clock, FileKey, Send, ShieldCheck, X } from "lucide-react";
import { useAuth } from "../auth/AuthProvider";
import { useConfig } from "../config/ConfigProvider";
import { Button, EmptyState, ErrorNotice, Field, Modal, Spinner, Textarea, useToast } from "../components/ui";
import { api, ApiError } from "../lib/api";
import { formatDateTime } from "../lib/format";
import type { AccessRequestItem } from "../lib/types";

interface AccessListPayload {
  items: AccessRequestItem[];
  pending_count: number;
}

function statusClass(status: string) {
  return `access-status is-${status}`;
}

export function AccessRequestsPage() {
  const { t } = useConfig();
  const { me } = useAuth();
  const { push } = useToast();
  const [tab, setTab] = useState<"approvals" | "mine">("approvals");
  const [decision, setDecision] = useState<{ req: AccessRequestItem; action: "approve" | "reject" } | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const q = useQuery<AccessListPayload>({
    queryKey: ["access-requests"],
    queryFn: () => api("/access-requests"),
    refetchInterval: 8000,
  });

  const approvals = useMemo(
    () => (q.data?.items || []).filter((i) => i.is_approver || i.can_decide),
    [q.data]
  );
  const mine = useMemo(() => (q.data?.items || []).filter((i) => i.is_mine), [q.data]);
  const list = tab === "approvals" ? approvals : mine;

  const statusLabel = (s: string) =>
    t(`access.status.${s}`, {}, s === "pending" ? "待审批" : s === "approved" ? "已同意" : s === "rejected" ? "已拒绝" : s === "cancelled" ? "已撤回" : "已过期");
  const roleLabel = (r: string) => (r === "successor" ? t("access.role.successor", {}, "交接受让人") : t("access.role.sender", {}, "发起人"));

  const submitDecision = async () => {
    if (!decision) return;
    setBusy(true);
    setErr("");
    try {
      await api(`/access-requests/${decision.req.id}/decision`, {
        method: "POST",
        body: JSON.stringify({ decision: decision.action, note: note.trim() || null }),
      });
      push(
        decision.action === "approve"
          ? t("access.review.approved", {}, "已同意该查看申请，申请人将收到邮件通知。")
          : t("access.review.rejected", {}, "已拒绝该查看申请，申请人将收到邮件通知。"),
        "success"
      );
      setDecision(null);
      setNote("");
      await q.refetch();
    } catch (e2) {
      setErr(e2 instanceof ApiError ? e2.detail : t("access.decisionFailed", {}, "处理失败，请稍后重试。"));
    } finally {
      setBusy(false);
    }
  };

  const cancelRequest = async (req: AccessRequestItem) => {
    try {
      await api(`/access-requests/${req.id}/cancel`, { method: "POST", body: JSON.stringify({}) });
      push(t("access.cancelDone", {}, "查看申请已撤回。"), "success");
      await q.refetch();
    } catch (e2) {
      push(e2 instanceof ApiError ? e2.detail : t("access.cancelFailed", {}, "撤回失败，请稍后重试。"), "error");
    }
  };

  return (
    <div className="page access-requests-page">
      <div className="page-head">
        <div>
          <div className="eyebrow">ACCESS REQUESTS</div>
          <h1 className="display page-title">{t("access.title", {}, "查看申请")}</h1>
          <p className="page-sub">{t("access.subtitle", {}, "本人签署的他人信封文件需经发起人（离职后为交接受让人）同意后查看。")}</p>
        </div>
      </div>

      <div className="list-toolbar">
        <div className="tabs" role="tablist">
          <button type="button" role="tab" aria-selected={tab === "approvals"} className={`tab ${tab === "approvals" ? "is-active" : ""}`} onClick={() => setTab("approvals")}>
            {t("access.tab.approvals", {}, "待我审批")}
            {q.data?.pending_count ? <span className="tab-count">{q.data.pending_count}</span> : null}
          </button>
          <button type="button" role="tab" aria-selected={tab === "mine"} className={`tab ${tab === "mine" ? "is-active" : ""}`} onClick={() => setTab("mine")}>
            {t("access.tab.mine", {}, "我发起的")}
          </button>
        </div>
        <span className="muted small">{t("access.roleHint", {}, "审批人：信封发起人；发起人离职后由其交接受让人审批。")}</span>
      </div>

      {q.error ? <ErrorNotice error={q.error} onRetry={() => void q.refetch()} /> : null}

      <section className="panel access-panel">
        {q.isLoading ? (
          <Spinner label={t("access.loading", {}, "正在加载查看申请…")} />
        ) : list.length === 0 ? (
          <EmptyState
            seal={<FileKey size={38} />}
            title={tab === "approvals" ? t("access.emptyApprovals", {}, "暂无待你审批的查看申请。") : t("access.emptyMine", {}, "你还没有发起过查看申请。")}
            desc={tab === "approvals" ? t("access.emptyApprovalsHelp", {}, "他人申请查看你发起的信封文件时，会通过邮件通知并出现在这里。") : t("access.emptyMineHelp", {}, "在信封列表的「我参与签署的信封」中可提交查看申请。")}
          />
        ) : (
          <div className="access-list">
            {list.map((req) => (
              <article key={req.id} className="access-card" data-request-id={req.id}>
                <div className="access-card-head">
                  <div>
                    <div className="eyebrow">{req.envelope_title || req.envelope_id}</div>
                    <h3>{req.requester_name} <span className="muted">（{req.requester_email}）</span></h3>
                  </div>
                  <span className={statusClass(req.status)}>{statusLabel(req.status)}</span>
                </div>
                <dl className="access-meta">
                  <div><dt>{t("access.reason", {}, "申请理由")}</dt><dd>{req.reason}</dd></div>
                  <div><dt>{t("access.requestedAt", {}, "申请时间")}</dt><dd>{formatDateTime(req.created_at)}</dd></div>
                  <div><dt>{t("access.approver", {}, "审批人")}</dt><dd>{req.approver_name}（{roleLabel(req.approver_role)}）</dd></div>
                  {req.status === "approved" && req.granted_until ? (
                    <div><dt>{t("access.grantedUntil", {}, "授权有效期至")}</dt><dd>{formatDateTime(req.granted_until)}</dd></div>
                  ) : null}
                  {req.decided_at ? (
                    <div><dt>{t("access.decidedAt", {}, "处理时间")}</dt><dd>{formatDateTime(req.decided_at)}</dd></div>
                  ) : null}
                  {req.decision_note ? (
                    <div><dt>{t("access.note", {}, "审批备注（可选）")}</dt><dd>{req.decision_note}</dd></div>
                  ) : null}
                </dl>
                <div className="access-card-actions">
                  {req.can_decide ? (
                    <>
                      <Button variant="primary" icon={<Check size={15} />} onClick={() => { setDecision({ req, action: "approve" }); setNote(""); setErr(""); }}>
                        {t("access.approve", {}, "同意查看")}
                      </Button>
                      <Button variant="danger" icon={<X size={15} />} onClick={() => { setDecision({ req, action: "reject" }); setNote(""); setErr(""); }}>
                        {t("access.reject", {}, "拒绝申请")}
                      </Button>
                    </>
                  ) : null}
                  {req.is_mine && req.status === "pending" ? (
                    <Button variant="outline" onClick={() => void cancelRequest(req)}>{t("access.cancel", {}, "撤回申请")}</Button>
                  ) : null}
                  {req.is_mine && req.status === "approved" ? (
                    <Link className="btn btn-primary btn-md" to={`/app/envelopes/${req.envelope_id}`}>
                      {t("access.openEnvelope", {}, "查看信封")}
                    </Link>
                  ) : null}
                  {req.status === "pending" && !req.is_mine && !req.can_decide ? (
                    <span className="muted small"><Clock size={14} /> {t("access.waitingOther", {}, "等待当前审批人处理")}</span>
                  ) : null}
                  {me?.user.id === req.requester_user_id && req.status === "approved" ? (
                    <span className="muted small"><ShieldCheck size={14} /> {t("access.grantActive", {}, "已授权查看")}</span>
                  ) : null}
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      <Modal
        open={Boolean(decision)}
        onClose={() => !busy && setDecision(null)}
        title={decision?.action === "approve" ? t("access.confirmApproveTitle", {}, "同意该查看申请？") : t("access.confirmRejectTitle", {}, "拒绝该查看申请？")}
        eyebrow={decision?.action === "approve" ? "APPROVE" : "REJECT"}
        size="sm"
        footer={
          <>
            <Button variant="outline" onClick={() => setDecision(null)} disabled={busy}>{t("common.cancel", {}, "取消")}</Button>
            <Button variant={decision?.action === "approve" ? "primary" : "danger"} onClick={() => void submitDecision()} loading={busy} icon={decision?.action === "approve" ? <Check size={15} /> : <X size={15} />}>
              {decision?.action === "approve" ? t("access.approve", {}, "同意查看") : t("access.reject", {}, "拒绝申请")}
            </Button>
          </>
        }
      >
        {decision ? (
          <div className="access-decision-modal">
            <p className="muted small">{decision.req.envelope_title} · {decision.req.requester_name}</p>
            <p>{decision.req.reason}</p>
            <Field label={t("access.note", {}, "审批备注（可选）")}>
              <Textarea rows={3} value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} placeholder={t("access.notePlaceholder", {}, "可填写补充说明，将随通知邮件发送给申请人…")} />
            </Field>
            {err ? <div className="field-error" role="alert">{err}</div> : null}
            <p className="fine-print">
              {decision.action === "approve"
                ? t("access.approveHelp", {}, "同意后申请人可在配置的时限内查看与下载该信封文件。")
                : t("access.rejectHelp", {}, "拒绝后申请人无法查看该信封文件，可稍后重新申请。")}
            </p>
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
