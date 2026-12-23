import type { DockyardMode, WorkflowMode } from "@dockyard/core";
import { useCallback, useEffect, useState } from "react";
import { Layout } from "./components/Layout.tsx";
import { api, captureSetupTokenFromUrl, type SetupStatusResponse } from "./lib/api.ts";
import { RouterProvider, useRouter } from "./lib/router.tsx";
import { AppDetailPage } from "./pages/AppDetailPage.tsx";
import { CliAuthPage } from "./pages/CliAuthPage.tsx";
import { DashboardPage } from "./pages/DashboardPage.tsx";
import { DoctorPage } from "./pages/DoctorPage.tsx";
import { FeedbackPage } from "./pages/FeedbackPage.tsx";
import { GroupsPage } from "./pages/GroupsPage.tsx";
import { SettingsPage } from "./pages/SettingsPage.tsx";
import { SetupWizardPage } from "./pages/SetupWizardPage.tsx";

function AppShell() {
  const { pathname, navigate } = useRouter();
  const [setupStatus, setSetupStatus] = useState<SetupStatusResponse | null>(null);
  const [defaultWorkflowMode, setDefaultWorkflowMode] = useState<WorkflowMode>("maker");
  const [doctorHealthy, setDoctorHealthy] = useState<boolean | null>(null);
  const [booting, setBooting] = useState(true);

  const refreshStatus = useCallback(async () => {
    captureSetupTokenFromUrl();
    try {
      const status = await api.getSetupStatus();
      setSetupStatus(status);
      if (status.setupComplete) {
        const [settingsRes, doctorRes] = await Promise.all([
          api.getSettings().catch(() => null),
          api.getDoctor().catch(() => null),
        ]);
        if (settingsRes) {
          setDefaultWorkflowMode(settingsRes.config.defaultWorkflowMode);
        }
        if (doctorRes) {
          setDoctorHealthy(doctorRes.ok);
        }
      }
    } finally {
      setBooting(false);
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  // Auto-redirect to /setup whenever !setupComplete
  useEffect(() => {
    if (!booting && setupStatus && !setupStatus.setupComplete && pathname !== "/setup") {
      const qs = window.location.search;
      navigate(`/setup${qs}`, { replace: true });
    }
  }, [booting, setupStatus, pathname, navigate]);

  if (booting) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#090d16] text-xs font-mono text-slate-400">
        Loading Dockyard HQ...
      </div>
    );
  }

  // Setup Wizard view
  if ((setupStatus && !setupStatus.setupComplete) || pathname === "/setup") {
    return <SetupWizardPage setupStatus={setupStatus} onSetupCompleted={refreshStatus} />;
  }

  const mode: DockyardMode = setupStatus?.mode ?? "local";
  const domain = setupStatus?.domain ?? "localhost";

  // Route matching
  const appMatch = /^\/apps\/([^/]+)\/?$/.exec(pathname);
  let content = <DashboardPage defaultWorkflowMode={defaultWorkflowMode} />;

  if (appMatch?.[1]) {
    content = <AppDetailPage slug={decodeURIComponent(appMatch[1])} />;
  } else if (pathname === "/groups") {
    content = <GroupsPage />;
  } else if (pathname === "/feedback") {
    content = <FeedbackPage />;
  } else if (pathname === "/doctor") {
    content = <DoctorPage />;
  } else if (pathname === "/settings") {
    content = <SettingsPage onConfigUpdated={refreshStatus} />;
  } else if (pathname === "/cli-auth" || pathname === "/cli/auth") {
    content = <CliAuthPage />;
  }

  return (
    <Layout mode={mode} domain={domain} doctorHealthy={doctorHealthy}>
      {content}
    </Layout>
  );
}

export function App() {
  return (
    <RouterProvider>
      <AppShell />
    </RouterProvider>
  );
}
