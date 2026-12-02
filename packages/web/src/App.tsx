import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  FileDiff,
  FolderGit2,
  Languages,
  Laptop,
  LayoutDashboard,
  LogOut,
  Moon,
  Settings,
  Sun,
  Terminal,
  Trash2
} from "lucide-react";
import type {
  ActivityRecord,
  CommandRecord,
  DeviceSummary,
  DiffRecord,
  ExecutionMode,
  GlobalSettings,
  PublicSettings,
  SystemStatus,
  UiEvent,
  Workspace
} from "@gemini-mcp/shared";
import { api } from "./api.js";
import { BrandLogo } from "./components/BrandLogo.js";
import { CommandsTab } from "./components/CommandsTab.js";
import { DiffsTab } from "./components/DiffsTab.js";
import { LoginScreen } from "./components/LoginScreen.js";
import { OverviewTab } from "./components/OverviewTab.js";
import { SettingsTab } from "./components/SettingsTab.js";
import { WorkspacesTab } from "./components/WorkspacesTab.js";
import { useI18n } from "./i18n.js";
import { useTheme } from "./theme.js";

type TabId = "overview" | "diffs" | "commands" | "workspaces" | "settings";

function emptyStatus(deviceId: string): SystemStatus {
  return {
    deviceId,
    mcpPath: `/mcp/${deviceId}`,
    online: false,
    client: null,
    executionMode: "auto",
    workspaceCount: 0,
    enabledWorkspaceCount: 0,
    pendingApprovalCount: 0,
    diffCount: 0,
    commandCount: 0
  };
}

