import { useState } from "react";
import {
  Activity,
  Check,
  Copy,
  Eye,
  EyeOff,
  FileDiff,
  FolderGit2,
  Laptop,
  Shield,
  Terminal,
  Zap
} from "lucide-react";
import type {
  ActivityRecord,
  DeviceSummary,
  ExecutionMode,
  GlobalSettings,
  PublicSettings,
  SystemStatus
} from "@gemini-mcp/shared";
import { formatRelativeTime } from "../api.js";

interface OverviewTabProps {
  activeDevice: DeviceSummary | null;
  status: SystemStatus;
  settings: PublicSettings | null;
  globalSettings: GlobalSettings | null;
  activities: ActivityRecord[];
  onRevealDeviceToken: () => Promise<void>;
  onRevealClientToken: () => Promise<void>;
  onSwitchMode: (mode: ExecutionMode) => Promise<void>;
  onNavigate: (tab: "diffs" | "commands" | "workspaces" | "settings") => void;
}

export function OverviewTab({
  activeDevice,
  status,
  settings,
  globalSettings,
  activities,
  onRevealDeviceToken,
  onRevealClientToken,
  onSwitchMode,
  onNavigate
}: OverviewTabProps) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);

  const origin =
    typeof window !== "undefined" ? window.location.origin : "https://your-worker.workers.dev";
  const deviceId = activeDevice?.deviceId ?? status.deviceId;
  const mcpUrl = `${origin}/mcp/${deviceId}`;
  const gatewayHeader = settings?.gatewayHeaderName ?? "X-Gateway-Token";
  const gatewayToken =
    settings?.gatewayTokenFull ?? settings?.gatewayTokenPreview ?? "<DEVICE_PASSWORD>";
  const clientToken =
    globalSettings?.clientTokenFull ?? globalSettings?.clientTokenPreview ?? "<CLIENT_TOKEN>";

  const mcpSnippet = JSON.stringify(
    {
      mcpServers: {
        [activeDevice?.name || deviceId]: {
          httpUrl: mcpUrl,
          headers: {
            Authorization: `Bearer ${gatewayToken}`,
            [gatewayHeader]: gatewayToken
          }
        }
      }
    },
    null,
    2
  );

  const connectCmd = `gemini-mcp --url ${origin} --token ${clientToken}`;

  function copyText(key: string, value: string) {
    navigator.clipboard.writeText(value);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1800);
  }

  async function handleModeChange(mode: ExecutionMode) {
    if (status.executionMode === mode || switching) return;
    setSwitching(true);
    try {
      await onSwitchMode(mode);
    } finally {
      setSwitching(false);
    }
  }

  if (!activeDevice) {
    return (
      <div className="rounded-lg border border-[#262626] bg-[#0a0a0a] p-6 sm:p-8 max-w-2xl mx-auto space-y-4">
        <div className="flex items-center gap-2.5 text-white">
          <Laptop className="w-5 h-5" />
          <h2 className="text-[16px] font-semibold">No devices connected yet</h2>
        </div>
        <p className="text-[13px] text-[#888888] leading-relaxed">
          Start the local client daemon on any machine. It will automatically register a unique
          Device ID, receive an independent <code className="font-mono text-[#d4d4d8]">/mcp/&lt;deviceId&gt;</code>{" "}
          endpoint and server-issued password, and save them to{" "}
          <code className="font-mono text-[#d4d4d8]">~/.gemini-mcp/config.json</code>.
        </p>

        <div className="space-y-2">
          <div className="flex items-center justify-between text-[12px] text-[#a1a1aa]">
            <span>Run on your workstation:</span>
            <div className="flex items-center gap-3">
              {!globalSettings?.clientTokenFull && (
                <button
                  onClick={onRevealClientToken}
                  className="text-white hover:underline inline-flex items-center gap-1 cursor-pointer"
                >
                  <Eye className="w-3.5 h-3.5" />
                  Reveal Token
                </button>
              )}
              <button
                onClick={() => copyText("onboarding-cmd", connectCmd)}
                className="text-white hover:underline inline-flex items-center gap-1 cursor-pointer"
              >
                {copiedKey === "onboarding-cmd" ? (
                  <Check className="w-3.5 h-3.5 text-emerald-400" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
                Copy
              </button>
            </div>
          </div>
          <pre className="rounded-md border border-[#262626] bg-black p-3.5 text-[12px] font-mono text-[#ededed] overflow-x-auto">
            {connectCmd}
          </pre>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Top Hero Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {/* Local Client Status */}
        <div className="rounded-lg border border-[#262626] bg-[#0a0a0a] p-5 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between">
              <span className="text-[12px] font-medium text-[#888888] uppercase tracking-wider">
                Device Relay
              </span>
              <span
                className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium border ${
                  status.online
                    ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-400"
                    : "border-red-500/30 bg-red-500/10 text-red-400"
                }`}
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    status.online ? "bg-emerald-400 animate-pulse" : "bg-red-400"
                  }`}
                />
                {status.online ? "Connected" : "Offline"}
              </span>
            </div>

            <div className="mt-4 space-y-1.5">
              <div className="text-[18px] font-semibold text-white tracking-tight truncate">
                {activeDevice.name}
              </div>
              <div className="text-[12px] font-mono text-[#a1a1aa] truncate">
                ID: {deviceId}
              </div>
              <div className="text-[12px] font-mono text-[#737373] truncate">
                {activeDevice.hostname} · {activeDevice.platform}/{activeDevice.arch} ·{" "}
                {activeDevice.nodeVersion}
              </div>
            </div>
          </div>

          <div className="mt-5 pt-4 border-t border-[#1f1f1f] flex items-center justify-between text-[12px] text-[#737373]">
            <span>
              {status.online && status.client
                ? `Connected ${formatRelativeTime(status.client.connectedAt)}`
                : activeDevice.lastSeenAt
                  ? `Last seen ${formatRelativeTime(activeDevice.lastSeenAt)}`
                  : "WebSocket Hibernation Ready"}
            </span>
            <button
              onClick={() => onNavigate("settings")}
              className="text-white hover:underline cursor-pointer"
            >
              Device Settings →
            </button>
          </div>
        </div>

        {/* Execution Policy Card */}
        <div className="rounded-lg border border-[#262626] bg-[#0a0a0a] p-5 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between">
              <span className="text-[12px] font-medium text-[#888888] uppercase tracking-wider">
                Command Policy
              </span>
              {status.pendingApprovalCount > 0 && (
                <button
                  onClick={() => onNavigate("commands")}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium border border-amber-500/30 bg-amber-500/10 text-amber-300 cursor-pointer"
                >
                  {status.pendingApprovalCount} Pending
                </button>
              )}
            </div>

            <div className="mt-4 grid grid-cols-2 gap-1.5 sm:gap-2 p-1 rounded-lg bg-black border border-[#262626]">
              <button
                type="button"
                disabled={switching}
                onClick={() => handleModeChange("auto")}
                className={`h-10 sm:h-9 px-2 rounded-md text-[12px] font-medium flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                  status.executionMode === "auto"
                    ? "bg-white text-black"
                    : "text-[#888888] hover:text-white"
                }`}
              >
                <Shield className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">Auto</span>
              </button>
              <button
                type="button"
                disabled={switching}
                onClick={() => handleModeChange("bypass")}
                className={`h-10 sm:h-9 px-2 rounded-md text-[12px] font-medium flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                  status.executionMode === "bypass"
                    ? "bg-amber-400 text-black"
                    : "text-[#888888] hover:text-white"
                }`}
              >
                <Zap className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">Bypass</span>
              </button>
            </div>
          </div>

          <p className="mt-4 text-[12px] text-[#888888] leading-relaxed">
            {status.executionMode === "auto"
              ? "Safe commands run automatically. Moderate & high-risk commands pause and prompt you to reply “允许” or “拒绝” in Gemini."
              : "All commands execute immediately on this device without confirmation prompts."}
          </p>
        </div>

        {/* Metrics Summary */}
        <div className="rounded-lg border border-[#262626] bg-[#0a0a0a] p-5 flex flex-col justify-between">
          <span className="text-[12px] font-medium text-[#888888] uppercase tracking-wider">
            Device Telemetry
          </span>
          <div className="grid grid-cols-3 gap-2 sm:gap-3 my-4">
            <button
              onClick={() => onNavigate("workspaces")}
              className="text-left rounded-md border border-[#1f1f1f] bg-black p-2.5 sm:p-3 hover:border-[#404040] transition-colors cursor-pointer min-w-0"
            >
              <FolderGit2 className="w-4 h-4 text-[#888888] mb-1.5 sm:mb-2" />
              <div className="text-[17px] sm:text-[20px] font-semibold text-white truncate">
                {status.enabledWorkspaceCount}
                <span className="text-[11px] sm:text-[12px] text-[#666666] font-normal">
                  /{status.workspaceCount}
                </span>
              </div>
              <div className="text-[11px] text-[#737373] truncate">Workspaces</div>
            </button>

            <button
              onClick={() => onNavigate("diffs")}
              className="text-left rounded-md border border-[#1f1f1f] bg-black p-2.5 sm:p-3 hover:border-[#404040] transition-colors cursor-pointer min-w-0"
            >
              <FileDiff className="w-4 h-4 text-[#888888] mb-1.5 sm:mb-2" />
              <div className="text-[17px] sm:text-[20px] font-semibold text-white truncate">
                {status.diffCount}
              </div>
              <div className="text-[11px] text-[#737373] truncate">File Diffs</div>
            </button>

            <button
              onClick={() => onNavigate("commands")}
              className="text-left rounded-md border border-[#1f1f1f] bg-black p-2.5 sm:p-3 hover:border-[#404040] transition-colors cursor-pointer min-w-0"
            >
              <Terminal className="w-4 h-4 text-[#888888] mb-1.5 sm:mb-2" />
              <div className="text-[17px] sm:text-[20px] font-semibold text-white truncate">
                {status.commandCount}
              </div>
              <div className="text-[11px] text-[#737373] truncate">Commands</div>
            </button>
          </div>
          <div className="text-[12px] text-[#737373]">
            Isolated per-device Durable Object · Zero idle billing
          </div>
        </div>
      </div>

      {/* Dedicated Device MCP Endpoint + Live Activity Feed */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="rounded-lg border border-[#262626] bg-[#0a0a0a] p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-[14px] font-semibold text-white">
                Dedicated Device MCP Endpoint
              </h2>
              <p className="text-[12px] text-[#888888]">
                Unique MCP URL & server-issued password for <span className="text-white">{activeDevice.name}</span>.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={onRevealDeviceToken}
                className="h-8 px-2.5 rounded-md border border-[#262626] bg-black text-[12px] text-[#d4d4d8] hover:text-white inline-flex items-center gap-1.5 cursor-pointer"
                title={settings?.gatewayTokenFull ? "Hide password" : "Reveal password"}
              >
                {settings?.gatewayTokenFull ? (
                  <EyeOff className="w-3.5 h-3.5" />
                ) : (
                  <Eye className="w-3.5 h-3.5" />
                )}
                <span className="hidden sm:inline">
                  {settings?.gatewayTokenFull ? "Hide" : "Reveal"}
                </span>
              </button>
              <button
                onClick={() => copyText("snippet", mcpSnippet)}
                className="h-8 px-3 rounded-md border border-[#262626] bg-black text-[12px] text-[#d4d4d8] hover:text-white hover:border-[#404040] inline-flex items-center gap-1.5 cursor-pointer"
              >
                {copiedKey === "snippet" ? (
                  <Check className="w-3.5 h-3.5 text-emerald-400" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
                {copiedKey === "snippet" ? "Copied" : "Copy Config"}
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-2">
            <div className="flex items-center justify-between rounded-md border border-[#262626] bg-black px-3 py-2 min-w-0">
              <div className="min-w-0">
                <div className="text-[10px] uppercase tracking-wider text-[#666666]">
                  MCP Server URL (Gemini Web / CLI)
                </div>
                <code className="text-[12px] font-mono text-[#ededed] block truncate">{mcpUrl}</code>
              </div>
              <button
                onClick={() => copyText("url", mcpUrl)}
                className="ml-2 text-[#888888] hover:text-white cursor-pointer shrink-0"
                title="Copy MCP URL"
              >
                {copiedKey === "url" ? (
                  <Check className="w-3.5 h-3.5 text-emerald-400" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div className="flex items-center justify-between rounded-md border border-[#262626] bg-black px-3 py-2 min-w-0">
                <div className="min-w-0">
                  <div className="text-[10px] uppercase tracking-wider text-[#666666]">
                    OAuth Client ID
                  </div>
                  <code className="text-[12px] font-mono text-[#ededed] block truncate">
                    {deviceId}
                  </code>
                </div>
                <button
                  onClick={() => copyText("dev-id", deviceId)}
                  className="ml-2 text-[#888888] hover:text-white cursor-pointer shrink-0"
                  title="Copy OAuth Client ID"
                >
                  {copiedKey === "dev-id" ? (
                    <Check className="w-3.5 h-3.5 text-emerald-400" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                </button>
              </div>

              <div className="flex items-center justify-between rounded-md border border-[#262626] bg-black px-3 py-2 min-w-0">
                <div className="min-w-0">
                  <div className="text-[10px] uppercase tracking-wider text-[#666666]">
                    OAuth Client Secret / Token
                  </div>
                  <code className="text-[12px] font-mono text-[#ededed] block truncate">
                    {gatewayToken}
                  </code>
                </div>
                <button
                  disabled={!settings?.gatewayTokenFull}
                  onClick={() => copyText("dev-pass", gatewayToken)}
                  className="ml-2 text-[#888888] hover:text-white disabled:opacity-30 cursor-pointer shrink-0"
                  title={settings?.gatewayTokenFull ? "Copy OAuth Client Secret" : "Click Reveal first"}
                >
                  {copiedKey === "dev-pass" ? (
                    <Check className="w-3.5 h-3.5 text-emerald-400" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                </button>
              </div>
            </div>
          </div>

          <pre className="rounded-md border border-[#262626] bg-black p-3.5 text-[12px] font-mono text-[#a1a1aa] overflow-x-auto leading-relaxed">
            {mcpSnippet}
          </pre>
        </div>

        <div className="rounded-lg border border-[#262626] bg-[#0a0a0a] p-5 flex flex-col">
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <Activity className="w-4 h-4 text-[#888888]" />
              <h2 className="text-[14px] font-semibold text-white">Live Activity</h2>
            </div>
            <span className="text-[11px] font-mono text-[#666666]">Real-time WS</span>
          </div>

          {activities.length === 0 ? (
            <div className="flex-1 flex items-center justify-center py-10 text-[13px] text-[#666666]">
              No activity recorded yet for this device.
            </div>
          ) : (
            <div className="space-y-2 max-h-[260px] overflow-y-auto pr-1">
              {activities.slice(0, 20).map((item) => {
                const dotColor =
                  item.status === "success"
                    ? "bg-emerald-400"
                    : item.status === "warning"
                      ? "bg-amber-400"
                      : item.status === "error"
                        ? "bg-red-400"
                        : "bg-sky-400";
                return (
                  <div
                    key={item.id}
                    className="rounded-md border border-[#1f1f1f] bg-black px-3 py-2 flex items-start justify-between gap-3"
                  >
                    <div className="flex items-start gap-2.5 min-w-0">
                      <span className={`w-1.5 h-1.5 rounded-full mt-1.5 shrink-0 ${dotColor}`} />
                      <div className="min-w-0">
                        <div className="text-[12px] font-medium text-[#ededed] truncate">
                          {item.title}
                        </div>
                        <div className="text-[11px] font-mono text-[#737373] truncate">
                          {item.detail}
                        </div>
                      </div>
                    </div>
                    <span className="text-[11px] text-[#525252] shrink-0">
                      {formatRelativeTime(item.createdAt)}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
