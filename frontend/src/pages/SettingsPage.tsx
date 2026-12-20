import React, { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { FileText, Fingerprint, KeyRound, Laptop, MapPin, Plus, RefreshCw, Save, ShieldCheck, Trash2, UserRound } from "lucide-react";
import { useAuth } from "../auth/AuthProvider";
import { useConfig } from "../config/ConfigProvider";
import { Button, ErrorNotice, Field, Input, Select, Textarea, useToast } from "../components/ui";
import { useStepUp } from "../components/StepUp";
import { api, ApiError } from "../lib/api";
import { formatDateTime } from "../lib/format";
import { isPasskeySupported, passkeyErrorText, registerPasskey } from "../lib/webauthn";

const TIMEZONES = ["Asia/Shanghai", "Asia/Hong_Kong", "Asia/Tokyo", "Asia/Singapore", "UTC", "Europe/London", "Europe/Berlin", "America/New_York", "America/Los_Angeles"];

export function SettingsPage() {
  const { t, feature, hideFor } = useConfig();
  const { me, refresh } = useAuth();
  const { push } = useToast();

  const [name, setName] = useState(me?.user.name || "");
  const [tz, setTz] = useState(me?.user.timezone || "Asia/Shanghai");
  const [wsName, setWsName] = useState(me?.workspace.name || "");
  const [profileBusy, setProfileBusy] = useState(false);
  const [wsBusy, setWsBusy] = useState(false);
  const [pwd, setPwd] = useState({ old_password: "", new_password: "", confirm: "" });
  const [pwdBusy, setPwdBusy] = useState(false);
  const [pwdError, setPwdError] = useState<unknown>(null);

  const [ipForm, setIpForm] = useState({ effect: "deny", cidr: "", note: "" });
  const [ipError, setIpError] = useState<unknown>(null);
  const [ipBusy, setIpBusy] = useState(false);
  const showIp = feature("ipRules") && Boolean(me?.permissions?.manage_ip);
  const hiddenNav = hideFor("nav");

  useEffect(() => {
    setName(me?.user.name || "");
    setTz(me?.user.timezone || "Asia/Shanghai");
    setWsName(me?.workspace.name || "");
  }, [me]);

  const devicesQuery = useQuery({ queryKey: ["devices"], queryFn: () => api("/me/trusted-devices"), enabled: feature("trustedBrowser") });
  const ipQuery = useQuery({ queryKey: ["ip-rules"], queryFn: () => api("/ip-rules"), enabled: showIp });
  const passkeysQuery = useQuery({ queryKey: ["webauthn-credentials"], queryFn: () => api("/me/webauthn/credentials"), enabled: feature("webauthn") });
  const { withStepUp } = useStepUp();
  const canRetention = feature("retentionPolicy") && Boolean(me?.permissions?.manage_retention);
  const retentionQuery = useQuery({ queryKey: ["retention-preview"], queryFn: () => api("/retention/preview"), enabled: canRetention });
  const [retentionBusy, setRetentionBusy] = useState(false);
  const wsDetailQuery = useQuery({ queryKey: ["workspace-detail"], queryFn: () => api("/workspace"), enabled: Boolean(me?.permissions?.manage_config) });
  const caQuery = useQuery({ queryKey: ["public-ca"], queryFn: () => api("/verify/ca"), enabled: feature("evidencePackage") });
  const [discBody, setDiscBody] = useState("");
  const [discBusy, setDiscBusy] = useState(false);

  const runRetention = async () => {
    const eligible = retentionQuery.data?.eligible_count ?? 0;
    if (!window.confirm(t("retention.runConfirm", { count: eligible }, `将永久清除 ${eligible} 个信封的文档、签名与附件，且不可恢复。确认继续？`))) return;
    setRetentionBusy(true);
    try {
      const res = await withStepUp(() => api("/retention/run", { method: "POST", body: JSON.stringify({ confirm: true, dry_run: false }) }));
      push(t("retention.done", { count: res.purged_count }, `已清理 ${res.purged_count} 个信封。`), "success");
      void retentionQuery.refetch();
    } catch (e) {
      if (!(e instanceof ApiError && e.code === "step_up_required")) push(e instanceof ApiError ? e.detail : "留存清理失败", "error");
    } finally {
      setRetentionBusy(false);
    }
  };

  const publishDisclosure = async () => {
    if (discBody.trim().length < 20) {
      push("披露声明至少 20 个字符", "error");
      return;
    }
    setDiscBusy(true);
    try {
      await withStepUp(() => api("/workspace/disclosure", { method: "PUT", body: JSON.stringify({ body: discBody.trim() }) }));
      setDiscBody("");
      push("新披露声明版本已发布，新建信封将使用新版本。", "success");
      void wsDetailQuery.refetch();
      await refresh();
    } catch (e) {
      if (!(e instanceof ApiError && e.code === "step_up_required")) push(e instanceof ApiError ? e.detail : "发布失败", "error");
    } finally {
      setDiscBusy(false);
    }
  };
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [passkeyError, setPasskeyError] = useState("");
  const passkeySupported = isPasskeySupported();

  const registerMyPasskey = async () => {
    setPasskeyError("");
    setPasskeyBusy(true);
    try {
      await registerPasskey(me?.user.name ? `${me.user.name} 的通行密钥` : "通行密钥");
      push(t("settings.passkeyRegistered", {}, "通行密钥已注册。"), "success");
      void passkeysQuery.refetch();
    } catch (e) {
      const msg = passkeyErrorText(e);
      setPasskeyError(msg);
      push(msg, "error");
    } finally {
      setPasskeyBusy(false);
    }
  };

  const revokeMyPasskey = async (id: string, name: string) => {
    if (!window.confirm(`确定移除通行密钥「${name}」？移除后该凭证无法继续登录。`)) return;
    try {
      await api(`/me/webauthn/credentials/${id}`, { method: "DELETE" });
      push(t("settings.passkeyRevoked", {}, "通行密钥已撤销。"), "success");
      void passkeysQuery.refetch();
    } catch (e) {
      push(e instanceof ApiError ? e.detail : "移除失败", "error");
    }
  };

  if (!me) return null;

  const saveProfile = async () => {
    setProfileBusy(true);
    try {
      await api("/me", { method: "PATCH", body: JSON.stringify({ name: name.trim(), timezone: tz }) });
      await refresh();
      push(t("settings.saved", {}, "已保存。"), "success");
    } catch (e) {
      push(e instanceof ApiError ? e.detail : "保存失败", "error");
    } finally {
      setProfileBusy(false);
    }
  };

  const saveWorkspace = async () => {
    setWsBusy(true);
    try {
      // Workspace rename is a sensitive operation: backend requires step-up; the shared
      // withStepUp wrapper opens the password dialog on 403 step_up_required and retries.
      await withStepUp(() => api("/workspace", { method: "PATCH", body: JSON.stringify({ name: wsName.trim() }) }));
      await refresh();
      push(t("settings.saved", {}, "已保存。"), "success");
    } catch (e) {
      if (!(e instanceof ApiError && (e.code === "step_up_required" || e.code === "step_up_strong_required"))) {
        push(e instanceof ApiError ? e.detail : "保存失败", "error");
      }
    } finally {
      setWsBusy(false);
    }
  };

  const changePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setPwdError(null);
    if (pwd.new_password !== pwd.confirm) {
      setPwdError(t("settings.passwordMismatch", {}, "两次输入的新密码不一致。"));
      return;
    }
    setPwdBusy(true);
    try {
      await api("/me/password", { method: "POST", body: JSON.stringify({ old_password: pwd.old_password, new_password: pwd.new_password }) });
      setPwd({ old_password: "", new_password: "", confirm: "" });
      push(t("settings.passwordChanged", {}, "密码已更新，其他会话已退出。"), "success");
    } catch (err) {
      setPwdError(err);
    } finally {
      setPwdBusy(false);
    }
  };

  const revokeDevice = async (id: string) => {
    try {
      await api(`/me/trusted-devices/${id}`, { method: "DELETE" });
      push("已撤销该可信浏览器", "success");
      void devicesQuery.refetch();
    } catch (e) {
      push(e instanceof ApiError ? e.detail : "撤销失败", "error");
    }
  };

  const addIpRule = async (confirmSelf = false) => {
    if (!ipForm.cidr.trim()) return;
    setIpBusy(true);
    setIpError(null);
    try {
      await withStepUp(() =>
        api(`/ip-rules${confirmSelf ? "?confirm_self=true" : ""}`, { method: "POST", body: JSON.stringify({ effect: ipForm.effect, cidr: ipForm.cidr.trim(), note: ipForm.note.trim() }) })
      );
      setIpForm({ effect: "deny", cidr: "", note: "" });
      push("IP 规则已添加", "success");
      void ipQuery.refetch();
    } catch (e) {
      if (e instanceof ApiError && e.code === "ip_would_block_self") {
        if (window.confirm(`${e.detail}\n\n${t("settings.ipBlockSelf", {}, "该规则会立即拦截你当前的访问地址，保存后将无法访问控制台。确定继续？")}`)) {
          await addIpRule(true);
        }
      } else if (!(e instanceof ApiError && (e.code === "step_up_required" || e.code === "step_up_strong_required"))) {
        setIpError(e);
      }
    } finally {
      setIpBusy(false);
    }
  };

  const deleteRule = async (id: string) => {
    try {
      await withStepUp(() => api(`/ip-rules/${id}`, { method: "DELETE" }));
      push("规则已删除", "success");
      void ipQuery.refetch();
    } catch (e) {
      if (!(e instanceof ApiError && (e.code === "step_up_required" || e.code === "step_up_strong_required"))) {
        push(e instanceof ApiError ? e.detail : "删除失败", "error");
      }
    }
  };

  const tzOptions = Array.from(new Set([...TIMEZONES, me.user.timezone]));

  return (
    <div className="page settings-page">
      <div className="page-head">
        <div>
          <div className="eyebrow">PREFERENCES & SECURITY</div>
          <h1 className="display page-title">{t("settings.title", {}, "设置")}</h1>
          <p className="page-sub">{t("settings.subtitle", {}, "个人资料、密码、可信浏览器与访问规则。")}</p>
        </div>
      </div>

      <div className="settings-grid">
        <section className="panel settings-card">
          <div className="settings-card-head"><div className="settings-icon"><UserRound size={18} /></div><div><div className="eyebrow">PROFILE</div><h2>{t("settings.profile", {}, "个人资料")}</h2></div></div>
          <div className="form-grid two">
            <Field label={t("settings.name", {}, "显示姓名")}>
              <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={50} />
            </Field>
            <Field label={t("settings.timezone", {}, "时区")} hint="用于界面显示日期与自动填写日期字段。">
              <Select value={tz} onChange={(e) => setTz(e.target.value)}>
                {tzOptions.map((z) => <option key={z} value={z}>{z}</option>)}
              </Select>
            </Field>
          </div>
          <div className="settings-actions"><Button variant="primary" icon={<Save size={15} />} onClick={() => void saveProfile()} loading={profileBusy}>{t("settings.save", {}, "保存更改")}</Button></div>
        </section>

        <section className="panel settings-card">
          <div className="settings-card-head"><div className="settings-icon"><KeyRound size={18} /></div><div><div className="eyebrow">PASSWORD</div><h2>{t("settings.changePassword", {}, "修改密码")}</h2></div></div>
          <p className="muted small">{t("settings.changePasswordHelp", {}, "修改后，除当前会话外的其他登录会话将失效。")}</p>
          <form onSubmit={(e) => void changePassword(e)} className="form-stack">
            <Field label={t("settings.oldPassword", {}, "当前密码")}>
              <Input type="password" autoComplete="current-password" value={pwd.old_password} onChange={(e) => setPwd({ ...pwd, old_password: e.target.value })} />
            </Field>
            <div className="form-grid two">
              <Field label={t("settings.newPassword", {}, "新密码（至少 10 位，含字母与数字）")}>
                <Input type="password" autoComplete="new-password" value={pwd.new_password} onChange={(e) => setPwd({ ...pwd, new_password: e.target.value })} />
              </Field>
              <Field label={t("settings.confirmPassword", {}, "确认新密码")}>
                <Input type="password" autoComplete="new-password" value={pwd.confirm} onChange={(e) => setPwd({ ...pwd, confirm: e.target.value })} />
              </Field>
            </div>
            {pwdError ? <ErrorNotice error={pwdError} /> : null}
            <div className="settings-actions"><Button type="submit" variant="primary" loading={pwdBusy} disabled={!pwd.old_password || !pwd.new_password || !pwd.confirm}>{t("settings.updatePassword", {}, "更新密码")}</Button></div>
          </form>
        </section>

        {!feature("ipRules") || !me.permissions.manage_ip ? null : hiddenNav.includes("settings.ip") ? null : (
          <section className="panel settings-card settings-wide">
            <div className="settings-card-head"><div className="settings-icon"><MapPin size={18} /></div><div><div className="eyebrow">IP ACCESS</div><h2>{t("settings.ipTitle", {}, "IP 黑白名单")}</h2></div></div>
            <p className="muted small">{t("settings.ipHelp", {}, "仅作用于控制台登录与接口访问，不影响已发出的签署链接；拒绝规则优先。")}</p>
            <div className="ip-add-row">
              <Select value={ipForm.effect} onChange={(e) => setIpForm({ ...ipForm, effect: e.target.value })} aria-label={t("settings.ipEffect", {}, "规则")}>
                <option value="deny">{t("settings.ipDeny", {}, "拒绝")}</option>
                <option value="allow">{t("settings.ipAllow", {}, "允许")}</option>
              </Select>
              <Input className="mono" value={ipForm.cidr} onChange={(e) => setIpForm({ ...ipForm, cidr: e.target.value })} placeholder={t("settings.ipCidrPlaceholder", {}, "例如：203.0.113.8 或 10.0.0.0/8")} aria-label={t("settings.ipCidr", {}, "IP 或 CIDR")} />
              <Input value={ipForm.note} onChange={(e) => setIpForm({ ...ipForm, note: e.target.value })} placeholder={t("settings.ipNotePlaceholder", {}, "例如：办公室出口 IP")} maxLength={120} aria-label={t("settings.ipNote", {}, "备注")} />
              <Button variant="outline" onClick={() => void addIpRule()} loading={ipBusy} disabled={!ipForm.cidr.trim()}>{t("settings.ipAdd", {}, "添加规则")}</Button>
            </div>
            {ipError ? <ErrorNotice error={ipError} /> : null}
            {ipQuery.data?.items?.length ? (
              <div className="ip-list">
                {ipQuery.data.items.map((r: any) => (
                  <div key={r.id} className="ip-row">
                    <span className={`effect-chip ${r.effect}`}>{r.effect === "deny" ? t("settings.ipDeny", {}, "拒绝") : t("settings.ipAllow", {}, "允许")}</span>
                    <code className="mono">{r.cidr}</code>
                    <span className="muted small">{r.note || "—"}</span>
                    <button type="button" className="icon-btn danger" onClick={() => void deleteRule(r.id)} aria-label="删除规则"><Trash2 size={15} /></button>
                  </div>
                ))}
              </div>
            ) : <p className="muted small">{t("settings.ipEmpty", {}, "尚未配置 IP 规则。")}</p>}
            <p className="fine-print">当前访问地址：<code className="mono">{ipQuery.data?.current_ip || "—"}</code>。若白名单存在，仅白名单内的地址可访问；拒绝规则始终优先。</p>
          </section>
        )}

        {feature("webauthn") ? (
          <section className="panel settings-card settings-wide passkeys-card">
            <div className="settings-card-head">
              <div className="settings-icon"><Fingerprint size={18} /></div>
              <div><div className="eyebrow">PASSKEYS / WEBAUTHN</div><h2>{t("settings.passkeysTitle", {}, "通行密钥（Passkey）")}</h2></div>
              <div className="settings-card-action">
                <Button variant="outline" size="sm" icon={<Plus size={14} />} loading={passkeyBusy} disabled={!passkeySupported} onClick={() => void registerMyPasskey()}>
                  {t("settings.passkeyRegister", {}, "注册通行密钥")}
                </Button>
              </div>
            </div>
            <p className="muted small">{t("settings.passkeysHelp", {}, "使用设备指纹、面容或安全密钥登录。未注册或设备不支持时，仍可使用密码与可信浏览器。")}</p>
            {!passkeySupported ? <p className="inline-error">{t("settings.passkeyUnsupported", {}, "当前浏览器不支持 WebAuthn 通行密钥。")}</p> : null}
            {passkeyError ? <p className="inline-error" role="alert">{passkeyError}</p> : null}
            {passkeysQuery.data?.items?.length ? (
              <div className="device-list">
                {passkeysQuery.data.items.map((c: any) => (
                  <div key={c.id} className="device-row">
                    <div className="settings-icon sm"><Fingerprint size={16} /></div>
                    <div className="device-text">
                      <strong>{c.name}</strong>
                      <span>注册 {formatDateTime(c.created_at, me.user.timezone)} · {c.last_used_at ? `最近使用 ${formatDateTime(c.last_used_at, me.user.timezone)}` : "尚未用于登录"}</span>
                    </div>
                    <Button variant="outline" size="sm" onClick={() => void revokeMyPasskey(c.id, c.name)}>{t("settings.deviceRevoke", {}, "撤销")}</Button>
                  </div>
                ))}
              </div>
            ) : <p className="muted small">{t("settings.passkeyEmpty", {}, "还没有通行密钥。")}</p>}
            <p className="fine-print">RP ID：<code className="mono">{passkeysQuery.data?.rp_id || "—"}</code>。通行密钥仅用于控制台登录，不替代签署页的访问验证与披露同意。</p>
          </section>
        ) : null}

        {feature("trustedBrowser") ? (
          <section className="panel settings-card settings-wide">
            <div className="settings-card-head"><div className="settings-icon"><Laptop size={18} /></div><div><div className="eyebrow">TRUSTED BROWSERS</div><h2>{t("settings.devicesTitle", {}, "可信浏览器")}</h2></div></div>
            <p className="muted small">{t("settings.devicesHelp", {}, "已绑定免密的浏览器。撤销后，该浏览器下次需要密码与真人验证。")}</p>
            {devicesQuery.data?.items?.length ? (
              <div className="device-list">
                {devicesQuery.data.items.map((d: any) => (
                  <div key={d.id} className="device-row">
                    <div className="settings-icon sm"><Laptop size={16} /></div>
                    <div className="device-text"><strong>{d.label}</strong><span>创建 {formatDateTime(d.created_at, me.user.timezone)} · {t("settings.deviceLastUsed", {}, "最近使用")} {formatDateTime(d.last_used_at || d.created_at, me.user.timezone)}</span></div>
                    <Button variant="outline" size="sm" onClick={() => void revokeDevice(d.id)}>{t("settings.deviceRevoke", {}, "撤销")}</Button>
                  </div>
                ))}
              </div>
            ) : <p className="muted small">{t("settings.devicesEmpty", {}, "还没有可信浏览器。")}</p>}
          </section>
        ) : null}

        {canRetention ? (
          <section className="panel settings-card settings-wide retention-card">
            <div className="settings-card-head">
              <div className="settings-icon"><ShieldCheck size={18} /></div>
              <div><div className="eyebrow">RETENTION</div><h2>{t("retention.title", {}, "数据留存与清理")}</h2></div>
              <div className="settings-card-action"><Button variant="outline" size="sm" icon={<RefreshCw size={14} />} loading={retentionQuery.isFetching} onClick={() => void retentionQuery.refetch()}>刷新</Button></div>
            </div>
            <p className="muted small">{t("retention.help", {}, "超过留存期限的已终结信封（完成/拒绝/作废）可清理内容；法律保全中的信封不会被清理。清理后信封仅保留占位记录，审计日志与证据链不受影响。")}</p>
            <p className="fine-print">{t("retention.autoNote", {}, "Worker 会按留存天数周期性自动清理；0 表示关闭自动清理。")}</p>
            {retentionQuery.data ? (
              retentionQuery.data.enabled ? (
                <div className="retention-box">
                  <div className="retention-meta">
                    <span>{t("retention.days", {}, "当前留存天数")}：<strong>{retentionQuery.data.retention_days}</strong></span>
                    <span>{t("retention.cutoff", {}, "截止时间（UTC）")}：<code className="mono">{retentionQuery.data.cutoff || "—"}</code></span>
                  </div>
                  <div className="retention-counts">
                    <span>{t("retention.eligible", {}, "可清理")} <strong>{retentionQuery.data.eligible_count}</strong></span>
                    <span>{t("retention.held", {}, "法律保全保护中")} <strong>{retentionQuery.data.held_count}</strong></span>
                  </div>
                  {retentionQuery.data.eligible?.length ? (
                    <ul className="retention-list">
                      {retentionQuery.data.eligible.slice(0, 8).map((it: any) => (
                        <li key={it.id}><span>{it.title}</span><span className="muted small">{it.status} · {it.purge_after}</span></li>
                      ))}
                    </ul>
                  ) : <p className="muted small">{t("retention.empty", {}, "当前没有超过留存期限的信封。")}</p>}
                  <div className="settings-actions">
                    <Button variant="danger" icon={<Trash2 size={15} />} loading={retentionBusy} disabled={!retentionQuery.data.eligible_count} onClick={() => void runRetention()}>{t("retention.run", {}, "执行清理")}</Button>
                  </div>
                </div>
              ) : <p className="muted small">{t("retention.disabled", {}, "留存策略已关闭（retentionDays=0 或功能开关未开启）。")}</p>
            ) : retentionQuery.isLoading ? <p className="muted small">正在加载留存预览…</p> : null}
          </section>
        ) : null}

        {me.permissions.manage_config ? (
          <section className="panel settings-card settings-wide disclosure-card">
            <div className="settings-card-head"><div className="settings-icon"><FileText size={18} /></div><div><div className="eyebrow">DISCLOSURE</div><h2>电子记录与签名披露声明</h2></div></div>
            <p className="muted small">已发出的信封始终引用创建时锁定的披露版本；发布新版本只影响此后新建的信封，旧版本永久保留。</p>
            {wsDetailQuery.data?.disclosure_versions?.length ? (
              <div className="retention-list">
                {wsDetailQuery.data.disclosure_versions.map((v: any) => (
                  <li key={v.id}><span>v{v.version} {v.active ? "· 当前生效" : ""}</span><span className="muted small mono">{String(v.sha256).slice(0, 16)}…</span></li>
                ))}
              </div>
            ) : null}
            <Field label="发布新版本（正文）" hint="至少 20 个字符；保存需再认证。">
              <Textarea rows={4} value={discBody} onChange={(e) => setDiscBody(e.target.value)} maxLength={20000} placeholder="输入新版《电子记录与签名披露声明》全文…" />
            </Field>
            <div className="settings-actions"><Button variant="outline" icon={<Save size={15} />} loading={discBusy} disabled={!discBody.trim()} onClick={() => void publishDisclosure()}>发布新版本</Button></div>
          </section>
        ) : null}

        {feature("evidencePackage") && caQuery.data ? (
          <section className="panel settings-card settings-wide ca-card">
            <div className="settings-card-head"><div className="settings-icon"><ShieldCheck size={18} /></div><div><div className="eyebrow">SELF-BUILT CA</div><h2>{t("ca.title", {}, "证据签名 CA（自建）")}</h2></div></div>
            <p className="muted small">{t("ca.help", {}, "自建根 CA 与证据签名证书用于对证据包 manifest 做分离式签名，便于离线校验证书链与签名；该 CA 不被公共信任库信任，不等同于持牌 CA/合格电子签名。")}</p>
            <div className="ca-grid">
              <div><span>{t("ca.rootFingerprint", {}, "根证书 SHA-256 指纹")}</span><code className="mono">{caQuery.data.root?.fingerprint_sha256}</code><small>{t("ca.validUntil", {}, "有效期至")} {String(caQuery.data.root?.not_after || "").slice(0, 10)}</small></div>
              <div><span>{t("ca.signerFingerprint", {}, "签名证书 SHA-256 指纹")}</span><code className="mono">{caQuery.data.signer?.fingerprint_sha256}</code><small>{t("ca.validUntil", {}, "有效期至")} {String(caQuery.data.signer?.not_after || "").slice(0, 10)} · {caQuery.data.scheme}</small></div>
            </div>
            <div className="settings-actions">
              <a className="btn btn-outline btn-sm" href="/api/v1/verify/ca/root.pem" download="qiyin-self-built-root-ca.pem"><FileText size={14} /><span>{t("ca.downloadRoot", {}, "下载根证书")}</span></a>
              <span className="ca-badge">{t("ca.selfBuilt", {}, "自建 CA · 非公共信任")}</span>
            </div>
          </section>
        ) : null}

        {me.permissions.manage_workspace ? (
          <section className="panel settings-card">
            <div className="settings-card-head"><div className="settings-icon"><ShieldCheck size={18} /></div><div><div className="eyebrow">WORKSPACE</div><h2>{t("settings.workspace", {}, "工作区")}</h2></div></div>
            <Field label={t("settings.workspaceName", {}, "工作区名称")}>
              <Input value={wsName} onChange={(e) => setWsName(e.target.value)} maxLength={80} />
            </Field>
            <div className="settings-actions"><Button variant="primary" icon={<Save size={15} />} onClick={() => void saveWorkspace()} loading={wsBusy} disabled={!wsName.trim()}>{t("settings.save", {}, "保存更改")}</Button></div>
          </section>
        ) : null}
      </div>
    </div>
  );
}