export default function App() {
  const { lang, toggleLang, t } = useI18n();
  const { theme, toggleTheme } = useTheme();

  const [authChecked, setAuthChecked] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [passwordConfigured, setPasswordConfigured] = useState(true);
  const [tab, setTab] = useState<TabId>("overview");

  const [devices, setDevices] = useState<DeviceSummary[]>([]);
  const [activeDeviceId, setActiveDeviceId] = useState<string>(
    () => localStorage.getItem("gmcp_active_device") || ""
  );
  const [deviceMenuOpen, setDeviceMenuOpen] = useState(false);

  const [globalSettings, setGlobalSettings] = useState<GlobalSettings | null>(null);
  const [status, setStatus] = useState<SystemStatus>(emptyStatus("primary"));
  const [settings, setSettings] = useState<PublicSettings | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [diffs, setDiffs] = useState<DiffRecord[]>([]);
  const [commands, setCommands] = useState<CommandRecord[]>([]);
  const [activities, setActivities] = useState<ActivityRecord[]>([]);

  const wsRef = useRef<WebSocket | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const activeDevice = devices.find((d) => d.deviceId === activeDeviceId) ?? devices[0] ?? null;
  const effectiveDeviceId = activeDevice?.deviceId ?? "";

  const loadGlobal = useCallback(async () => {
    const [devRes, gCfg] = await Promise.all([
      api.listDevices(),
      api.getGlobalSettings(false)
    ]);
    setDevices(devRes.devices);
    setGlobalSettings((prev) =>
      prev?.clientTokenFull ? { ...gCfg, clientTokenFull: prev.clientTokenFull } : gCfg
    );
    if (devRes.devices.length > 0) {
      setActiveDeviceId((current) => {
        if (current && devRes.devices.some((d) => d.deviceId === current)) {
          return current;
        }
        const preferred = devRes.devices.find((d) => d.online)?.deviceId ?? devRes.devices[0]!.deviceId;
        localStorage.setItem("gmcp_active_device", preferred);
        return preferred;
      });
    } else {
      setActiveDeviceId("");
    }
  }, []);

  const loadDeviceData = useCallback(async (devId: string) => {
    if (!devId) {
      setStatus(emptyStatus("primary"));
      setSettings(null);
      setWorkspaces([]);
      setDiffs([]);
      setCommands([]);
      setActivities([]);
      return;
    }
    const [st, cfg, ws, df, cmd, act] = await Promise.all([
      api.getStatus(devId),
      api.getSettings(devId, false),
      api.listWorkspaces(devId),
      api.listDiffs(devId, 100),
      api.listCommands(devId, 100),
      api.listActivities(devId, 100)
    ]);
    setStatus(st);
    setSettings((prev) =>
      prev && prev.deviceId === cfg.deviceId && prev.gatewayTokenFull
        ? { ...cfg, gatewayTokenFull: prev.gatewayTokenFull }
        : cfg
    );
    setWorkspaces(ws.workspaces);
    setDiffs(df.diffs);
    setCommands(cmd.commands);
    setActivities(act.activities);
  }, []);

  useEffect(() => {
    api
      .getSession()
      .then((res) => {
        setAuthenticated(res.authenticated);
        setPasswordConfigured(res.passwordConfigured);
      })
      .finally(() => setAuthChecked(true));
  }, []);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setDeviceMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, []);

  useEffect(() => {
    if (!authenticated) return;
    loadGlobal().catch(() => {});
    const timer = setInterval(() => {
      loadGlobal().catch(() => {});
    }, 10_000);
    return () => clearInterval(timer);
  }, [authenticated, loadGlobal]);

  useEffect(() => {
    if (!authenticated || !effectiveDeviceId) {
      return;
    }

    loadDeviceData(effectiveDeviceId).catch(() => {});

    let closed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connectUiWs = () => {
      if (closed) return;
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(
        `${proto}//${window.location.host}/ws/ui?deviceId=${encodeURIComponent(effectiveDeviceId)}`
      );
      wsRef.current = ws;

      ws.onmessage = (event) => {
        let parsed: UiEvent;
        try {
          parsed = JSON.parse(String(event.data)) as UiEvent;
        } catch {
          return;
        }

        if (parsed.type === "snapshot") {
          const snap = parsed.payload as {
            status: SystemStatus;
            workspaces: Workspace[];
            diffs: DiffRecord[];
            commands: CommandRecord[];
            activities: ActivityRecord[];
          };
          setStatus(snap.status);
          setWorkspaces(snap.workspaces);
          setDiffs(snap.diffs);
          setCommands(snap.commands);
          setActivities(snap.activities);
        } else if (parsed.type === "status_changed") {
          setStatus(parsed.payload as SystemStatus);
          loadGlobal().catch(() => {});
        } else if (parsed.type === "workspace_updated") {
          setWorkspaces(parsed.payload as Workspace[]);
        } else if (parsed.type === "diff_created") {
          const item = parsed.payload as DiffRecord;
          setDiffs((prev) => [item, ...prev.filter((d) => d.id !== item.id)].slice(0, 100));
        } else if (parsed.type === "command_updated") {
          const item = parsed.payload as CommandRecord;
          setCommands((prev) => {
            const exists = prev.some((c) => c.id === item.id);
            if (!exists) return [item, ...prev].slice(0, 100);
            return prev.map((c) => (c.id === item.id ? item : c));
          });
        } else if (parsed.type === "activity_created") {
          const item = parsed.payload as ActivityRecord;
          setActivities((prev) => [item, ...prev].slice(0, 100));
        } else if (parsed.type === "settings_updated") {
          const incoming = parsed.payload as PublicSettings;
          setSettings((prev) =>
            prev && prev.deviceId === incoming.deviceId && prev.gatewayTokenFull
              ? { ...incoming, gatewayTokenFull: prev.gatewayTokenFull }
              : incoming
          );
        }
      };

      ws.onclose = () => {
        if (!closed) {
          reconnectTimer = setTimeout(connectUiWs, 3000);
        }
      };
    };

    connectUiWs();

    return () => {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      wsRef.current?.close();
    };
  }, [authenticated, effectiveDeviceId, loadDeviceData, loadGlobal]);

  function selectDevice(deviceId: string) {
    setActiveDeviceId(deviceId);
    localStorage.setItem("gmcp_active_device", deviceId);
    setDeviceMenuOpen(false);
  }

  async function handleDeleteDevice(deviceId: string) {
    await api.deleteDevice(deviceId);
    setDeviceMenuOpen(false);
    await loadGlobal();
  }

  async function handleLogout() {
    await api.logout();
    setAuthenticated(false);
    wsRef.current?.close();
  }

  async function handleSwitchMode(mode: ExecutionMode) {
    if (!effectiveDeviceId) return;
    const updated = await api.updateSettings(effectiveDeviceId, { executionMode: mode });
    setSettings((prev) =>
      prev
        ? {
            ...updated,
            gatewayTokenFull: prev.gatewayTokenFull ?? updated.gatewayTokenFull
          }
        : updated
    );
    setStatus(await api.getStatus(effectiveDeviceId));
  }

  async function handleResolveCommand(id: string, decision: "allow" | "reject") {
    if (!effectiveDeviceId) return;
    await api.resolveCommand(effectiveDeviceId, id, decision);
    const [cmds, st] = await Promise.all([
      api.listCommands(effectiveDeviceId, 100),
      api.getStatus(effectiveDeviceId)
    ]);
    setCommands(cmds.commands);
    setStatus(st);
  }

  async function handleRevealDeviceToken() {
    if (!effectiveDeviceId) return;
    const nextReveal = !settings?.gatewayTokenFull;
    setSettings(await api.getSettings(effectiveDeviceId, nextReveal));
  }

  async function handleRevealClientToken() {
    const nextReveal = !globalSettings?.clientTokenFull;
    setGlobalSettings(await api.getGlobalSettings(nextReveal));
  }

  if (!authChecked) {
    return (
      <div className="min-h-screen bg-[var(--bg-canvas)] flex items-center justify-center text-[13px] text-[var(--text-muted)]">
        {t.loadingGateway}
      </div>
    );
  }

  if (!authenticated) {
    return (
      <LoginScreen
        passwordConfigured={passwordConfigured}
        onAuthenticated={() => setAuthenticated(true)}
      />
    );
  }

  const tabs: Array<{ id: TabId; label: string; icon: typeof LayoutDashboard; badge?: number }> = [
    { id: "overview", label: t.tabOverview, icon: LayoutDashboard },
    { id: "diffs", label: t.tabDiffs, icon: FileDiff, badge: diffs.length || undefined },
    {
      id: "commands",
      label: t.tabCommands,
      icon: Terminal,
      badge: status.pendingApprovalCount || undefined
    },
    { id: "workspaces", label: t.tabWorkspaces, icon: FolderGit2 },
    { id: "settings", label: t.tabSettings, icon: Settings }
  ];

  return (
    <div className="min-h-screen bg-[var(--bg-canvas)] text-[var(--text-primary)] flex flex-col">
      {/* Top Header with Device Switcher, Lang & Theme Toggles */}
      <header className="border-b border-[var(--border-default)] bg-[var(--bg-header)] backdrop-blur sticky top-0 z-20">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 h-14 flex items-center justify-between gap-2 sm:gap-4">
          <div className="flex items-center gap-2 sm:gap-3 min-w-0">
            <BrandLogo className="w-5 h-5 text-[var(--text-heading)] shrink-0" />
            <span className="text-[14px] font-semibold tracking-tight text-[var(--text-heading)] hidden md:inline">
              gemini-agent-mcp
            </span>
            <span className="text-[var(--border-default)] hidden md:inline">/</span>

            {/* Device Switcher Dropdown */}
            <div className="relative min-w-0" ref={menuRef}>
              <button
                type="button"
                onClick={() => setDeviceMenuOpen((v) => !v)}
                className="h-8 px-2.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] hover:border-[var(--border-hover)] inline-flex items-center gap-2 text-[12px] text-[var(--text-heading)] max-w-[180px] sm:max-w-[260px] cursor-pointer"
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                    activeDevice ? (status.online ? "bg-emerald-500" : "bg-red-500") : "bg-[var(--text-faint)]"
                  }`}
                />
                <span className="truncate font-medium">
                  {activeDevice ? activeDevice.name : t.noDevices}
                </span>
                <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
              </button>

              {deviceMenuOpen && (
                <div className="absolute left-0 mt-1.5 w-72 rounded-lg border border-[var(--border-default)] bg-[var(--bg-elevated)] shadow-xl dark:shadow-2xl py-1.5 z-40">
                  <div className="px-3 py-1.5 text-[11px] font-medium text-[var(--text-muted)] uppercase tracking-wider">
                    {t.registeredDevices} ({devices.length})
                  </div>
                  {devices.length === 0 ? (
                    <div className="px-3 py-3 text-[12px] text-[var(--text-faint)]">
                      {t.noDevicesConnectedYet}
                    </div>
                  ) : (
                    <div className="max-h-72 overflow-y-auto divide-y divide-[var(--border-subtle)]">
                      {devices.map((dev) => {
                        const selected = dev.deviceId === effectiveDeviceId;
                        return (
                          <div
                            key={dev.deviceId}
                            className={`px-3 py-2 flex items-center justify-between gap-2 ${
                              selected ? "bg-[var(--bg-hover)]" : "hover:bg-[var(--bg-subtle-hover)]"
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() => selectDevice(dev.deviceId)}
                              className="flex-1 min-w-0 text-left flex items-center gap-2 cursor-pointer"
                            >
                              <span
                                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                                  dev.online ? "bg-emerald-500" : "bg-red-500"
                                }`}
                              />
                              <div className="min-w-0">
                                <div className="text-[12px] font-medium text-[var(--text-heading)] truncate flex items-center gap-1.5">
                                  <Laptop className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
                                  <span className="truncate">{dev.name}</span>
                                </div>
                                <div className="text-[10px] font-mono text-[var(--text-muted)] truncate">
                                  {dev.deviceId} · {dev.platform}
                                </div>
                              </div>
                            </button>
                            {!dev.online && (
                              <button
                                type="button"
                                onClick={() => handleDeleteDevice(dev.deviceId)}
                                className="p-1 text-[var(--text-faint)] hover:text-red-500 cursor-pointer"
                                title={t.removeOfflineDevice}
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0">
            {activeDevice && (
              <span
                className={`hidden xs:inline-flex px-2 sm:px-2.5 py-0.5 rounded-full text-[11px] font-mono border ${
                  status.executionMode === "auto"
                    ? "border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-secondary)]"
                    : "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                }`}
              >
                <span className="hidden sm:inline">{t.modePrefix}</span>
                {status.executionMode}
              </span>
            )}

            <button
              type="button"
              onClick={toggleLang}
              title={t.switchLang}
              className="h-8 px-2 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:border-[var(--border-hover)] inline-flex items-center gap-1 cursor-pointer"
            >
              <Languages className="w-3.5 h-3.5" />
              <span>{lang === "zh" ? "EN" : "中"}</span>
            </button>

            <button
              type="button"
              onClick={toggleTheme}
              title={theme === "dark" ? t.switchThemeLight : t.switchThemeDark}
              className="h-8 w-8 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:border-[var(--border-hover)] inline-flex items-center justify-center cursor-pointer"
            >
              {theme === "dark" ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
            </button>

            <button
              onClick={handleLogout}
              className="h-8 px-2 sm:px-2.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] text-[12px] text-[var(--text-muted)] hover:text-[var(--text-heading)] hover:border-[var(--border-hover)] inline-flex items-center gap-1.5 cursor-pointer"
              title={t.signOut}
            >
              <LogOut className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">{t.signOut}</span>
            </button>
          </div>
        </div>

        {/* Desktop Sub-navigation Tabs */}
        <div className="hidden sm:flex max-w-7xl mx-auto px-6 items-center gap-6 overflow-x-auto">
          {tabs.map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                onClick={() => setTab(item.id)}
                className={`relative py-3 text-[13px] font-medium inline-flex items-center gap-2 whitespace-nowrap transition-colors cursor-pointer ${
                  active
                    ? "text-[var(--text-heading)]"
                    : "text-[var(--text-muted)] hover:text-[var(--text-heading)]"
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                {item.label}
                {item.badge !== undefined && (
                  <span
                    className={`px-1.5 py-0.2 rounded-full text-[10px] font-mono ${
                      item.id === "commands" && status.pendingApprovalCount > 0
                        ? "bg-amber-400 text-black font-semibold"
                        : "bg-[var(--bg-pill)] text-[var(--text-secondary)]"
                    }`}
                  >
                    {item.badge}
                  </span>
                )}
                {active && (
                  <span className="absolute bottom-0 left-0 right-0 h-[2px] bg-[var(--text-heading)] rounded-full" />
                )}
              </button>
            );
          })}
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 pt-5 pb-24 sm:py-6">
        {tab === "overview" && (
          <OverviewTab
            activeDevice={activeDevice}
            status={status}
            settings={settings}
            globalSettings={globalSettings}
            activities={activities}
            onRevealDeviceToken={handleRevealDeviceToken}
            onRevealClientToken={handleRevealClientToken}
            onSwitchMode={handleSwitchMode}
            onNavigate={setTab}
          />
        )}
        {tab === "diffs" && <DiffsTab diffs={diffs} />}
        {tab === "commands" && (
          <CommandsTab commands={commands} onResolveCommand={handleResolveCommand} />
        )}
        {tab === "workspaces" &&
          (effectiveDeviceId ? (
            <WorkspacesTab
              deviceId={effectiveDeviceId}
              workspaces={workspaces}
              clientOnline={status.online}
              onRefresh={() => loadDeviceData(effectiveDeviceId)}
            />
          ) : (
            <div className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] py-16 text-center text-[13px] text-[var(--text-muted)]">
              {t.connectDeviceFirstWs}
            </div>
          ))}
        {tab === "settings" && (
          <SettingsTab
            activeDevice={activeDevice}
            settings={settings}
            globalSettings={globalSettings}
            onSettingsUpdated={setSettings}
            onGlobalSettingsUpdated={setGlobalSettings}
          />
        )}
      </main>

      {/* Mobile Bottom Tab Bar */}
      <nav
        aria-label="Mobile navigation"
        className="sm:hidden fixed bottom-0 inset-x-0 z-30 border-t border-[var(--border-default)] bg-[var(--bg-header)] backdrop-blur pb-[env(safe-area-inset-bottom)]"
      >
        <div className="grid grid-cols-5 h-14">
          {tabs.map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                onClick={() => setTab(item.id)}
                className={`relative flex flex-col items-center justify-center gap-1 text-[10px] font-medium transition-colors cursor-pointer ${
                  active ? "text-[var(--text-heading)]" : "text-[var(--text-muted)]"
                }`}
              >
                <div className="relative">
                  <Icon className="w-4 h-4" />
                  {item.badge !== undefined && (
                    <span
                      className={`absolute -top-1.5 -right-2.5 min-w-[14px] h-[14px] px-1 rounded-full text-[9px] font-mono flex items-center justify-center ${
                        item.id === "commands" && status.pendingApprovalCount > 0
                          ? "bg-amber-400 text-black font-semibold"
                          : "bg-[var(--bg-pill)] text-[var(--text-secondary)]"
                      }`}
                    >
                      {item.badge > 99 ? "99+" : item.badge}
                    </span>
                  )}
                </div>
                <span className="truncate max-w-full px-1">{item.label}</span>
                {active && (
                  <span className="absolute top-0 inset-x-3 h-[2px] bg-[var(--text-heading)] rounded-full" />
                )}
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
}
