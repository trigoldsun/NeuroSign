import React, { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Clock, Send, ShieldCheck, ShieldX } from "lucide-react";
import { useConfig } from "../config/ConfigProvider";
import { Button, ErrorNotice, Field, Spinner, StatusBadge, Textarea, useToast } from "./ui";
import { api, ApiError } from "../lib/api";
import { formatDateTime } from "../lib/format";
import type { EnvelopeAccessState } from "../lib/types";

export function EnvelopeAccessGate({ envId }: { envId: string }) {
  const { t } = useConfig();
  const { push } = useToast();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [cancelBusy, setCancelBusy] = useState(false);
  const q = useQuery<EnvelopeAccessState>({
    queryKey: ["envelope-access", envId],
    queryFn: () => api(`/envelopes/${envId}/access`),
    refetchInterval: 6000,
  });

  if (q.isLoading) {
    return (
      <div className="panel access-gate">
        <Spinner label={t("access.checking", {}, "正在检查查看权限…")} />
      </div>
    );
  }
  if (q.error || !q.data) {
    return (
      <div className="panel access-gate">
        <ErrorNotice error={q.error || t("access.gate.restricted", {}, "你无权直接查看此信封文件。")} onRetry={() => void q.refetch()} />
      </div>
    );
  }
  const data = q.data;
  const latest = data.latest_request;
  const pending = data.pending_request;
  const grantExpired =
    latest?.status === "approved" && Boolean(latest.granted_until) && new Date(latest.granted_until as string).getTime() <= Date.now();
  const deniedReason =
    latest?.status === "rejected" ? "rejected" : latest?.status === "expired" || grantExpired ? "expired" : latest?.status === "cancelled" ? "cancelled" : "";

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr("");
    const text = reason.trim();
    if (text.length < 2) {
      setErr(t("access.reasonInvalid", {}, "请填写至少 2 个字符的申请理由。"));
      return;
    }
    setBusy(true);
    try {
      await api(`/envelopes/${envId}/access-requests`, { method: "POST", body: JSON.stringify({ reason: text }) });
      setReason("");
      push(t("envelopes.requestCreated", {}, "查看申请已提交，审批邮件已发送给发起人。"), "success");
      await q.refetch();
    } catch (e2) {
      setErr(e2 instanceof ApiError ? e2.detail : t("access.submitFailed", {}, "提交失败，请稍后重试。"));
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    if (!pending) return;
    setCancelBusy(true);
    setErr("");
    try {
      await api(`/access-requests/${pending.id}/cancel`, { method: "POST", body: JSON.stringify({}) });
      push(t("access.cancelDone", {}, "查看申请已撤回。"), "success");
      await q.refetch();
    } catch (e2) {
      setErr(e2 instanceof ApiError ? e2.detail : t("access.cancelFailed", {}, "撤回失败，请稍后重试。"));
    } finally {
      setCancelBusy(false);
    }
  };

  return (
    <section className="panel access-gate" data-access-gate>
      <div className="access-gate-head">
        <div className="access-gate-icon"><ShieldCheck size={26} /></div>
        <div>
          <div className="eyebrow">ACCESS CONTROL</div>
          <h1 className="display access-gate-title">{data.can_view ? data.envelope.title : t("access.gate.title", {}, "此信封由他人发起，需申请查看")}</h1>
          <div className="access-gate-meta">
            <StatusBadge status={data.envelope.display_status} />
            <span>{t("access.gate.sender", { name: data.envelope.sender?.name || "—" }, `发起人：${data.envelope.sender?.name || "—"}`)}</span>
            {data.envelope.sender?.email ? <span>{data.envelope.sender.email}</span> : null}
            {data.envelope.updated_at ? <span>{formatDateTime(data.envelope.updated_at)}</span> : null}
          </div>
        </div>
      </div>

      {data.can_view ? (
        <div className="access-gate-body">
          <div className="notice notice-success" role="status">
            <ShieldCheck size={18} />
            <div>{t("access.gate.granted", {}, "已获得查看授权，请刷新查看。")}</div>
          </div>
          <Button variant="primary" onClick={() => window.location.reload()}>
            {t("access.gate.refresh", {}, "刷新查看")}
          </Button>
        </div>
      ) : (
        <div className="access-gate-body">
          <p className="access-gate-desc">{t("access.gate.restricted", {}, "你无权直接查看此信封文件。")}</p>

          {!data.is_participant ? (
            <div className="notice notice-warn" role="status">
              <ShieldX size={18} />
              <div>{t("access.gate.notParticipant", {}, "你不是该信封的参与方，无法申请查看。")}</div>
            </div>
          ) : pending ? (
            <div className="access-gate-state" data-access-state="pending">
              <div className="notice notice-info" role="status">
                <Clock size={18} />
                <div>
                  <strong>{t("access.gate.pending", {}, "查看申请审批中")}</strong>
                  <p>{t("access.gate.pendingHelp", { approver: `${pending.approver_name}（${pending.approver_role === "successor" ? t("access.role.successor", {}, "交接受让人") : t("access.role.sender", {}, "发起人")}）` }, `已通知发起人审批：${pending.approver_name}。审批结果将通过邮件通知你。`)}</p>
                  <span className="muted small">{formatDateTime(pending.created_at)} · {pending.reason}</span>
                </div>
              </div>
              <Button variant="outline" loading={cancelBusy} onClick={() => void cancel()}>{t("access.cancel", {}, "撤回申请")}</Button>
            </div>
          ) : (
            <>
              {deniedReason === "rejected" && latest ? (
                <div className="notice notice-warn" role="status">
                  <AlertTriangle size={18} />
                  <div>
                    <strong>{t("access.gate.rejected", {}, "上次申请未通过")}</strong>
                    <p>{latest.decision_note ? `${t("access.note", {}, "审批备注")}：${latest.decision_note}` : `${latest.approver_name} · ${formatDateTime(latest.decided_at)}`}</p>
                  </div>
                </div>
              ) : null}
              {deniedReason === "expired" ? (
                <div className="notice notice-warn" role="status">
                  <Clock size={18} />
                  <div><strong>{t("access.gate.expired", {}, "上次申请已过期")}</strong><p>{grantExpired ? formatDateTime(latest?.granted_until) : formatDateTime(latest?.expires_at)}</p></div>
                </div>
              ) : null}
              {!data.approver_available ? (
                <div className="notice notice-warn" role="status">
                  <AlertTriangle size={18} />
                  <div>{t("access.gate.unavailable", {}, "发起人已离职且未设置交接受让人，请联系工作区所有者设置后再申请。")}</div>
                </div>
              ) : (
                <form className="access-request-form" onSubmit={submit}>
                  <Field label={t("access.reason", {}, "申请理由")}>
                    <Textarea
                      rows={3}
                      value={reason}
                      maxLength={500}
                      onChange={(e) => { setReason(e.target.value); setErr(""); }}
                      placeholder={t("access.reasonPlaceholder", {}, "说明需要查看或下载该信封文件的原因…")}
                    />
                  </Field>
                  {err ? <div className="field-error" role="alert">{err}</div> : null}
                  <div className="access-gate-actions">
                    <Button type="submit" variant="primary" icon={<Send size={15} />} loading={busy} disabled={!data.approver_available}>
                      {busy ? t("access.submitting", {}, "正在提交…") : deniedReason ? t("access.gate.reapply", {}, "重新提交申请") : t("access.submit", {}, "提交查看申请")}
                    </Button>
                    <span className="muted small">
                      {t("access.gate.approverHint", { role: data.approver_role === "successor" ? t("access.role.successor", {}, "交接受让人") : t("access.role.sender", {}, "发起人") }, `审批人：${data.approver_role === "successor" ? t("access.role.successor", {}, "交接受让人") : t("access.role.sender", {}, "发起人")}（邮件通知，链接同意或拒绝）`)}
                    </span>
                  </div>
                </form>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
