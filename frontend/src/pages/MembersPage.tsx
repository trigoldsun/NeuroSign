import React, { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Copy, Link2, PauseCircle, PlayCircle, RefreshCw, UserMinus, UserPlus, Users, Crown } from "lucide-react";
import { useAuth } from "../auth/AuthProvider";
import { useConfig } from "../config/ConfigProvider";
import { Button, ErrorNotice, Field, Input, Select, Spinner, useToast } from "../components/ui";
import { useStepUp } from "../components/StepUp";
import { api, ApiError } from "../lib/api";
import { formatDate } from "../lib/format";

const ROLES = ["owner", "admin", "sender", "auditor"];

export function MembersPage() {
  const { t, config } = useConfig();
  const { me, refresh } = useAuth();
  const { push } = useToast();
  const { withStepUp } = useStepUp();
  const [busyId, setBusyId] = useState("");
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState("sender");
  const [inviteBusy, setInviteBusy] = useState(false);
  const [lastInviteUrl, setLastInviteUrl] = useState("");
  const { data, isLoading, error, refetch } = useQuery({ queryKey: ["members"], queryFn: () => api("/members") });
  const invitesQuery = useQuery({ queryKey: ["invites"], queryFn: () => api("/invites"), enabled: Boolean(me?.permissions?.manage_members) });
  const canManage = Boolean(me?.permissions?.manage_members);
  const roleLabel = (r: string) => t(`members.role.${r}`, {}, config.dataMappings.roles?.[r] || r);
  const inviteRoles = ROLES.filter((r) => r !== "owner" || me?.role === "owner");

  const changeRole = async (userId: string, role: string) => {
    setBusyId(userId);
    try {
      await withStepUp(() => api(`/members/${userId}`, { method: "PATCH", body: JSON.stringify({ role }) }));
      push(t("members.roleChanged", {}, "角色已更新。"), "success");
      await refresh();
      void refetch();
    } catch (e) {
      if (!(e instanceof ApiError && e.code === "step_up_required")) push(e instanceof ApiError ? e.detail : "更新失败", "error");
      void refetch();
    } finally {
      setBusyId("");
    }
  };

  const remove = async (userId: string, name: string) => {
    if (!window.confirm(`确定将「${name}」移出工作区？其会话、可信浏览器、API Key 与 Webhook 将立即失效。`)) return;
    setBusyId(userId);
    try {
      await withStepUp(() => api(`/members/${userId}`, { method: "DELETE" }));
      push("成员已移除", "success");
      void refetch();
    } catch (e) {
      if (!(e instanceof ApiError && e.code === "step_up_required")) push(e instanceof ApiError ? e.detail : "移除失败", "error");
    } finally {
      setBusyId("");
    }
  };

  const suspend = async (userId: string, name: string) => {
    if (!window.confirm(t("members.suspendConfirm", { name }, `确定停用「${name}」？其会话与可信浏览器将立即失效，创建的 API Key 将被撤销、Webhook 将停用。`))) return;
    setBusyId(userId);
    try {
      await withStepUp(() => api(`/members/${userId}/suspend`, { method: "POST", body: JSON.stringify({ reason: "" }) }));
      push(t("members.suspendedDone", {}, "成员已停用，相关访问凭据已吊销。"), "success");
      void refetch();
    } catch (e) {
      if (!(e instanceof ApiError && e.code === "step_up_required")) push(e instanceof ApiError ? e.detail : "停用失败", "error");
    } finally {
      setBusyId("");
    }
  };

  const reactivate = async (userId: string) => {
    setBusyId(userId);
    try {
      await withStepUp(() => api(`/members/${userId}/reactivate`, { method: "POST" }));
      push(t("members.reactivatedDone", {}, "成员已恢复。"), "success");
      void refetch();
    } catch (e) {
      if (!(e instanceof ApiError && e.code === "step_up_required")) push(e instanceof ApiError ? e.detail : "恢复失败", "error");
    } finally {
      setBusyId("");
    }
  };

  const transferOwner = async (userId: string, name: string) => {
    if (!window.confirm(t("members.transferConfirm", { name }, `确定将工作区所有权转让给「${name}」？你将变为管理员，此操作不可撤销。`))) return;
    setBusyId(userId);
    try {
      await withStepUp(() => api(`/members/${userId}/transfer-owner`, { method: "POST" }));
      push(t("members.transferred", {}, "所有权已转让。"), "success");
      await refresh();
      void refetch();
    } catch (e) {
      if (!(e instanceof ApiError && e.code === "step_up_required")) push(e instanceof ApiError ? e.detail : "转让失败", "error");
    } finally {
      setBusyId("");
    }
  };

  const copyInvite = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      push(t("members.invite.copied", {}, "邀请链接已复制。"), "success");
    } catch {
      setLastInviteUrl(url);
      push("请手动复制邀请链接", "info");
    }
  };

  const createInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inviteEmail.trim()) return;
    setInviteBusy(true);
    try {
      const res = await withStepUp(() => api("/invites", { method: "POST", body: JSON.stringify({ email: inviteEmail.trim(), role: inviteRole }) }));
      setInviteEmail("");
      setLastInviteUrl(res.invite_url || "");
      push(t("members.invite.sent", {}, "邀请已创建并加入邮件队列。"), "success");
      void invitesQuery.refetch();
    } catch (err) {
      if (!(err instanceof ApiError && err.code === "step_up_required")) push(err instanceof ApiError ? err.detail : "邀请创建失败", "error");
    } finally {
      setInviteBusy(false);
    }
  };

  const revokeInvite = async (id: string) => {
    setBusyId(id);
    try {
      await withStepUp(() => api(`/invites/${id}`, { method: "DELETE" }));
      push(t("members.invite.revoked", {}, "邀请已撤销。"), "success");
      void invitesQuery.refetch();
    } catch (e) {
      if (!(e instanceof ApiError && e.code === "step_up_required")) push(e instanceof ApiError ? e.detail : "撤销失败", "error");
    } finally {
      setBusyId("");
    }
  };

  const pendingInvites = (invitesQuery.data?.items || []).filter((i: any) => i.status === "pending");

  return (
    <div className="page members-page">
      <div className="page-head">
        <div>
          <div className="eyebrow">TEAM & ROLES</div>
          <h1 className="display page-title">{t("members.title", {}, "成员与权限")}</h1>
          <p className="page-sub">{t("members.subtitle", {}, "工作区角色决定谁能发送、管理配置、查看审计。")}</p>
        </div>
        <Button variant="outline" icon={<RefreshCw size={15} />} onClick={() => { void refetch(); void invitesQuery.refetch(); }}>刷新</Button>
      </div>
      <div className="notice notice-info">
        <Users size={18} />
        <div><strong>{me?.workspace.name}</strong><p>{t("members.ownerHint", {}, "所有者可管理全部设置；管理员不可修改所有者或授予所有者。")}</p></div>
      </div>
      {error ? <ErrorNotice error={error} onRetry={() => void refetch()} /> : null}

      {canManage ? (
        <section className="panel members-invite-panel">
          <div className="panel-heading compact">
            <div className="eyebrow">INVITE</div>
            <h2>{t("members.invite.title", {}, "邀请成员")}</h2>
            <p>{t("members.invite.subtitle", {}, "邀请链接 7 天内有效，仅被邀请邮箱对应的账号可以接受。")}</p>
          </div>
          <form className="invite-form" onSubmit={(e) => void createInvite(e)}>
            <Field label={t("members.invite.email", {}, "被邀请人邮箱")}>
              <Input type="email" value={inviteEmail} onChange={(e) => setInviteEmail(e.target.value)} placeholder="colleague@example.com" maxLength={254} required />
            </Field>
            <Field label={t("members.invite.role", {}, "初始角色")}>
              <Select value={inviteRole} onChange={(e) => setInviteRole(e.target.value)} aria-label="邀请角色">
                {inviteRoles.map((r) => <option key={r} value={r}>{roleLabel(r)}</option>)}
              </Select>
            </Field>
            <Button type="submit" variant="seal" icon={<UserPlus size={15} />} loading={inviteBusy} disabled={!inviteEmail.trim()}>
              {t("members.invite.send", {}, "创建邀请")}
            </Button>
          </form>
          {lastInviteUrl ? (
            <div className="invite-link-box">
              <Link2 size={15} />
              <span className="invite-link-url">{lastInviteUrl}</span>
              <button type="button" className="icon-btn" onClick={() => void copyInvite(lastInviteUrl)} title="复制邀请链接" aria-label="复制邀请链接"><Copy size={15} /></button>
            </div>
          ) : null}
          <div className="invite-pending">
            <div className="invite-pending-head">
              <strong>{t("members.invite.pending", {}, "待接受邀请")}</strong>
              <span>{pendingInvites.length}</span>
            </div>
            {invitesQuery.isLoading ? <Spinner label="正在加载邀请…" /> : pendingInvites.length === 0 ? (
              <p className="fine-print">{t("members.invite.empty", {}, "暂无待接受的邀请。")}</p>
            ) : (
              <div className="table-scroll">
                <table className="table">
                  <thead><tr><th>{t("members.email", {}, "邮箱")}</th><th>{t("members.role", {}, "角色")}</th><th>有效期至</th><th /></tr></thead>
                  <tbody>
                    {pendingInvites.map((inv: any) => (
                      <tr key={inv.id}>
                        <td>{inv.email}</td>
                        <td>{roleLabel(inv.role)}</td>
                        <td>{formatDate(inv.expires_at, me?.user.timezone)}</td>
                        <td className="cell-action">
                          <button type="button" className="icon-btn danger" disabled={busyId === inv.id} onClick={() => void revokeInvite(inv.id)} title="撤销邀请" aria-label="撤销邀请"><UserMinus size={16} /></button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      ) : null}

      <section className="panel table-panel">
        {isLoading ? <Spinner label="正在加载成员…" /> : (
          <div className="table-scroll">
            <table className="table members-table">
              <thead><tr><th>{t("members.name", {}, "姓名")}</th><th>{t("members.email", {}, "邮箱")}</th><th>{t("members.role", {}, "角色")}</th><th>{t("members.status", {}, "状态")}</th><th>{t("members.joined", {}, "加入时间")}</th><th /></tr></thead>
              <tbody>
                {data?.items?.map((m: any) => {
                  const targetIsOwner = m.role === "owner";
                  const canAct = canManage && !m.is_self && (!targetIsOwner || me?.role === "owner");
                  return (
                    <tr key={m.user_id} className={m.suspended ? "is-suspended" : undefined}>
                      <td><div className="member-cell"><div className="avatar">{m.name.slice(0, 1)}</div><div><strong>{m.name}</strong>{m.is_self ? <span className="you-chip">{t("members.you", {}, "你")}</span> : null}</div></div></td>
                      <td>{m.email}</td>
                      <td>
                        {canAct ? (
                          <Select value={m.role} disabled={busyId === m.user_id} onChange={(e) => void changeRole(m.user_id, e.target.value)} className="role-select" aria-label="成员角色">
                            {ROLES.filter((r) => r !== "owner" || me?.role === "owner").map((r) => <option key={r} value={r}>{roleLabel(r)}</option>)}
                          </Select>
                        ) : (
                          <span className={`role-chip role-${m.role}`}>{roleLabel(m.role)}</span>
                        )}
                      </td>
                      <td>
                        <span className={`member-status ${m.suspended ? "is-suspended" : "is-active"}`}>{m.suspended ? t("members.suspended", {}, "已停用") : t("members.active", {}, "在职")}</span>
                      </td>
                      <td>{formatDate(m.joined_at, me?.user.timezone)}</td>
                      <td className="cell-action member-actions">
                        {canAct ? (
                          m.suspended ? (
                            <button type="button" className="icon-btn" onClick={() => void reactivate(m.user_id)} disabled={busyId === m.user_id} title={t("members.reactivate", {}, "恢复")} aria-label="恢复成员"><PlayCircle size={16} /></button>
                          ) : (
                            <button type="button" className="icon-btn" onClick={() => void suspend(m.user_id, m.name)} disabled={busyId === m.user_id} title={t("members.suspend", {}, "停用")} aria-label="停用成员"><PauseCircle size={16} /></button>
                          )
                        ) : null}
                        {canManage && me?.role === "owner" && !m.is_self && !targetIsOwner && !m.suspended ? (
                          <button type="button" className="icon-btn" onClick={() => void transferOwner(m.user_id, m.name)} disabled={busyId === m.user_id} title={t("members.transfer", {}, "转让所有权")} aria-label="转让所有权"><Crown size={16} /></button>
                        ) : null}
                        {canAct ? (
                          <button type="button" className="icon-btn danger" onClick={() => void remove(m.user_id, m.name)} disabled={busyId === m.user_id} aria-label="移除成员" title="移除成员"><UserMinus size={16} /></button>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <p className="fine-print">{t("members.suspendHelp", {}, "停用后该成员立即退出所有会话，其可信浏览器、API Key 与 Webhook 停止使用，历史签署记录保留。")}</p>
    </div>
  );
}
