import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  FileDiff,
  FolderGit2,
  Laptop,
  LayoutDashboard,
  LogOut,
  Settings,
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
      <div className="min-h-screen bg-black flex items-center justify-center text-[13px] text-[#737373]">
        Loading Gateway...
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
    { id: "overview", label: "Overview", icon: LayoutDashboard },
    { id: "diffs", label: "Diffs", icon: FileDiff, badge: diffs.length || undefined },
    {
      id: "commands",
      label: "Commands",
      icon: Terminal,
      badge: status.pendingApprovalCount || undefined
    },
    { id: "workspaces", label: "Workspaces", icon: FolderGit2 },
    { id: "settings", label: "Settings", icon: Settings }
  ];

  return (
    <div className="min-h-screen bg-black text-[#ededed] flex flex-col">
      {/* Vercel-style Top Header with Device Switcher */}
      <header className="border-b border-[#262626] bg-black/95 backdrop-blur sticky top-0 z-20">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 h-14 flex items-center justify-between gap-2 sm:gap-4">
          <div className="flex items-center gap-2 sm:gap-3 min-w-0">
            <BrandLogo className="w-5 h-5 text-white shrink-0" />
            <span className="text-[14px] font-semibold tracking-tight text-white hidden md:inline">
              gemini-mcp-gateway
            </span>
            <span className="text-[#333333] hidden md:inline">/</span>

            {/* Device Switcher Dropdown */}
            <div className="relative min-w-0" ref={menuRef}>
              <button
                type="button"
                onClick={() => setDeviceMenuOpen((v) => !v)}
                className="h-8 px-2.5 rounded-md border border-[#262626] bg-[#0a0a0a] hover:border-[#404040] inline-flex items-center gap-2 text-[12px] text-white max-w-[200px] sm:max-w-[260px] cursor-pointer"
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                    activeDevice ? (status.online ? "bg-emerald-400" : "bg-red-400") : "bg-[#525252]"
                  }`}
                />
                <span className="truncate font-medium">
                  {activeDevice ? activeDevice.name : "No Devices"}
                </span>
                <ChevronDown className="w-3.5 h-3.5 text-[#737373] shrink-0" />
              </button>

              {deviceMenuOpen && (
                <div className="absolute left-0 mt-1.5 w-72 rounded-lg border border-[#262626] bg-[#0a0a0a] shadow-2xl py-1.5 z-40">
                  <div className="px-3 py-1.5 text-[11px] font-medium text-[#737373] uppercase tracking-wider">
                    Registered Devices ({devices.length})
                  </div>
                  {devices.length === 0 ? (
                    <div className="px-3 py-3 text-[12px] text-[#666666]">
                      No devices connected yet.
                    </div>
                  ) : (
                    <div className="max-h-72 overflow-y-auto divide-y divide-[#171717]">
                      {devices.map((dev) => {
                        const selected = dev.deviceId === effectiveDeviceId;
                        return (
                          <div
                            key={dev.deviceId}
                            className={`px-3 py-2 flex items-center justify-between gap-2 ${
                              selected ? "bg-[#171717]" : "hover:bg-[#111111]"
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() => selectDevice(dev.deviceId)}
                              className="flex-1 min-w-0 text-left flex items-center gap-2 cursor-pointer"
                            >
                              <span
                                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                                  dev.online ? "bg-emerald-400" : "bg-red-400"
                                }`}
                              />
                              <div className="min-w-0">
                                <div className="text-[12px] font-medium text-white truncate flex items-center gap-1.5">
                                  <Laptop className="w-3 h-3 text-[#737373] shrink-0" />
                                  <span className="truncate">{dev.name}</span>
                                </div>
                                <div className="text-[10px] font-mono text-[#737373] truncate">
                                  {dev.deviceId} · {dev.platform}
                                </div>
                              </div>
                            </button>
                            {!dev.online && (
                              <button
                                type="button"
                                onClick={() => handleDeleteDevice(dev.deviceId)}
                                className="p-1 text-[#666666] hover:text-red-400 cursor-pointer"
                                title="Remove offline device"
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

          <div className="flex items-center gap-2 sm:gap-3 shrink-0">
            {activeDevice && (
              <span
                className={`px-2 sm:px-2.5 py-0.5 rounded-full text-[11px] font-mono border ${
                  status.executionMode === "auto"
                    ? "border-[#262626] bg-[#0a0a0a] text-[#d4d4d8]"
                    : "border-amber-500/40 bg-amber-500/10 text-amber-300"
                }`}
              >
                <span className="hidden sm:inline">mode: </span>
                {status.executionMode}
              </span>
            )}
            <button
              onClick={handleLogout}
              className="h-8 px-2.5 rounded-md border border-[#262626] bg-black text-[12px] text-[#888888] hover:text-white hover:border-[#404040] inline-flex items-center gap-1.5 cursor-pointer"
              title="Sign out"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Sign Out</span>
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
                  active ? "text-white" : "text-[#888888] hover:text-white"
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                {item.label}
                {item.badge !== undefined && (
                  <span
                    className={`px-1.5 py-0.2 rounded-full text-[10px] font-mono ${
                      item.id === "commands" && status.pendingApprovalCount > 0
                        ? "bg-amber-400 text-black font-semibold"
                        : "bg-[#1f1f1f] text-[#a1a1aa]"
                    }`}
                  >
                    {item.badge}
                  </span>
                )}
                {active && (
                  <span className="absolute bottom-0 left-0 right-0 h-[2px] bg-white rounded-full" />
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
            <div className="rounded-lg border border-[#262626] bg-[#0a0a0a] py-16 text-center text-[13px] text-[#737373]">
              Connect a device first to manage its local workspace directories.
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
        className="sm:hidden fixed bottom-0 inset-x-0 z-30 border-t border-[#262626] bg-black/95 backdrop-blur pb-[env(safe-area-inset-bottom)]"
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
                  active ? "text-white" : "text-[#737373]"
                }`}
              >
                <div className="relative">
                  <Icon className="w-4 h-4" />
                  {item.badge !== undefined && (
                    <span
                      className={`absolute -top-1.5 -right-2.5 min-w-[14px] h-[14px] px-1 rounded-full text-[9px] font-mono flex items-center justify-center ${
                        item.id === "commands" && status.pendingApprovalCount > 0
                          ? "bg-amber-400 text-black font-semibold"
                          : "bg-[#262626] text-[#d4d4d8]"
                      }`}
                    >
                      {item.badge > 99 ? "99+" : item.badge}
                    </span>
                  )}
                </div>
                <span className="truncate max-w-full px-1">{item.label}</span>
                {active && (
                  <span className="absolute top-0 inset-x-3 h-[2px] bg-white rounded-full" />
                )}
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
}
