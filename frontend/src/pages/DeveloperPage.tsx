import React, { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Copy, KeyRound, Plus, RefreshCw, Trash2, Webhook } from "lucide-react";
import { useAuth } from "../auth/AuthProvider";
import { useConfig } from "../config/ConfigProvider";
import { Button, CopyButton, EmptyState, Field, Input, Spinner, useToast } from "../components/ui";
import { api, ApiError } from "../lib/api";
import { useStepUp } from "../components/StepUp";
import { formatDateTime } from "../lib/format";

const DEFAULT_EVENTS = ["envelope.sent", "envelope.completed", "envelope.declined", "envelope.voided"];

export function DeveloperPage() {
  const { t, feature } = useConfig();
  const { me } = useAuth();
  const { push } = useToast();
  const { withStepUp } = useStepUp();
  const [tab, setTab] = useState<"keys" | "webhooks">("keys");
  const [keyName, setKeyName] = useState("");
  const [keyBusy, setKeyBusy] = useState(false);
  const [newKey, setNewKey] = useState<any | null>(null);
  const [whName, setWhName] = useState("");
  const [whUrl, setWhUrl] = useState("");
  const [whEvents, setWhEvents] = useState<string[]>(DEFAULT_EVENTS);
  const [whBusy, setWhBusy] = useState(false);
  const [newWh, setNewWh] = useState<any | null>(null);
  const [selectedEp, setSelectedEp] = useState("");
  const [busyId, setBusyId] = useState("");

  const canKeys = feature("apiKeys") && me?.role && ["owner", "admin"].includes(me.role);
  const canHooks = feature("webhooks") && me?.role && ["owner", "admin"].includes(me.role);
  const keysQuery = useQuery({ queryKey: ["api-keys"], queryFn: () => api("/api-keys"), enabled: Boolean(canKeys) });
  const hooksQuery = useQuery({ queryKey: ["webhooks"], queryFn: () => api("/webhooks"), enabled: Boolean(canHooks) });
  const deliveriesQuery = useQuery({
    queryKey: ["webhook-deliveries", selectedEp],
    queryFn: () => api(`/webhooks/${selectedEp}/deliveries?limit=30`),
    enabled: Boolean(selectedEp) && Boolean(canHooks),
    refetchInterval: selectedEp ? 4000 : false,
  });
  const keys = keysQuery.data?.items || [];
  const hooks = hooksQuery.data?.items || [];
  const availableEvents: string[] = hooksQuery.data?.available_events || ["envelope.sent", "envelope.completed", "envelope.declined", "envelope.voided", "envelope.expired", "envelope.corrected", "recipient.completed"];
  const tabOptions = useMemo(() => [
    ...(canKeys ? [{ id: "keys" as const, label: t("developers.tab.keys", {}, "API Key") }] : []),
    ...(canHooks ? [{ id: "webhooks" as const, label: t("developers.tab.webhooks", {}, "Webhook") }] : []),
  ], [canKeys, canHooks, t]);
  const activeTab = tabOptions.some((x) => x.id === tab) ? tab : (tabOptions[0]?.id || "keys");

  const createKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!keyName.trim()) return;
    setKeyBusy(true);
    try {
      const res = await withStepUp(() => api("/api-keys", { method: "POST", body: JSON.stringify({ name: keyName.trim() }) }));
      setNewKey(res);
      setKeyName("");
      push("API Key 已创建", "success");
      void keysQuery.refetch();
    } catch (err) {
      if (!(err instanceof ApiError && err.code === "step_up_required")) push(err instanceof ApiError ? err.detail : "创建 API Key 失败", "error");
    } finally {
      setKeyBusy(false);
    }
  };

  const revokeKey = async (k: any) => {
    if (!window.confirm(`确定撤销 API Key「${k.name}」？撤销后立即失效。`)) return;
    setBusyId(k.id);
    try {
      await withStepUp(() => api(`/api-keys/${k.id}`, { method: "DELETE" }));
      push("API Key 已撤销", "success");
      void keysQuery.refetch();
    } catch (err) {
      if (!(err instanceof ApiError && err.code === "step_up_required")) push(err instanceof ApiError ? err.detail : "撤销失败", "error");
    } finally {
      setBusyId("");
    }
  };

  const toggleEvent = (ev: string) => {
    setWhEvents((prev) => (prev.includes(ev) ? prev.filter((x) => x !== ev) : [...prev, ev]));
  };

  const createWebhook = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!whName.trim() || !whUrl.trim() || !whEvents.length) return;
    setWhBusy(true);
    try {
      const res = await withStepUp(() => api("/webhooks", { method: "POST", body: JSON.stringify({ name: whName.trim(), url: whUrl.trim(), events: whEvents }) }));
      setNewWh(res);
      setWhName("");
      setWhUrl("");
      push("Webhook 已创建", "success");
      void hooksQuery.refetch();
    } catch (err) {
      if (!(err instanceof ApiError && err.code === "step_up_required")) push(err instanceof ApiError ? err.detail : "创建 Webhook 失败", "error");
    } finally {
      setWhBusy(false);
    }
  };

  const testHook = async (ep: any) => {
    setBusyId(ep.id);
    try {
      await withStepUp(() => api(`/webhooks/${ep.id}/test`, { method: "POST", body: JSON.stringify({}) }));
      push("测试事件已入队，稍后查看投递记录", "success");
      setSelectedEp(ep.id);
      window.setTimeout(() => void deliveriesQuery.refetch(), 1500);
    } catch (err) {
      if (!(err instanceof ApiError && err.code === "step_up_required")) push(err instanceof ApiError ? err.detail : "发送测试失败", "error");
    } finally {
      setBusyId("");
    }
  };

  const revokeHook = async (ep: any) => {
    if (!window.confirm(`确定撤销 Webhook「${ep.name}」？撤销后不再投递事件。`)) return;
    setBusyId(ep.id);
    try {
      await withStepUp(() => api(`/webhooks/${ep.id}`, { method: "DELETE" }));
      push("Webhook 已撤销", "success");
      if (selectedEp === ep.id) setSelectedEp("");
      void hooksQuery.refetch();
    } catch (err) {
      if (!(err instanceof ApiError && err.code === "step_up_required")) push(err instanceof ApiError ? err.detail : "撤销失败", "error");
    } finally {
      setBusyId("");
    }
  };

  return (
    <div className="page developers-page">
      <div className="page-head">
        <div>
          <div className="eyebrow">DEVELOPERS & INTEGRATION</div>
          <h1 className="display page-title">{t("developers.title", {}, "开发者")}</h1>
          <p className="page-sub">{t("developers.subtitle", {}, "API Key 与 Webhook 管理；密钥仅在创建时展示一次。")}</p>
        </div>
        <Button variant="outline" icon={<RefreshCw size={15} />} onClick={() => { void keysQuery.refetch(); void hooksQuery.refetch(); }}>刷新</Button>
      </div>

      {tabOptions.length > 1 ? (
        <div className="tpl-tabs" role="tablist">
          {tabOptions.map((o) => (
            <button key={o.id} type="button" className={activeTab === o.id ? "is-active" : ""} onClick={() => setTab(o.id)}>{o.label}</button>
          ))}
        </div>
      ) : null}

      {!canKeys && !canHooks ? (
        <section className="panel"><p className="muted">API Key / Webhook 功能已关闭，或当前角色无权管理。</p></section>
      ) : activeTab === "keys" ? (
        <div className="dev-layout">
          <section className="panel dev-create-panel">
            <div className="panel-heading compact">
              <div className="eyebrow">API KEY</div>
              <h2>{t("developers.keys.create", {}, "创建 API Key")}</h2>
              <p>用于服务端调用 <code className="mono">/api/v1/public/*</code>；请求头使用 <code className="mono">X-API-Key</code> 或 <code className="mono">Authorization: Bearer</code>。默认权限：read、send。</p>
            </div>
            <form className="dev-inline-form" onSubmit={(e) => void createKey(e)}>
              <Field label="Key 名称">
                <Input value={keyName} onChange={(e) => setKeyName(e.target.value)} placeholder="例如：合同系统生产集成" maxLength={80} />
              </Field>
              <Button type="submit" variant="primary" icon={<KeyRound size={15} />} loading={keyBusy} disabled={!keyName.trim()}>创建</Button>
            </form>
            {newKey ? (
              <div className="dev-secret-box">
                <strong>{t("developers.keys.secretOnce", {}, "请立即复制保存，密钥不会再次展示。")}</strong>
                <code className="mono">{newKey.api_key}</code>
                <CopyButton text={newKey.api_key} label="复制 API Key" />
              </div>
            ) : null}
          </section>

          <section className="panel table-panel">
            {keysQuery.isLoading ? <Spinner label="正在加载 API Key…" /> : !keys.length ? (
              <EmptyState seal={<KeyRound size={34} />} title={t("developers.keys.empty", {}, "还没有 API Key。")} desc="创建一个 API Key，供外部系统查询信封或从模板创建并发送信封。" />
            ) : (
              <div className="table-scroll">
                <table className="table">
                  <thead><tr><th>名称</th><th>前缀</th><th>权限</th><th>创建时间</th><th>最近使用</th><th /></tr></thead>
                  <tbody>
                    {keys.map((k: any) => (
                      <tr key={k.id} className={k.revoked_at ? "is-revoked" : ""}>
                        <td><strong>{k.name}</strong>{k.revoked_at ? <span className="you-chip">已撤销</span> : null}</td>
                        <td><code className="mono">{k.prefix}…</code></td>
                        <td>{(k.scopes || []).join(", ")}</td>
                        <td>{formatDateTime(k.created_at, me?.user.timezone)}</td>
                        <td>{k.last_used_at ? formatDateTime(k.last_used_at, me?.user.timezone) : "—"}</td>
                        <td className="cell-action">
                          {!k.revoked_at ? <button type="button" className="icon-btn danger" disabled={busyId === k.id} onClick={() => void revokeKey(k)} title="撤销 API Key" aria-label="撤销 API Key"><Trash2 size={16} /></button> : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      ) : (
        <div className="dev-layout">
          <section className="panel dev-create-panel">
            <div className="panel-heading compact">
              <div className="eyebrow">WEBHOOK</div>
              <h2>{t("developers.webhooks.create", {}, "创建 Webhook")}</h2>
              <p>事件发生后由 Worker 以 HMAC-SHA256 签名投递：<code className="mono">{'X-Qiyin-Signature: sha256=HMAC(secret, timestamp.body)'}</code>，失败按指数退避重试最多 5 次。</p>
            </div>
            <form className="form-stack" onSubmit={(e) => void createWebhook(e)}>
              <Field label="端点名称">
                <Input value={whName} onChange={(e) => setWhName(e.target.value)} placeholder="例如：合同归档系统" maxLength={80} />
              </Field>
              <Field label="回调 URL" hint="生产环境要求 HTTPS 且禁止内网/回环地址；本地演示可使用 http://api:8000/api/v1/dev/webhook-sink">
                <Input value={whUrl} onChange={(e) => setWhUrl(e.target.value)} placeholder="https://example.com/webhooks/qiyin" maxLength={500} />
              </Field>
              <Field label="订阅事件">
                <div className="event-checks">
                  {availableEvents.map((ev) => (
                    <label key={ev} className="event-check">
                      <input type="checkbox" checked={whEvents.includes(ev)} onChange={() => toggleEvent(ev)} />
                      <span>{ev}</span>
                    </label>
                  ))}
                </div>
              </Field>
              <Button type="submit" variant="primary" icon={<Plus size={15} />} loading={whBusy} disabled={!whName.trim() || !whUrl.trim() || !whEvents.length}>创建 Webhook</Button>
            </form>
            {newWh ? (
              <div className="dev-secret-box">
                <strong>{t("developers.webhooks.secret", {}, "签名密钥（仅展示一次）")}</strong>
                <code className="mono">{newWh.secret}</code>
                <CopyButton text={newWh.secret} label="复制签名密钥" />
              </div>
            ) : null}
          </section>

          <section className="panel dev-list-panel">
            {hooksQuery.isLoading ? <Spinner label="正在加载 Webhook…" /> : !hooks.length ? (
              <EmptyState seal={<Webhook size={34} />} title={t("developers.webhooks.empty", {}, "还没有 Webhook 端点。")} desc="创建一个端点并订阅事件，签名与重试由系统统一处理。" />
            ) : (
              <div className="hook-list">
                {hooks.map((ep: any) => (
                  <article key={ep.id} className={`hook-item ${ep.active ? "" : "is-revoked"}`}>
                    <div className="hook-main">
                      <div>
                        <strong>{ep.name}</strong>
                        <span className={`hook-status ${ep.active ? "is-active" : ""}`}>{ep.active ? "生效中" : "已撤销"}</span>
                      </div>
                      <code className="mono hook-url">{ep.url}</code>
                      <div className="hook-events">{(ep.events || []).map((ev: string) => <span key={ev}>{ev}</span>)}</div>
                    </div>
                    <div className="hook-actions">
                      {ep.active ? (
                        <>
                          <Button variant="outline" size="sm" loading={busyId === ep.id} onClick={() => void testHook(ep)}>发送测试</Button>
                          <Button variant="outline" size="sm" onClick={() => setSelectedEp(ep.id)}>投递记录</Button>
                          <button type="button" className="icon-btn danger" disabled={busyId === ep.id} onClick={() => void revokeHook(ep)} title="撤销 Webhook" aria-label="撤销 Webhook"><Trash2 size={16} /></button>
                        </>
                      ) : null}
                    </div>
                  </article>
                ))}
              </div>
            )}
            {selectedEp ? (
              <div className="delivery-panel">
                <div className="invite-pending-head">
                  <strong>{t("developers.webhooks.deliveries", {}, "投递记录")}</strong>
                  <button type="button" className="link-btn" onClick={() => void deliveriesQuery.refetch()}>刷新</button>
                </div>
                {deliveriesQuery.isLoading ? <Spinner label="正在加载投递记录…" /> : !(deliveriesQuery.data?.items || []).length ? (
                  <p className="fine-print">暂无投递记录。创建新信封并发送/完成后会自动入队。</p>
                ) : (
                  <div className="table-scroll">
                    <table className="table">
                      <thead><tr><th>事件</th><th>状态</th><th>尝试</th><th>HTTP</th><th>时间</th><th>错误</th></tr></thead>
                      <tbody>
                        {(deliveriesQuery.data?.items || []).map((d: any) => (
                          <tr key={d.id}>
                            <td><code className="mono">{d.event_type}</code></td>
                            <td><span className={`delivery-status is-${d.status}`}>{d.status}</span></td>
                            <td>{d.attempts}</td>
                            <td>{d.last_status_code ?? "—"}</td>
                            <td>{formatDateTime(d.delivered_at || d.created_at, me?.user.timezone)}</td>
                            <td className="delivery-error">{d.last_error || "—"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            ) : null}
          </section>
        </div>
      )}
    </div>
  );
}
