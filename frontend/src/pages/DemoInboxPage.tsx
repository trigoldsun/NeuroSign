import React from "react";
import { useQuery } from "@tanstack/react-query";
import { ExternalLink, Inbox, Mail } from "lucide-react";
import { useConfig } from "../config/ConfigProvider";
import { EmptyState, ErrorNotice, Spinner } from "../components/ui";
import { api } from "../lib/api";
import { formatDateTime } from "../lib/format";

export function DemoInboxPage() {
  const { t, config } = useConfig();
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ["demo-inbox"],
    queryFn: () => api("/demo-inbox"),
    refetchInterval: 4000,
  });
  if (!config.meta?.runtime?.demoMode) {
    return <div className="page"><EmptyState title="演示收件箱未启用" desc="仅开发环境且 DEMO_MODE=true 时可用。" /></div>;
  }
  return (
    <div className="page inbox-page">
      <div className="page-head">
        <div>
          <div className="eyebrow">DEMO INBOX · 仅开发环境</div>
          <h1 className="display page-title">演示收件箱</h1>
          <p className="page-sub">所有邀请、验证码、提醒和完成通知都会在这里捕获；生产环境请配置真实 SMTP。</p>
        </div>
      </div>
      {error ? <ErrorNotice error={error} onRetry={() => void refetch()} /> : null}
      {isLoading ? <Spinner label="正在加载邮件…" /> : data?.items?.length ? (
        <div className="mail-list">
          {data.items.map((m: any) => (
            <article key={m.id} className="mail-card">
              <div className="mail-card-head">
                <div className="mail-icon"><Mail size={17} /></div>
                <div className="mail-meta">
                  <strong>{m.subject}</strong>
                  <span>收件人：{m.to_name} &lt;{m.to_email}&gt; · {formatDateTime(m.created_at)}</span>
                </div>
                <span className={`mail-template tpl-${m.template}`}>{m.template}</span>
                <span className={`result-pill ${m.status === "sent" ? "ok" : m.status === "failed" ? "bad" : "warn"}`}>{m.status === "sent" ? "已发送" : m.status === "failed" ? "发送失败" : m.status === "queued" ? "排队中" : m.status}</span>
              </div>
              <pre className="mail-body">{m.body_text}</pre>
              <div className="mail-foot">
                <span className="muted small">{m.envelope_title ? `信封：${m.envelope_title}` : ""}{m.error ? ` · 错误：${m.error}` : ""}</span>
                {m.link ? (
                  <a className="btn btn-outline btn-sm" href={m.link} target="_blank" rel="noreferrer">
                    <ExternalLink size={14} /><span>{m.template === "otp" ? "查看信封" : "打开链接"}</span>
                  </a>
                ) : null}
              </div>
            </article>
          ))}
        </div>
      ) : (
        <EmptyState seal={<Inbox size={42} />} title="演示收件箱为空" desc="发送一封信封后，邀请与验证码邮件会出现在这里。" />
      )}
    </div>
  );
}
