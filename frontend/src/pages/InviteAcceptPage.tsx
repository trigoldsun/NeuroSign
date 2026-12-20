import React, { useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { ArrowRight, LogIn, MailCheck, UserPlus, Users } from "lucide-react";
import { useAuth } from "../auth/AuthProvider";
import { Button, ErrorNotice, Field, Input, SealLogo, Spinner, useToast } from "../components/ui";
import { api, ApiError } from "../lib/api";
import { cx } from "../lib/format";
import type { Me } from "../lib/types";

function isStrongPassword(pw: string): boolean {
  return pw.length >= 10 && /[A-Za-z]/.test(pw) && /\d/.test(pw);
}

export function InviteAcceptPage() {
  const [params] = useSearchParams();
  const token = params.get("token") || "";
  const { me, loading, setMe } = useAuth();
  const { push } = useToast();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [accepted, setAccepted] = useState<{ workspace: { id: string; name: string }; role: string } | null>(null);
  const [mode, setMode] = useState<"new" | "existing">("new");
  const [form, setForm] = useState({ name: "", password: "", confirm: "" });
  const [fieldErrors, setFieldErrors] = useState<{ name?: string; password?: string; confirm?: string }>({});
  const [joining, setJoining] = useState(false);

  const next = `/accept-invite?token=${encodeURIComponent(token)}`;

  const acceptAndEnter = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ workspace: { id: string; name: string }; role: string }>("/invites/accept", {
        method: "POST",
        body: JSON.stringify({ token }),
      });
      setAccepted(res);
      const nextMe = await api<Me>("/me/switch-workspace", {
        method: "POST",
        body: JSON.stringify({ workspace_id: res.workspace.id }),
      });
      setMe(nextMe);
      push(`已加入「${res.workspace.name}」`, "success");
      navigate("/app", { replace: true });
    } catch (e) {
      setError(e);
      push(e instanceof ApiError ? e.detail : "接受邀请失败", "error");
    } finally {
      setBusy(false);
    }
  };

  const joinAsNewUser = async () => {
    const name = form.name.trim();
    const errs: { name?: string; password?: string; confirm?: string } = {};
    if (!name) errs.name = "请填写姓名";
    if (!isStrongPassword(form.password)) errs.password = "密码至少 10 位，且同时包含字母与数字";
    if (form.confirm !== form.password) errs.confirm = "两次输入的密码不一致";
    setFieldErrors(errs);
    setError(null);
    if (Object.keys(errs).length) return;
    setJoining(true);
    try {
      const meData = await api<Me>("/invites/accept-new", {
        method: "POST",
        body: JSON.stringify({ token, name, password: form.password }),
      });
      setMe(meData);
      push(`已加入「${meData.workspace.name}」`, "success");
      navigate("/app", { replace: true });
    } catch (e) {
      setError(e);
      push(e instanceof ApiError ? e.detail : "加入工作区失败", "error");
    } finally {
      setJoining(false);
    }
  };

  const foot = <p className="sign-state-foot">邀请仅对指定邮箱生效 · 7 天内有效</p>;

  return (
    <div className="sign-state-shell">
      <header className="sign-mini-head">
        <div className="sign-brand"><SealLogo size={30} /><span>契印</span></div>
      </header>
      <main className="sign-state-card invite-card">
        <div className="sign-state-seal"><Users size={40} /></div>
        <h1 className="display">加入工作区</h1>
        {loading ? (
          <Spinner label="正在确认登录状态…" />
        ) : !token ? (
          <p>邀请链接缺少必要令牌，请向管理员索取完整链接。</p>
        ) : !me ? (
          <>
            <div className="invite-mode-tabs" role="tablist" aria-label="接受邀请方式">
              <button
                type="button"
                role="tab"
                aria-selected={mode === "new"}
                className={cx("invite-mode-tab", mode === "new" && "is-active")}
                onClick={() => { setMode("new"); setError(null); }}
              >
                <UserPlus size={14} /> 首次加入 · 设置密码
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === "existing"}
                className={cx("invite-mode-tab", mode === "existing" && "is-active")}
                onClick={() => { setMode("existing"); setError(null); }}
              >
                <LogIn size={14} /> 已有账号
              </button>
            </div>
            {mode === "new" ? (
              <>
                <p>你被邀请加入工作区。设置姓名与登录密码即可创建账号并直接加入，无需另外创建工作区。</p>
                <div className="invite-form">
                  <Field label="姓名" error={fieldErrors.name}>
                    <Input
                      value={form.name}
                      onChange={(e) => { setForm({ ...form, name: e.target.value }); setFieldErrors((p) => ({ ...p, name: undefined })); }}
                      maxLength={50}
                      autoComplete="name"
                      placeholder="你的姓名"
                    />
                  </Field>
                  <Field label="设置密码" hint="至少 10 位，同时包含字母与数字。" error={fieldErrors.password}>
                    <Input
                      type="password"
                      value={form.password}
                      onChange={(e) => { setForm({ ...form, password: e.target.value }); setFieldErrors((p) => ({ ...p, password: undefined })); }}
                      maxLength={128}
                      autoComplete="new-password"
                      placeholder="设置登录密码"
                    />
                  </Field>
                  <Field label="确认密码" error={fieldErrors.confirm}>
                    <Input
                      type="password"
                      value={form.confirm}
                      onChange={(e) => { setForm({ ...form, confirm: e.target.value }); setFieldErrors((p) => ({ ...p, confirm: undefined })); }}
                      maxLength={128}
                      autoComplete="new-password"
                      placeholder="再次输入密码"
                    />
                  </Field>
                </div>
                {error ? <ErrorNotice error={error} /> : null}
                <div className="sign-state-actions">
                  <Button
                    variant="primary"
                    size="lg"
                    loading={joining}
                    icon={<MailCheck size={16} />}
                    onClick={() => void joinAsNewUser()}
                  >
                    设置密码并加入
                  </Button>
                </div>
                {foot}
              </>
            ) : (
              <>
                <p>请先使用被邀请邮箱对应的账号登录，登录后回到本页确认加入；如果没有账号，请切换到「首次加入 · 设置密码」。</p>
                {error ? <ErrorNotice error={error} /> : null}
                <div className="sign-state-actions">
                  <Link className="btn btn-primary btn-md" to={`/login?next=${encodeURIComponent(next)}`}>
                    登录后接受 <ArrowRight size={15} />
                  </Link>
                </div>
                {foot}
              </>
            )}
          </>
        ) : accepted ? (
          <>
            <p>你已加入「{accepted.workspace.name}」。</p>
            <div className="sign-state-actions">
              <Link className="btn btn-primary btn-md" to="/app">进入工作台<ArrowRight size={15} /></Link>
            </div>
            {foot}
          </>
        ) : (
          <>
            <p>当前账号：<strong>{me.user.email}</strong>。接受后将加入邀请方工作区，并按邀请角色获得权限。</p>
            {error ? <ErrorNotice error={error} /> : null}
            <div className="sign-state-actions">
              <Button variant="primary" size="lg" loading={busy} icon={<MailCheck size={16} />} onClick={() => void acceptAndEnter()}>
                接受邀请并进入工作区
              </Button>
              <Link className="btn btn-outline btn-md" to="/app">暂不接受</Link>
            </div>
            {foot}
          </>
        )}
      </main>
    </div>
  );
}
