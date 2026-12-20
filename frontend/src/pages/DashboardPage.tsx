import React from "react";
import { Link, useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, FilePlus2, HardDrive, Inbox, Plus } from "lucide-react";
import { useAuth } from "../auth/AuthProvider";
import { useConfig } from "../config/ConfigProvider";
import { Button, EmptyState, ErrorNotice, SealLogo, SectionTitle, Spinner, StatusBadge } from "../components/ui";
import { api } from "../lib/api";
import { formatBytes, formatDate, formatDateTime, shortId } from "../lib/format";
import type { EnvelopeBrief } from "../lib/types";

export function DashboardPage() {
  const { t, config, feature, hideFor } = useConfig();
  const { me } = useAuth();
  const navigate = useNavigate();
  const canSend = Boolean(me?.permissions?.send) && feature("pdfUpload");
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ["dashboard"],
    queryFn: () => api("/dashboard"),
  });

  const showStorage = feature("storageManagement") && !hideFor("section").includes("dashboard.storage") && data?.storage;
  const stats = data?.stats || { active: 0, waiting: 0, completed: 0, attention: 0 };
  const statCards = [
    { key: "active", label: t("dashboard.stat.active", {}, "进行中"), value: stats.active, tone: "indigo" },
    { key: "waiting", label: t("dashboard.stat.waiting", {}, "等待签署"), value: stats.waiting, tone: "teal" },
    { key: "completed", label: t("dashboard.stat.completed", {}, "已完成"), value: stats.completed, tone: "seal" },
    { key: "attention", label: t("dashboard.stat.attention", {}, "需关注"), value: stats.attention, tone: "amber" },
  ];
  const demoAvailable = Boolean(config.meta?.runtime?.demoMode) && Boolean(me?.permissions?.manage_config);

  return (
    <div className="page dashboard-page">
      <section className="hero">
        <div className="hero-copy">
          <div className="eyebrow">{t("dashboard.eyebrow", {}, "今天的工作台")} · {formatDate(new Date().toISOString(), me?.user.timezone)}</div>
          <h1 className="display hero-title">{t("dashboard.title", {}, "今日待办，落印为凭")}</h1>
          <p className="hero-sub">{t("dashboard.subtitle", {}, "查看需要你处理的签署，以及最近发出的每一封信封。")}</p>
        </div>
        <div className="hero-actions">
          {demoAvailable ? (
            <Button variant="outline" icon={<Inbox size={16} />} onClick={() => navigate("/app/demo-inbox")}>
              演示收件箱
            </Button>
          ) : null}
          {canSend ? (
            <Button variant="primary" size="lg" icon={<Plus size={17} />} onClick={() => navigate("/app/envelopes/new")}>
              {t("dashboard.newEnvelope", {}, "新建信封")}
            </Button>
          ) : null}
        </div>
        <div className="hero-mark" aria-hidden="true">契</div>
      </section>

      <section className="stat-grid" aria-label="统计">
        {statCards.map((s) => (
          <div key={s.key} className={`stat-card tone-${s.tone}`}>
            <span className="stat-label">{s.label}</span>
            <strong className="stat-value">{isLoading ? "—" : s.value}</strong>
            <span className="stat-rule" />
          </div>
        ))}
      </section>

      {error ? <ErrorNotice error={error} onRetry={() => void refetch()} /> : null}

      <div className={`dash-grid ${showStorage ? "" : "is-single"}`}>
        <section className="panel recent-panel">
          <SectionTitle
            eyebrow="RECENT"
            title={t("dashboard.recent", {}, "最近信封")}
            right={
              <Link to="/app/envelopes" className="text-link">
                {t("dashboard.viewAll", {}, "查看全部")} <ArrowUpRight size={14} />
              </Link>
            }
          />
          {isLoading ? (
            <Spinner label="正在加载…" />
          ) : data?.recent?.length ? (
            <div className="env-rows">
              {data.recent.map((env: EnvelopeBrief) => (
                <button type="button" key={env.id} className="env-row" onClick={() => navigate(`/app/envelopes/${env.id}`)}>
                  <div className="env-row-main">
                    <div className="env-row-title">
                      <SealLogo size={22} />
                      <strong>{env.title}</strong>
                    </div>
                    <div className="env-row-meta">
                      <span>{formatDateTime(env.updated_at, me?.user.timezone)}</span>
                      <span>{env.recipient_count} 位参与方</span>
                      <span className="mono">{shortId(env.id)}</span>
                    </div>
                  </div>
                  <StatusBadge status={env.display_status} />
                </button>
              ))}
            </div>
          ) : (
            <EmptyState
              seal={<SealLogo size={42} />}
              title={t("dashboard.emptyTitle", {}, "还没有信封")}
              desc={t("dashboard.emptyDesc", {}, "上传第一份 PDF，安排收件人与字段，几分钟内发出。")}
              action={
                canSend ? (
                  <Button variant="primary" icon={<FilePlus2 size={16} />} onClick={() => navigate("/app/envelopes/new")}>
                    {t("dashboard.newEnvelope", {}, "新建信封")}
                  </Button>
                ) : null
              }
            />
          )}
        </section>

        {showStorage ? (
          <aside className="panel storage-mini">
            <div className="storage-mini-icon"><HardDrive size={18} /></div>
            <div className="eyebrow">STORAGE</div>
            <h3>{t("dashboard.storageTitle", {}, "存储用量")}</h3>
            <p>{t("dashboard.storageHelp", {}, "原文档与产物均按内容寻址，同一文件只存一份。")}</p>
            <div className="storage-mini-num">{formatBytes(data.storage.physical_bytes)}</div>
            <div className="storage-mini-meta">
              <span>去重节省 <strong>{formatBytes(data.storage.saved_bytes)}</strong></span>
              <span>唯一对象 <strong>{data.storage.object_count}</strong></span>
            </div>
            <Link to="/app/storage" className="text-link">
              查看存储详情 <ArrowUpRight size={14} />
            </Link>
          </aside>
        ) : null}
      </div>
    </div>
  );
}
