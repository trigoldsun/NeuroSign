import React, { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { Check, Clock, ShieldCheck, X } from "lucide-react";
import { useAuth } from "../auth/AuthProvider";
import { useConfig } from "../config/ConfigProvider";
import { Button, ErrorNotice, Field, Spinner, Textarea, useToast } from "../components/ui";
import { api, ApiError } from "../lib/api";
import { formatDateTime } from "../lib/format";
import type { AccessRequestItem } from "../lib/types";

interface ReviewPayload {
  request: AccessRequestItem;
  can_decide: boolean;
}

export function AccessReviewPage() {
  const [params] = useSearchParams();
  const token = params.get("token") || "";
  const actionHint = params.get("action") === "reject" ? "reject" : "approve";
  const { t } = useConfig();
  const { me } = useAuth();
  const { push } = useToast();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [err, setErr] = useState("");
  const [decided, setDecided] = useState<"approve" | "reject" | null>(null);

  const q = useQuery<ReviewPayload>({
    queryKey: ["access-review", token],
    queryFn: () => api(`/access-requests/review?token=${encodeURIComponent(token)}`),
    enabled: Boolean(token),
    retry: false,
  });

  const statusLabel = (s: string) =>
    t(`access.status.${s}`, {}, s === "pending" ? "待审批" : s === "approved" ? "已同意" : s === "rejected" ? "已拒绝" : s === "cancelled" ? "已撤回" : "已过期");

  const decide = async (decision: "approve" | "reject") => {
    setBusy(decision);
    setErr("");
    try {
      await api("/access-requests/review", {
        method: "POST",
        body: JSON.stringify({ token, decision, note: note.trim() || null }),
      });
      setDecided(decision);
      push(decision === "approve" ? t("access.review.approved", {}, "已同意该查看申请，申请人将收到邮件通知。") : t("access.review.rejected", {}, "已拒绝该查看申请，申请人将收到邮件通知。"), "success");
    } catch (e2) {
      setErr(e2 instanceof ApiError ? e2.detail : t("access.decisionFailed", {}, "处理失败，请稍后重试。"));
    } finally {
      setBusy(null);
    }
  };

  if (!token) {
    return (
      <div className="page access-review-page">
        <section className="panel access-review-card">
          <ErrorNotice error={t("access.review.invalid", {}, "审批链接无效或已失效。")} />
          <Link className="btn btn-outline btn-md" to="/app/access-requests">{t("access.review.back", {}, "返回查看申请")}</Link>
        </section>
      </div>
    );
  }
  if (q.isLoading) {
    return (
      <div className="page access-review-page">
        <section className="panel access-review-card"><Spinner label={t("access.review.loading", {}, "正在校验审批链接…")} /></section>
      </div>
    );
  }
  if (q.error || !q.data) {
    const error = q.error;
    const message =
      error instanceof ApiError
        ? error.detail
        : t("access.review.invalid", {}, "审批链接无效或已失效。");
    return (
      <div className="page access-review-page">
        <section className="panel access-review-card" data-review-error>
          <div className="eyebrow">ACCESS REVIEW</div>
          <h1 className="display page-title">{t("access.review.title", {}, "查看申请审批")}</h1>
          <ErrorNotice error={message} />
          <p className="muted small">{t("access.review.needLogin", {}, "请先登录指定审批人账号后处理。")} {me?.user.email ? `（当前：${me.user.email}）` : ""}</p>
          <Link className="btn btn-outline btn-md" to="/app/access-requests">{t("access.review.back", {}, "返回查看申请")}</Link>
        </section>
      </div>
    );
  }

  const { request, can_decide } = q.data;
  const active = can_decide && request.status === "pending" && !decided;
  const finalState = decided ? (decided === "approve" ? "approved" : "rejected") : request.status;

  return (
    <div className="page access-review-page">
      <section className="panel access-review-card" data-review-card>
        <div className="eyebrow">ACCESS REVIEW · {request.approver_role === "successor" ? t("access.role.successor", {}, "交接受让人") : t("access.role.sender", {}, "发起人")}</div>
        <h1 className="display page-title">{t("access.review.title", {}, "查看申请审批")}</h1>
        <p className="page-sub">{request.envelope_title || request.envelope_id}</p>

        {decided ? (
          <div className="notice notice-success" role="status" data-review-done>
            <ShieldCheck size={18} />
            <div><strong>{decided === "approve" ? t("access.review.approved", {}, "已同意该查看申请，申请人将收到邮件通知。") : t("access.review.rejected", {}, "已拒绝该查看申请，申请人将收到邮件通知。")}</strong></div>
          </div>
        ) : null}

        <dl className="access-meta review-meta">
          <div><dt>{t("access.requester", {}, "申请人")}</dt><dd>{request.requester_name}（{request.requester_email}）</dd></div>
          <div><dt>{t("access.reason", {}, "申请理由")}</dt><dd>{request.reason}</dd></div>
          <div><dt>{t("access.requestedAt", {}, "申请时间")}</dt><dd>{formatDateTime(request.created_at)}</dd></div>
          <div><dt>{t("access.expiresAt", {}, "审批有效期至")}</dt><dd>{formatDateTime(request.expires_at)}</dd></div>
          <div><dt>{t("access.statusLabel", {}, "当前状态")}</dt><dd>{statusLabel(finalState)}</dd></div>
          {request.granted_until ? <div><dt>{t("access.grantedUntil", {}, "授权有效期至")}</dt><dd>{formatDateTime(request.granted_until)}</dd></div> : null}
          {request.decision_note ? <div><dt>{t("access.note", {}, "审批备注（可选）")}</dt><dd>{request.decision_note}</dd></div> : null}
        </dl>

        {active ? (
          <div className="access-review-actions">
            <Field label={t("access.note", {}, "审批备注（可选）")}>
              <Textarea rows={3} value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} placeholder={t("access.notePlaceholder", {}, "可填写补充说明，将随通知邮件发送给申请人…")} />
            </Field>
            {err ? <div className="field-error" role="alert">{err}</div> : null}
            <div className="access-review-buttons">
              <Button
                variant={actionHint === "reject" ? "danger" : "primary"}
                icon={<Check size={15} />}
                loading={busy === "approve"}
                disabled={busy !== null}
                onClick={() => void decide("approve")}
                data-action="approve"
              >
                {t("access.review.approveAction", {}, "同意查看")}
              </Button>
              <Button
                variant={actionHint === "reject" ? "primary" : "danger"}
                icon={<X size={15} />}
                loading={busy === "reject"}
                disabled={busy !== null}
                onClick={() => void decide("reject")}
                data-action="reject"
              >
                {t("access.review.rejectAction", {}, "拒绝申请")}
              </Button>
            </div>
            <p className="fine-print">{t("access.review.help", {}, "同意后申请人可在配置的时限内查看与下载该信封文件；链接仅对应本次申请，处理后不可再次使用。")}</p>
          </div>
        ) : !decided ? (
          <div className="notice notice-info" role="status">
            <Clock size={18} />
            <div>{t("access.review.notPending", {}, "该申请已处理或审批链接已过期，无需重复操作。")}</div>
          </div>
        ) : null}

        <Link className="btn btn-outline btn-md" to="/app/access-requests">{t("access.review.back", {}, "返回查看申请")}</Link>
      </section>
    </div>
  );
}
