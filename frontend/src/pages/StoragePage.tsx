import React, { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, HardDrive, RefreshCw, Trash2 } from "lucide-react";
import { useAuth } from "../auth/AuthProvider";
import { useConfig } from "../config/ConfigProvider";
import { Button, EmptyState, ErrorNotice, Field, Input, Modal, Spinner, StatusBadge, useToast } from "../components/ui";
import { useStepUp } from "../components/StepUp";
import { api, ApiError } from "../lib/api";
import { formatBytes, formatDateTime } from "../lib/format";

export function StoragePage() {
  const { t, feature } = useConfig();
  const { me } = useAuth();
  const { push } = useToast();
  const { withStepUp } = useStepUp();
  const [open, setOpen] = useState(false);
  const [confirmName, setConfirmName] = useState("");
  const [busy, setBusy] = useState(false);
  const [cleanError, setCleanError] = useState<unknown>(null);
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ["storage"],
    queryFn: () => api("/storage/usage"),
    enabled: feature("storageManagement"),
  });
  if (!feature("storageManagement")) {
    return <div className="page"><EmptyState title="存储管理未启用" desc="管理员可在配置中心开启 storageManagement 功能开关。" /></div>;
  }
  const canClean = Boolean(me?.permissions?.cleanup_storage);
  const candidates = data?.cleanup_candidates || { count: 0, bytes: 0, items: [] };
  const cleanup = async () => {
    if (confirmName.trim() !== me?.workspace.name) {
      setCleanError("请输入完整的工作区名称");
      return;
    }
    setBusy(true);
    setCleanError(null);
    try {
      // Storage cleanup is a sensitive operation: withStepUp opens the password dialog
      // on 403 step_up_required and retries once the step-up token is issued.
      const res = await withStepUp(() => api("/storage/cleanup", { method: "POST", body: JSON.stringify({ confirm_name: confirmName.trim() }) }));
      push(t("storage.cleaned", { n: res.removed_count }, `已清理 ${res.removed_count} 个对象。`), "success");
      setOpen(false);
      setConfirmName("");
      void refetch();
    } catch (e) {
      if (!(e instanceof ApiError && (e.code === "step_up_required" || e.code === "step_up_strong_required"))) {
        setCleanError(e);
      }
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="page storage-page">
      <div className="page-head">
        <div>
          <div className="eyebrow">STORAGE</div>
          <h1 className="display page-title">{t("storage.title", {}, "存储与清理")}</h1>
          <p className="page-sub">{t("storage.subtitle", {}, "内容寻址去重，让同一份文件只存一次；清理操作全部留痕。")}</p>
        </div>
        <Button variant="outline" icon={<RefreshCw size={15} />} onClick={() => void refetch()}>刷新</Button>
      </div>
      {error ? <ErrorNotice error={error} onRetry={() => void refetch()} /> : null}
      {isLoading || !data ? <Spinner label="正在统计存储…" /> : (
        <>
          <section className="storage-stats">
            <div className="stat-card tone-ink"><span className="stat-label">{t("storage.uniqueBytes", {}, "物理占用")}</span><strong className="stat-value">{formatBytes(data.physical_bytes)}</strong><span className="stat-rule" /></div>
            <div className="stat-card tone-indigo"><span className="stat-label">{t("storage.logicalBytes", {}, "逻辑用量")}</span><strong className="stat-value">{formatBytes(data.logical_bytes)}</strong><span className="stat-rule" /></div>
            <div className="stat-card tone-teal"><span className="stat-label">{t("storage.saved", {}, "去重节省")}</span><strong className="stat-value">{formatBytes(data.saved_bytes)}</strong><span className="stat-rule" /></div>
            <div className="stat-card tone-seal"><span className="stat-label">{t("storage.objects", {}, "唯一对象")}</span><strong className="stat-value">{data.object_count}</strong><span className="stat-rule" /></div>
          </section>
          <div className="dash-grid">
            <section className="panel">
              <div className="section-head"><div><div className="eyebrow">TOP ENVELOPES</div><h2 className="section-title">{t("storage.byEnvelope", {}, "占用最高的信封")}</h2></div></div>
              {data.top_envelopes?.length ? (
                <div className="env-rows">
                  {data.top_envelopes.map((e: any) => (
                    <div key={e.envelope_id} className="env-row is-static">
                      <div className="env-row-main"><div className="env-row-title"><HardDrive size={17} /><strong>{e.title}</strong></div><div className="env-row-meta"><StatusBadge status={e.status} /><span className="mono">{e.envelope_id.slice(0, 8)}…</span></div></div>
                      <strong className="nowrap">{formatBytes(e.bytes)}</strong>
                    </div>
                  ))}
                </div>
              ) : <EmptyState title={t("storage.empty", {}, "存储为空。")} />}
            </section>
            <aside className="panel cleanup-panel">
              <div className="eyebrow">CLEANUP</div>
              <h3>{t("storage.cleanupTitle", {}, "可清理内容")}</h3>
              <p>{t("storage.cleanupHelp", {}, "已删除且超过宽限期的草稿与文件可被安全清理；清理前会再次确认没有有效引用。")}</p>
              <div className="cleanup-num">{candidates.count} <span>个对象 · {formatBytes(candidates.bytes)}</span></div>
              {candidates.count > 0 ? (
                <ul className="cleanup-list">
                  {candidates.items.slice(0, 5).map((it: any) => <li key={it.sha256}><code className="mono">{it.sha256.slice(0, 16)}…</code><span>{formatBytes(it.size_bytes)}</span></li>)}
                </ul>
              ) : <p className="muted small">{t("storage.cleanupNone", {}, "当前没有可清理的内容。")}</p>}
              <Button variant="danger" icon={<Trash2 size={15} />} disabled={!canClean || candidates.count === 0} onClick={() => { setConfirmName(""); setCleanError(null); setOpen(true); }}>
                {t("storage.cleanupButton", {}, "清理可回收内容")}
              </Button>
              {!canClean ? <p className="fine-print">仅所有者与管理员可执行清理。</p> : null}
            </aside>
          </div>
        </>
      )}
      <Modal
        open={open}
        onClose={() => !busy && setOpen(false)}
        title={t("storage.confirmTitle", {}, "确认执行清理？")}
        eyebrow="CLEANUP"
        size="sm"
        footer={
          <>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={busy}>取消</Button>
            <Button variant="danger" onClick={() => void cleanup()} loading={busy} disabled={!confirmName.trim()}> {t("storage.confirmButton", {}, "确认清理")}</Button>
          </>
        }
      >
        <p>{t("storage.confirmHelp", { name: me?.workspace.name || "" }, `此操作不可恢复。将清理无引用的对象，证据事件不会删除。请输入工作区名称“${me?.workspace.name || ""}”以确认。`)}</p>
        <Field label="确认工作区名称" error={cleanError instanceof Error ? cleanError.message : cleanError ? "清理失败" : undefined}>
          <Input value={confirmName} onChange={(e) => setConfirmName(e.target.value)} placeholder={t("storage.confirmPlaceholder", {}, "输入工作区名称")} data-autofocus />
        </Field>
      </Modal>
    </div>
  );
}
