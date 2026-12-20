import React, { useEffect, useState } from "react";
import { NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { api, ApiError } from "../lib/api";
import {
  Archive,
  ArrowUpRight,
  BarChart3,
  BadgeCheck,
  BookOpen,
  Building2,
  ChevronDown,
  ChevronRight,
  FileStack,
  HardDrive,
  Inbox,
  KeyRound,
  LayoutDashboard,
  LayoutTemplate,
  LogOut,
  Menu,
  Plus,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Users,
  X,
} from "lucide-react";
import { useAuth } from "../auth/AuthProvider";
import { useConfig } from "../config/ConfigProvider";
import { SealLogo, useToast } from "./ui";
import { cx } from "../lib/format";

type NavItemKey =
  | "dashboard"
  | "envelopes"
  | "templates"
  | "accessRequests"
  | "members"
  | "permissions"
  | "reports"
  | "manual"
  | "audit"
  | "storage"
  | "developers"
  | "config"
  | "services"
  | "settings"
  | "demoInbox";

interface NavItemDef {
  to: string;
  end?: boolean;
  label: string;
  icon: React.ReactNode;
  show: boolean;
}

const DEFAULT_GROUP_ORDER = ["signing", "enterprise", "insights", "system", "account"];

// Each user type gets its own scenario order; empty/unavailable groups are filtered out,
// and items remain guarded by the config-driven permission matrix.
const ROLE_GROUP_ORDER: Record<string, string[]> = {
  owner: ["signing", "enterprise", "insights", "system", "account"],
  admin: ["signing", "enterprise", "insights", "system", "account"],
  sender: ["signing", "insights", "account", "enterprise", "system"],
  auditor: ["insights", "signing", "account", "enterprise", "system"],
};

function activeGroupFor(pathname: string, search: string): string {
  const tab = new URLSearchParams(search).get("tab");
  if (pathname === "/app" || pathname.startsWith("/app/envelopes") || pathname.startsWith("/app/templates") || pathname.startsWith("/app/access-requests")) {
    return "signing";
  }
  if (pathname.startsWith("/app/reports") || pathname.startsWith("/app/audit") || pathname.startsWith("/app/storage")) {
    return "insights";
  }
  if (pathname.startsWith("/app/members")) return "enterprise";
  if (pathname.startsWith("/app/config")) return tab === "permissions" ? "enterprise" : "system";
  if (pathname.startsWith("/app/developers")) return "system";
  if (pathname.startsWith("/app/manual") || pathname.startsWith("/app/settings") || pathname.startsWith("/app/demo-inbox")) return "account";
  return "";
}

export function AppShell() {
  const { me, logout } = useAuth();
  const { t, config, hideFor, feature, degraded } = useConfig();
  const { push } = useToast();
  const navigate = useNavigate();
  const location = useLocation();
  const [open, setOpen] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<string[]>([]);
  const workspacesQuery = useQuery({
    queryKey: ["me", "workspaces"],
    queryFn: () => api<{ items: { id: string; name: string; role: string; is_current: boolean }[] }>("/me/workspaces"),
  });
  const workspaces = workspacesQuery.data?.items || [];

  const activeGroupKey = activeGroupFor(location.pathname, location.search);
  const navStorageKey = me ? `qiyin:nav:collapsed:${me.workspace.id}:${me.role}` : "";

  useEffect(() => {
    if (!navStorageKey) return;
    let stored: string[] = [];
    try {
      const raw = window.localStorage.getItem(navStorageKey);
      const parsed = raw ? JSON.parse(raw) : [];
      if (Array.isArray(parsed)) stored = parsed.filter((value): value is string => typeof value === "string");
    } catch {
      stored = [];
    }
    // Never start with the group containing the current page collapsed.
    const next = stored.filter((key) => key !== activeGroupKey);
    if (activeGroupKey && next.length !== stored.length) {
      try {
        window.localStorage.setItem(navStorageKey, JSON.stringify(next));
      } catch {
        /* ignore storage errors */
      }
    }
    setCollapsedGroups(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navStorageKey]);

  useEffect(() => {
    if (!activeGroupKey) return;
    setCollapsedGroups((prev) => {
      if (!prev.includes(activeGroupKey)) return prev;
      const next = prev.filter((key) => key !== activeGroupKey);
      if (navStorageKey) {
        try {
          window.localStorage.setItem(navStorageKey, JSON.stringify(next));
        } catch {
          /* ignore storage errors */
        }
      }
      return next;
    });
  }, [activeGroupKey, navStorageKey, location.pathname, location.search]);

  const toggleGroup = (key: string) => {
    setCollapsedGroups((prev) => {
      const next = prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key];
      if (navStorageKey) {
        try {
          window.localStorage.setItem(navStorageKey, JSON.stringify(next));
        } catch {
          /* ignore storage errors */
        }
      }
      return next;
    });
  };

  const switchWorkspace = async (workspaceId: string) => {
    if (!workspaceId || workspaceId === me?.workspace.id || switching) return;
    setSwitching(true);
    try {
      await api("/me/switch-workspace", { method: "POST", body: JSON.stringify({ workspace_id: workspaceId }) });
      window.location.assign("/app");
    } catch (e) {
      push(e instanceof ApiError ? e.detail : "切换工作区失败", "error");
      setSwitching(false);
    }
  };

  useEffect(() => {
    setOpen(false);
    window.scrollTo(0, 0);
  }, [location.pathname]);

  if (!me) return null;
  const p = me.permissions || {};
  const hiddenNav = hideFor("nav");
  const demoAvailable = Boolean(config.meta?.runtime?.demoMode) && (p.manage_config || p.manage_members);

  const canCreate = Boolean(p.send) && feature("pdfUpload");

  const navItems: Record<NavItemKey, NavItemDef> = {
    dashboard: { to: "/app", end: true, label: t("nav.dashboard", {}, "工作台"), icon: <LayoutDashboard size={18} />, show: true },
    envelopes: { to: "/app/envelopes", label: t("nav.envelopes", {}, "信封"), icon: <FileStack size={18} />, show: true },
    templates: { to: "/app/templates", label: t("nav.templates", {}, "模板"), icon: <LayoutTemplate size={18} />, show: feature("templates") && !hiddenNav.includes("templates") },
    accessRequests: { to: "/app/access-requests", label: t("nav.accessRequests", {}, "查看申请"), icon: <ShieldCheck size={18} />, show: feature("envelopeAccessControl") && !hiddenNav.includes("accessRequests") },
    members: { to: "/app/members", label: t("nav.membersManage", {}, "成员管理"), icon: <Users size={18} />, show: Boolean(p.manage_members) && !hiddenNav.includes("members") },
    permissions: { to: "/app/config?tab=permissions", label: t("nav.rolePermissions", {}, "角色与权限"), icon: <ShieldCheck size={18} />, show: Boolean(p.manage_config) && !hiddenNav.includes("permissions") },
    reports: { to: "/app/reports", label: t("nav.reports", {}, "报表分析"), icon: <BarChart3 size={18} />, show: Boolean(p.view_reports) && feature("reports") && !hiddenNav.includes("reports") },
    audit: { to: "/app/audit", label: t("nav.audit", {}, "审计日志"), icon: <Archive size={18} />, show: Boolean(p.view_audit) && feature("auditLog") && !hiddenNav.includes("audit") },
    storage: { to: "/app/storage", label: t("nav.storage", {}, "存储"), icon: <HardDrive size={18} />, show: Boolean(p.view_storage) && feature("storageManagement") && !hiddenNav.includes("storage") },
    developers: { to: "/app/developers", label: t("nav.developers", {}, "开发者"), icon: <KeyRound size={18} />, show: Boolean(p.manage_config && (feature("apiKeys") || feature("webhooks"))) && !hiddenNav.includes("developers") },
    config: { to: "/app/config", label: t("nav.config", {}, "配置中心"), icon: <SlidersHorizontal size={18} />, show: Boolean(p.manage_config) && !hiddenNav.includes("config") },
    services: { to: "/app/config?tab=services", label: t("nav.messageServices", {}, "消息服务"), icon: <Settings size={18} />, show: Boolean(p.manage_integrations) && !hiddenNav.includes("services") },
    manual: { to: "/app/manual", label: t("nav.manual", {}, "操作手册"), icon: <BookOpen size={18} />, show: !hiddenNav.includes("manual") },
    settings: { to: "/app/settings", label: t("nav.settings", {}, "设置"), icon: <Settings size={18} />, show: !hiddenNav.includes("settings") },
    demoInbox: { to: "/app/demo-inbox", label: t("nav.demoInbox", {}, "演示收件箱"), icon: <Inbox size={18} />, show: demoAvailable && !hiddenNav.includes("demoInbox") },
  };

  const groupDefs: { key: string; captionKey: string; captionFallback: string; itemKeys: NavItemKey[] }[] = [
    { key: "signing", captionKey: "nav.group.signing", captionFallback: "签署协作", itemKeys: ["dashboard", "envelopes", "templates", "accessRequests"] },
    { key: "enterprise", captionKey: "nav.group.enterprise", captionFallback: "企业用户管理", itemKeys: ["members", "permissions"] },
    { key: "insights", captionKey: "nav.group.insights", captionFallback: "数据与审计", itemKeys: ["reports", "audit", "storage"] },
    { key: "system", captionKey: "nav.group.system", captionFallback: "系统与集成", itemKeys: ["developers", "config", "services"] },
    { key: "account", captionKey: "nav.group.account", captionFallback: "账户与设置", itemKeys: ["manual", "settings", "demoInbox"] },
  ];

  const roleOrder = ROLE_GROUP_ORDER[me.role] || DEFAULT_GROUP_ORDER;
  const rank = (key: string) => {
    const index = roleOrder.indexOf(key);
    if (index !== -1) return index;
    return roleOrder.length + Math.max(0, DEFAULT_GROUP_ORDER.indexOf(key));
  };
  const groups = groupDefs
    .map((group) => ({
      key: group.key,
      caption: t(group.captionKey, {}, group.captionFallback),
      items: group.itemKeys.map((key) => navItems[key]).filter((item) => item.show),
    }))
    .filter((group) => group.items.length > 0)
    .sort((a, b) => rank(a.key) - rank(b.key));
  const verifyLink = feature("evidenceVerify") && !hiddenNav.includes("verify");

  const isItemActive = (to: string, end?: boolean) => {
    const [path, query = ""] = to.split("?");
    if (path !== location.pathname) {
      if (end || path === "/app") return false;
      return location.pathname.startsWith(`${path}/`);
    }
    const currentTab = new URLSearchParams(location.search).get("tab");
    if (query) {
      return new URLSearchParams(query).get("tab") === currentTab;
    }
    if (path === "/app/config" && (currentTab === "permissions" || currentTab === "services")) return false;
    return true;
  };

  const navContent = (
    <>
      <div className="sidebar-brand">
        <SealLogo size={38} light />
        <div>
          <div className="sidebar-brand-name">{config.params.brandWordmark || config.params.brandName}</div>
          <div className="sidebar-brand-latin">{config.params.brandLatin}</div>
        </div>
      </div>
      <div className="sidebar-workspace">
        <span className="sidebar-ws-icon" aria-hidden="true"><Building2 size={15} /></span>
        <div className="sidebar-ws-body">
          <span className="sidebar-caption">{t("nav.workspace", {}, "当前工作区")}</span>
          {workspaces.length > 1 ? (
            <select
              className="workspace-switch"
              value={me.workspace.id}
              disabled={switching}
              onChange={(e) => void switchWorkspace(e.target.value)}
              aria-label="切换工作区"
            >
              {workspaces.map((ws) => (
                <option key={ws.id} value={ws.id}>{ws.name}</option>
              ))}
            </select>
          ) : (
            <strong>{me.workspace.name}</strong>
          )}
        </div>
      </div>
      {canCreate ? (
        <NavLink to="/app/envelopes/new" className="sidebar-cta">
          <span className="sidebar-cta-icon"><Plus size={15} /></span>
          <span>{t("nav.newEnvelope", {}, "新建信封")}</span>
          <ArrowUpRight size={14} />
        </NavLink>
      ) : null}
      <nav className="sidebar-nav" aria-label="主导航">
        {groups.map((group) => {
          const isCollapsed = collapsedGroups.includes(group.key);
          return (
            <div key={group.key} className={cx("sidebar-group", isCollapsed && "is-collapsed")} data-nav-group={group.key}>
              <button
                type="button"
                className="sidebar-group-head"
                aria-expanded={!isCollapsed}
                title={isCollapsed ? "展开分组" : "收起分组"}
                onClick={() => toggleGroup(group.key)}
              >
                <span className="sidebar-caption">{group.caption}</span>
                <ChevronDown size={13} className="sidebar-group-chevron" aria-hidden="true" />
              </button>
              {!isCollapsed ? (
                <div className="sidebar-group-items">
                  {group.items.map((item) => {
                    const active = isItemActive(item.to, item.end);
                    return (
                      <NavLink key={item.to} to={item.to} end={item.end} className={cx("nav-item", active && "is-active")} aria-current={active ? "page" : undefined}>
                        {item.icon}
                        <span>{item.label}</span>
                      </NavLink>
                    );
                  })}
                </div>
              ) : null}
            </div>
          );
        })}
      </nav>
      <div className="sidebar-foot">
        {verifyLink ? (
          <NavLink to="/verify" className="sidebar-verify">
            <BadgeCheck size={16} />
            <span>{t("nav.verify", {}, "证据校验")}</span>
            <ChevronRight size={14} />
          </NavLink>
        ) : null}
        <div className="sidebar-user">
          <div className="avatar">{me.user.name.slice(0, 1)}</div>
          <div className="sidebar-user-text">
            <strong>{me.user.name}</strong>
            <span>{t(`members.role.${me.role}`, {}, me.role)}</span>
          </div>
          <button
            type="button"
            className="icon-btn sidebar-logout"
            title={t("nav.signOut", {}, "退出登录")}
            aria-label={t("nav.signOut", {}, "退出登录")}
            onClick={async () => {
              await logout();
              navigate("/login", { replace: true });
            }}
          >
            <LogOut size={17} />
          </button>
        </div>
        <div className="sidebar-footnote">
          <ShieldCheck size={13} /> {config.params.footerNote}
        </div>
      </div>
    </>
  );

  return (
    <div className="app-shell">
      <aside className="sidebar">{navContent}</aside>
      {open ? (
        <div className="mobile-nav-layer">
          <div className="mobile-nav-backdrop" onClick={() => setOpen(false)} />
          <aside className="sidebar mobile-sidebar">
            <button type="button" className="icon-btn mobile-nav-close" onClick={() => setOpen(false)} aria-label="关闭导航">
              <X size={20} />
            </button>
            {navContent}
          </aside>
        </div>
      ) : null}
      <div className="app-main">
        <header className="mobile-topbar">
          <button type="button" className="icon-btn" onClick={() => setOpen(true)} aria-label="打开导航">
            <Menu size={22} />
          </button>
          <div className="mobile-brand">
            <SealLogo size={28} />
            <span>{config.params.brandWordmark || config.params.brandName}</span>
          </div>
          <span className="mobile-workspace">{me.workspace.name.slice(0, 6)}</span>
        </header>
        {degraded ? <div className="global-banner">{t("common.degraded", {}, "配置服务暂时不可用，已使用内置默认配置。")}</div> : null}
        {demoAvailable ? <div className="demo-strip">{t("common.demoBanner", {}, "演示模式：邮件被本地捕获，可在演示收件箱查看。")}</div> : null}
        <main className="main-content">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
