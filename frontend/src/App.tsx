import React from "react";
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ConfigProvider, useConfig } from "./config/ConfigProvider";
import { AuthProvider, useAuth } from "./auth/AuthProvider";
import { ToastProvider, Spinner } from "./components/ui";
import { AppShell } from "./components/AppShell";
import { AuthPage } from "./pages/AuthPage";
import { DashboardPage } from "./pages/DashboardPage";
import { EnvelopesPage } from "./pages/EnvelopesPage";
import { BuilderPage } from "./pages/BuilderPage";
import { EnvelopeDetailPage } from "./pages/EnvelopeDetailPage";
import { CorrectPage } from "./pages/CorrectPage";
import { SigningPage } from "./pages/SigningPage";
import { VerifyPage } from "./pages/VerifyPage";
import { AuditPage } from "./pages/AuditPage";
import { StoragePage } from "./pages/StoragePage";
import { MembersPage } from "./pages/MembersPage";
import { ConfigPage } from "./pages/ConfigPage";
import { SettingsPage } from "./pages/SettingsPage";
import { DemoInboxPage } from "./pages/DemoInboxPage";
import { InviteAcceptPage } from "./pages/InviteAcceptPage";
import { ForgotPasswordPage } from "./pages/ForgotPasswordPage";
import { ResetPasswordPage } from "./pages/ResetPasswordPage";
import { TemplatesPage } from "./pages/TemplatesPage";
import { DeveloperPage } from "./pages/DeveloperPage";
import { AccessRequestsPage } from "./pages/AccessRequestsPage";
import { AccessReviewPage } from "./pages/AccessReviewPage";
import { ReportsPage } from "./pages/ReportsPage";
import { ManualPage } from "./pages/ManualPage";
import { StepUpProvider } from "./components/StepUp";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
      staleTime: 5000,
    },
  },
});

function ProtectedRoute() {
  const { me, loading } = useAuth();
  const location = useLocation();
  if (loading) {
    return (
      <div className="boot-screen">
        <Spinner label="正在准备你的工作台…" />
      </div>
    );
  }
  if (!me) {
    const next = `${location.pathname}${location.search}`;
    const target = next && next !== "/" ? `/login?next=${encodeURIComponent(next)}` : "/login";
    return <Navigate to={target} replace state={{ from: location.pathname }} />;
  }
  return <Outlet />;
}

function HomeRedirect() {
  const { me, loading } = useAuth();
  if (loading) return <div className="boot-screen"><Spinner label="正在加载…" /></div>;
  return <Navigate to={me ? "/app" : "/login"} replace />;
}

function ConfigLoadingGate({ children }: { children: React.ReactNode }) {
  const { loading } = useConfig();
  if (loading) {
    return (
      <div className="boot-screen">
        <Spinner label="正在加载配置…" />
      </div>
    );
  }
  return <>{children}</>;
}

export function App() {
  return (
    <ConfigProvider>
      <ToastProvider>
        <QueryClientProvider client={queryClient}>
          <AuthProvider>
            <StepUpProvider>
            <BrowserRouter>
              <ConfigLoadingGate>
                <Routes>
                  <Route path="/" element={<HomeRedirect />} />
                  <Route path="/login" element={<AuthPage mode="login" />} />
                  <Route path="/register" element={<AuthPage mode="register" />} />
                  <Route path="/forgot-password" element={<ForgotPasswordPage />} />
                  <Route path="/reset-password" element={<ResetPasswordPage />} />
                  <Route path="/verify" element={<VerifyPage />} />
                  <Route path="/accept-invite" element={<InviteAcceptPage />} />
                  <Route path="/sign" element={<SigningPage />} />
                  <Route element={<ProtectedRoute />}>
                    <Route path="/access-review" element={<AccessReviewPage />} />
                    <Route path="/app" element={<AppShell />}>
                      <Route index element={<DashboardPage />} />
                      <Route path="envelopes" element={<EnvelopesPage />} />
                      <Route path="templates" element={<TemplatesPage />} />
                      <Route path="developers" element={<DeveloperPage />} />
                      <Route path="envelopes/new" element={<BuilderPage />} />
                      <Route path="envelopes/:id" element={<EnvelopeDetailPage />} />
                      <Route path="envelopes/:id/build" element={<BuilderPage />} />
                      <Route path="envelopes/:id/correct" element={<CorrectPage />} />
                      <Route path="access-requests" element={<AccessRequestsPage />} />
                      <Route path="audit" element={<AuditPage />} />
                      <Route path="reports" element={<ReportsPage />} />
                      <Route path="manual" element={<ManualPage />} />
                      <Route path="storage" element={<StoragePage />} />
                      <Route path="members" element={<MembersPage />} />
                      <Route path="config" element={<ConfigPage />} />
                      <Route path="settings" element={<SettingsPage />} />
                      <Route path="demo-inbox" element={<DemoInboxPage />} />
                    </Route>
                  </Route>
                  <Route path="*" element={<Navigate to="/" replace />} />
                </Routes>
              </ConfigLoadingGate>
            </BrowserRouter>
            </StepUpProvider>
          </AuthProvider>
        </QueryClientProvider>
      </ToastProvider>
    </ConfigProvider>
  );
}
