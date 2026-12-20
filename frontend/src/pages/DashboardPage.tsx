import React from "react";
import { Link, useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, ArrowUpRight, BookOpen, CheckCircle2, Clock3, FilePlus2, HardDrive, Inbox, LayoutTemplate, Plus, ShieldCheck } from "lucide-react";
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
    { key: "active", label: t("dashboard.stat.active", {}, "进行中"), value: stats.active, tone: "indigo", icon: <Clock3 size={17} /> },
    { key: "waiting", label: t("dashboard.stat.waiting", {}, "等待签署"), value: stats.waiting, tone: "teal", icon: <ShieldCheck size={17} /> },
    { key: "completed", label: t("dashboard.stat.completed", {}, "已完成"), value: stats.completed, tone: "seal", icon: <CheckCircle2 size={17} /> },
    { key: "attention", label: t("dashboard.stat.attention", {}, "需关注"), value: stats.attention, tone: "amber", icon: <AlertTriangle size={17} /> },
  ];
  const demoAvailable = Boolean(config.meta?.runtime?.demoMode) && Boolean(me?.permissions?.manage_config);
  const hiddenNav = hideFor("nav");
  const quickActions: { to: string; title: string; desc: string; icon: React.ReactNode; tone: string }[] = [];
  if (canSend) quickActions.push({ to: "/app/envelopes/new", title: t("dashboard.quick.new", {}, "新建信封"), desc: t("dashboard.quick.newDesc", {}, "上传文档，发给参与方"), icon: <FilePlus2 size={18} />, tone: "seal" });
  if (feature("templates") && !hiddenNav.includes("templates")) quickActions.push({ to: "/app/templates", title: t("nav.templates", {}, "模板"), desc: t("dashboard.quick.templatesDesc", {}, "复用模板与批量发送"), icon: <LayoutTemplate size={18} />, tone: "indigo" });
  if (feature("envelopeAccessControl") && !hiddenNav.includes("accessRequests")) quickActions.push({ to: "/app/access-requests", title: t("nav.accessRequests", {}, "查看申请"), desc: t("dashboard.quick.accessDesc", {}, "审批或跟踪查看申请"), icon: <ShieldCheck size={18} />, tone: "teal" });
  quickActions.push({ to: "/app/manual", title: t("nav.manual", {}, "操作手册"), desc: t("dashboard.quick.manualDesc", {}, "流程图 · 操作步骤 · FAQ"), icon: <BookOpen size={18} />, tone: "amber" });
  const savedBytes = data?.storage?.saved_bytes ?? 0;
  const physicalBytes = data?.storage?.physical_bytes ?? 0;
  const dedupeRate = savedBytes + physicalBytes > 0 ? Math.round((savedBytes / (savedBytes + physicalBytes)) * 100) : 0;

  return (
    <div className="page dashboard-page">
      <section className="hero">
        <div className="hero-copy">
          <div className="eyebrow">{t("dashboard.eyebrow", {}, "今天的工作台")} · {formatDate(new Date().toISOString(), me?.user.timezone)}</div>
          <h1 className="display hero-title">{t("dashboard.title", {}, "今日待办，落印为凭")}</h1>
          <p className="hero-sub">{t("dashboard.subtitle", {}, "查看需要你处理的签署，以及最近发出的每一封信封。")}</p>
          <div className="hero-chips">
            <span className="hero-chip"><i className="hero-chip-dot" />{t("dashboard.chip.trace", {}, "证据链自动留痕")}</span>
            <span className="hero-chip">{t("dashboard.chip.cert", {}, "完成证书与数字签名")}</span>
            <span className="hero-chip">{t("dashboard.chip.verify", {}, "离线可验证产物")}</span>
          </div>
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
            <span className="stat-icon" aria-hidden="true">{s.icon}</span>
            <span className="stat-label">{s.label}</span>
            <strong className="stat-value">{isLoading ? "—" : s.value}</strong>
            <span className="stat-rule" />
          </div>
        ))}
      </section>

      {error ? <ErrorNotice error={error} onRetry={() => void refetch()} /> : null}

      {quickActions.length ? (
        <section className="quick-grid" aria-label="快捷操作">
          {quickActions.map((item) => (
            <Link key={item.to} to={item.to} className={`quick-tile tone-${item.tone}`}>
              <span className="quick-icon" aria-hidden="true">{item.icon}</span>
              <span className="quick-copy">
                <strong>{item.title}</strong>
                <span>{item.desc}</span>
              </span>
              <ArrowUpRight size={15} />
            </Link>
          ))}
        </section>
      ) : null}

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
            <div className="storage-meter" aria-hidden="true"><span style={{ width: `${Math.min(100, Math.max(0, dedupeRate))}%` }} /></div>
            <div className="storage-mini-meta">
              <span>去重节省 <strong>{formatBytes(data.storage.saved_bytes)}</strong></span>
              <span>唯一对象 <strong>{data.storage.object_count}</strong></span>
              <span>去重率 <strong>{dedupeRate}%</strong></span>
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
