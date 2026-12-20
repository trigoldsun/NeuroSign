import React, { useEffect, useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, ArrowLeft, Lock, Plus, Save, Trash2, X } from "lucide-react";
import { useConfig } from "../config/ConfigProvider";
import { Button, ErrorNotice, Field, Input, Select, Spinner, StatusBadge } from "../components/ui";
import { api, ApiError } from "../lib/api";
import { isEmail, newClientId } from "../lib/format";
import type { EnvelopeDetail, Recipient } from "../lib/types";

type LocalRecipient = Recipient & { access_code?: string; _new?: boolean };

export function CorrectPage() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const { t, config, hideFor, feature } = useConfig();
  const { data: env, isLoading, error, refetch } = useQuery<EnvelopeDetail>({
    queryKey: ["envelope", id],
    queryFn: () => api(`/envelopes/${id}`),
  });
  const [list, setList] = useState<LocalRecipient[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [serverErrors, setServerErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (env) setList(env.recipients.filter((r) => !["cancelled"].includes(r.status)).map((r) => ({ ...r })));
  }, [env]);

  const hiddenAuth = hideFor("authMethods");
  const hiddenRoles = hideFor("recipientRoles");
  const authOptions = [
    { value: "none", label: config.dataMappings.authMethods.none || "无需验证" },
    { value: "access_code", label: config.dataMappings.authMethods.access_code || "访问码" },
    { value: "email_otp", label: config.dataMappings.authMethods.email_otp || "邮箱验证码" },
  ].filter((m) => m.value === "none" || (!hiddenAuth.includes(m.value) && (m.value === "access_code" ? feature("accessCode") : feature("emailOtp"))));
  const canAddApprover = feature("approverRole") && !hiddenRoles.includes("approver");
  const canAddCertified = feature("certifiedDelivery") && !hiddenRoles.includes("certified_delivery");
  const addable = useMemo(() => [
    { role: "cc" as const, label: config.dataMappings.roles.cc || "抄送人" },
    ...(canAddCertified ? [{ role: "certified_delivery" as const, label: config.dataMappings.roles.certified_delivery || "需查看（送达证明）" }] : []),
    ...(canAddApprover ? [{ role: "approver" as const, label: config.dataMappings.roles.approver || "审批人" }] : []),
    { role: "reviewer" as const, label: config.dataMappings.roles.reviewer || "审阅人" },
  ], [canAddApprover, canAddCertified, config.dataMappings.roles]);

  if (isLoading) return <div className="page"><Spinner label="正在加载…" /></div>;
  if (error || !env) return <div className="page"><ErrorNotice error={error || "信封不存在"} onRetry={() => void refetch()} /></div>;
  if (env.status !== "correcting") {
    return (
      <div className="page">
        <div className="notice notice-warn"><AlertTriangle size={18} /><div><strong>当前不在更正状态</strong><p>请先在信封详情页发起更正。</p></div></div>
        <Button variant="outline" icon={<ArrowLeft size={15} />} onClick={() => navigate(`/app/envelopes/${env.id}`)}>返回详情</Button>
      </div>
    );
  }

  const patch = (rid: string, p: Partial<LocalRecipient>) => setList((prev) => prev.map((r) => (r.id === rid ? { ...r, ...p } : r)));
  const remove = (rid: string) => setList((prev) => prev.filter((r) => r.id !== rid));
  const add = (role: "cc" | "approver" | "certified_delivery" | "reviewer") => {
    const maxOrder = list.reduce((m, r) => Math.max(m, r.routing_order || 1), 0);
    setList((prev) => [...prev, { id: newClientId(), name: "", email: "", role, routing_order: Math.min(999, maxOrder + 1), status: "pending", auth_method: "none", has_access_code: false, _new: true }]);
  };

  const validate = () => {
    const e: Record<string, string> = {};
    for (const r of list) {
      if (["completed", "declined"].includes(r.status)) continue;
      if (!r.name.trim()) e[`${r.id}.name`] = "请填写姓名";
      if (!isEmail(r.email)) e[`${r.id}.email`] = "请输入有效邮箱";
      if (!Number.isInteger(Number(r.routing_order)) || Number(r.routing_order) < 1 || Number(r.routing_order) > 999) e[`${r.id}.order`] = "顺序需在 1–999";
      if (r.auth_method === "access_code" && r.access_code && !/^[A-Za-z0-9]{6,12}$/.test(r.access_code)) e[`${r.id}.code`] = "访问码需为 6–12 位字母或数字";
      if (r.auth_method === "access_code" && !r.access_code && !r.has_access_code) e[`${r.id}.code`] = "请设置访问码";
    }
    if (!list.some((r) => r.role === "approver" && !["completed", "declined"].includes(r.status))) {
      // approver may exist completed? fallthrough; server validates too
    }
    if (!list.some((r) => r.role === "signer" || r.role === "approver" || r.role === "reviewer")) e.global = "至少保留一位签署人、审批人或审阅人";
    return e;
  };

  const save = async () => {
    const e = validate();
    setErrors(e);
    setServerErrors([]);
    if (Object.keys(e).length) return;
    setSaving(true);
    try {
      const payload = list.map((r) => ({
        id: r.id,
        name: r.name.trim(),
        email: r.email.trim(),
        role: r.role,
        routing_order: Number(r.routing_order),
        auth_method: ["completed", "declined"].includes(r.status) ? r.auth_method : r.auth_method,
        ...(!["completed", "declined"].includes(r.status) && r.auth_method === "access_code" && r.access_code ? { access_code: r.access_code } : {}),
      }));
      const res = await api<EnvelopeDetail>(`/envelopes/${env.id}/correction`, {
        method: "PUT",
        body: JSON.stringify({ version: env.version, recipients: payload }),
      });
      navigate(`/app/envelopes/${res.id}`);
    } catch (err) {
      if (err instanceof ApiError) {
        setServerErrors([err.detail, ...err.errors.map((x) => x.message)]);
      } else setServerErrors(["保存失败，请稍后重试"]);
    } finally {
      setSaving(false);
    }
  };

  const cancel = async () => {
    setBusy(true);
    try {
      await api(`/envelopes/${env.id}/correction/cancel`, { method: "POST", body: JSON.stringify({}) });
      navigate(`/app/envelopes/${env.id}`);
    } catch (err) {
      setServerErrors([err instanceof ApiError ? err.detail : "放弃更正失败"]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page correct-page">
      <button type="button" className="link-btn" onClick={() => navigate(`/app/envelopes/${env.id}`)}>
        <ArrowLeft size={15} /> 返回信封详情
      </button>
      <div className="page-head">
        <div>
          <div className="eyebrow">CORRECTION MODE</div>
          <h1 className="display page-title">{t("detail.correctTitle", {}, "更正未完成的收件人")}</h1>
          <p className="page-sub">{t("detail.correctHelp", {}, "更正期间暂停签署。可修改尚未完成者的姓名、邮箱、顺序与验证方式，或移除未完成收件人；文档、字段与已完成参与方不可修改。")}</p>
        </div>
      </div>
      <div className="notice notice-warn">
        <AlertTriangle size={18} />
        <div>
          <strong>更正期间签署入口暂停</strong>
          <p>保存后会按新的路由重新计算轮次，并向受影响参与方发送更新后的通知。此操作会写入信封证据时间线。</p>
        </div>
      </div>
      {serverErrors.length ? (
        <div className="notice notice-error" role="alert">
          <AlertTriangle size={18} />
          <div><strong>更正未保存</strong><ul>{serverErrors.map((m, i) => <li key={i}>{m}</li>)}</ul></div>
        </div>
      ) : null}

      <div className="correct-list">
        {list.map((r) => {
          const locked = ["completed", "declined"].includes(r.status);
          return (
            <article key={r.id} className={`recipient-card ${locked ? "is-locked" : ""}`}>
              <div className="recipient-card-head">
                <div className="recipient-index">{locked ? <Lock size={15} /> : (r._new ? "＋" : config.dataMappings.roles?.[r.role]?.slice(0, 1) || "改")}</div>
                <div className="recipient-card-title">
                  <strong>{r.name || "未命名参与方"}</strong>
                  <span>{config.dataMappings.roles?.[r.role] || r.role} · 第 {r.routing_order} 组 · <StatusBadge status={r.status} kind="recipient" /></span>
                </div>
                {!locked ? (
                  <button type="button" className="icon-btn danger" onClick={() => remove(r.id)} aria-label="移除参与方"><Trash2 size={16} /></button>
                ) : (
                  <span className="locked-chip"><Lock size={13} /> 已完成，不可修改</span>
                )}
              </div>
              {locked ? (
                <p className="muted small">{r.name} · {r.email} · 第 {r.routing_order} 组 · {config.dataMappings.authMethods?.[r.auth_method] || r.auth_method}</p>
              ) : (
                <>
                  <div className="form-grid two">
                    <Field label="姓名" error={errors[`${r.id}.name`]}>
                      <Input value={r.name} onChange={(e) => patch(r.id, { name: e.target.value.slice(0, 60) })} maxLength={60} />
                    </Field>
                    <Field label="邮箱" error={errors[`${r.id}.email`]} hint={r.status !== "pending" ? "修改邮箱或验证方式后，旧签署链接将失效并重新发送邀请。" : undefined}>
                      <Input type="email" value={r.email} onChange={(e) => patch(r.id, { email: e.target.value.slice(0, 254) })} maxLength={254} />
                    </Field>
                  </div>
                  <div className="form-grid three">
                    <Field label="角色">
                      <Input value={config.dataMappings.roles?.[r.role] || r.role} disabled />
                    </Field>
                    <Field label="顺序" error={errors[`${r.id}.order`]}>
                      <Input type="number" min={1} max={999} value={r.routing_order} onChange={(e) => patch(r.id, { routing_order: Number(e.target.value) || 1 })} />
                    </Field>
                    <Field label="访问验证">
                      <Select value={r.auth_method} onChange={(e) => patch(r.id, { auth_method: e.target.value, access_code: e.target.value === "access_code" ? r.access_code : undefined })}>
                        {authOptions.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
                      </Select>
                    </Field>
                  </div>
                  {r.auth_method === "access_code" ? (
                    <Field label="访问码（6–12 位字母数字）" error={errors[`${r.id}.code`]} hint={r.has_access_code && !r.access_code ? "已存在访问码；留空保持不变，输入新值则替换并重发邀请。" : "修改访问码会使旧码与旧链接失效。"}>
                      <Input value={r.access_code || ""} onChange={(e) => patch(r.id, { access_code: e.target.value.replace(/[^A-Za-z0-9]/g, "").slice(0, 12) })} placeholder={r.has_access_code ? "已设置（留空保持不变）" : "设置 6–12 位访问码"} autoComplete="off" maxLength={12} />
                    </Field>
                  ) : null}
                </>
              )}
            </article>
          );
        })}
      </div>

      <div className="correct-add">
        <span className="muted small">可新增无需字段的参与方：</span>
        {addable.map((a) => (
          <Button key={a.role} variant="outline" size="sm" icon={<Plus size={14} />} onClick={() => add(a.role)}>新增{a.label}</Button>
        ))}
      </div>
      {errors.global ? <div className="status-banner error">{errors.global}</div> : null}

      <div className="correct-actions">
        <Button variant="ghost" onClick={() => void cancel()} loading={busy} disabled={saving} icon={<X size={15} />}>{t("detail.correctCancel", {}, "放弃更正")}</Button>
        <Button variant="primary" onClick={() => void save()} loading={saving} icon={<Save size={15} />}>{saving ? t("detail.correctSaving", {}, "正在保存…") : t("detail.correctSave", {}, "保存更正并恢复")}</Button>
      </div>
    </div>
  );
}
