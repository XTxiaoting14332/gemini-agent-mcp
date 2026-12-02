import { useEffect, useState, type FormEvent } from "react";
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  RefreshCw,
  Shield,
  Terminal,
  Zap
} from "lucide-react";
import type {
  DeviceSummary,
  ExecutionMode,
  GlobalSettings,
  PublicSettings
} from "@gemini-mcp/shared";
import { api } from "../api.js";

interface SettingsTabProps {
  activeDevice: DeviceSummary | null;
  settings: PublicSettings | null;
  globalSettings: GlobalSettings | null;
  onSettingsUpdated: (next: PublicSettings) => void;
  onGlobalSettingsUpdated: (next: GlobalSettings) => void;
}

export function SettingsTab({
  activeDevice,
  settings,
  globalSettings,
  onSettingsUpdated,
  onGlobalSettingsUpdated
}: SettingsTabProps) {
  const [revealDeviceSecret, setRevealDeviceSecret] = useState(false);
  const [revealClientSecret, setRevealClientSecret] = useState(false);

  const [headerName, setHeaderName] = useState(settings?.gatewayHeaderName ?? "X-Gateway-Token");
  const [timeoutSec, setTimeoutSec] = useState(
    String(Math.round((settings?.commandTimeoutMs ?? 60000) / 1000))
  );
  const [customDevicePassword, setCustomDevicePassword] = useState("");

  const [currentAdminPw, setCurrentAdminPw] = useState("");
  const [newAdminPw, setNewAdminPw] = useState("");
  const [confirmAdminPw, setConfirmAdminPw] = useState("");

  const [saving, setSaving] = useState(false);
  const [rotating, setRotating] = useState<"gateway" | "client" | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (settings) {
      setHeaderName(settings.gatewayHeaderName);
      setTimeoutSec(String(Math.round(settings.commandTimeoutMs / 1000)));
    }
  }, [settings]);

  const origin =
    typeof window !== "undefined" ? window.location.origin : "https://your-worker.workers.dev";
  const clientToken = globalSettings?.clientTokenFull ?? "<CLIENT_TOKEN>";
  const gatewayToken = settings?.gatewayTokenFull ?? "<DEVICE_PASSWORD>";
  const clientCliCmd = `gemini-mcp --url ${origin} --token ${clientToken}`;

  function copy(key: string, val: string) {
    navigator.clipboard.writeText(val);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1800);
  }

  async function toggleRevealDevice() {
    if (!activeDevice) return;
    const nextReveal = !revealDeviceSecret;
    const fetched = await api.getSettings(activeDevice.deviceId, nextReveal);
    onSettingsUpdated(fetched);
    setRevealDeviceSecret(nextReveal);
  }

  async function toggleRevealClient() {
    const nextReveal = !revealClientSecret;
    const fetched = await api.getGlobalSettings(nextReveal);
    onGlobalSettingsUpdated(fetched);
    setRevealClientSecret(nextReveal);
  }

  async function switchMode(mode: ExecutionMode) {
    if (!activeDevice) return;
    setSaving(true);
    setMessage(null);
    setError(null);
    try {
      const updated = await api.updateSettings(activeDevice.deviceId, { executionMode: mode });
      onSettingsUpdated(updated);
      setMessage(`Device execution mode switched to ${mode}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to switch mode");
    } finally {
      setSaving(false);
    }
  }

  async function handleSaveDevicePolicy(e: FormEvent) {
    e.preventDefault();
    if (!activeDevice) return;
    setSaving(true);
    setMessage(null);
    setError(null);
    try {
      const ms = Math.max(5, Math.min(300, Number(timeoutSec) || 60)) * 1000;
      const updated = await api.updateSettings(activeDevice.deviceId, {
        gatewayHeaderName: headerName,
        commandTimeoutMs: ms
      });
      onSettingsUpdated(updated);
      setMessage("Device gateway settings saved");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save settings");
    } finally {
      setSaving(false);
    }
  }

  async function handleSetCustomDevicePassword(e: FormEvent) {
    e.preventDefault();
    if (!activeDevice || !customDevicePassword.trim()) return;
    setSaving(true);
    setMessage(null);
    setError(null);
    try {
      const updated = await api.updateSettings(activeDevice.deviceId, {
        gatewayToken: customDevicePassword.trim()
      });
      setRevealDeviceSecret(true);
      onSettingsUpdated(updated);
      setCustomDevicePassword("");
      setMessage("Device MCP password updated and synced to connected client.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update device password");
    } finally {
      setSaving(false);
    }
  }

  async function handleRotateGateway() {
    if (!activeDevice) return;
    setRotating("gateway");
    setMessage(null);
    setError(null);
    try {
      const updated = await api.rotateGatewayToken(activeDevice.deviceId);
      setRevealDeviceSecret(true);
      onSettingsUpdated(updated);
      setMessage("Device MCP password rotated and pushed to connected client.");
    } finally {
      setRotating(null);
    }
  }

  async function handleRotateClientToken() {
    setRotating("client");
    setMessage(null);
    setError(null);
    try {
      const updated = await api.rotateClientToken();
      setRevealClientSecret(true);
      onGlobalSettingsUpdated(updated);
      setMessage("Client registration token rotated. Update new devices' config files.");
    } finally {
      setRotating(null);
    }
  }

  async function handleChangeAdminPassword(e: FormEvent) {
    e.preventDefault();
    setMessage(null);
    setError(null);
    if (newAdminPw !== confirmAdminPw) {
      setError("New passwords do not match.");
      return;
    }
    setSaving(true);
    try {
      await api.changePassword(currentAdminPw, newAdminPw);
      setCurrentAdminPw("");
      setNewAdminPw("");
      setConfirmAdminPw("");
      onGlobalSettingsUpdated(await api.getGlobalSettings(revealClientSecret));
      setMessage("WebUI admin password updated successfully.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update admin password");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-6 max-w-4xl">
      {message && (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-2.5 text-[13px] text-emerald-300">
          {message}
        </div>
      )}
      {error && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-[13px] text-red-300">
          {error}
        </div>
      )}

      {activeDevice && settings && (
        <>
          {/* Device Command Execution Mode */}
          <div className="rounded-lg border border-[#262626] bg-[#0a0a0a] p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-[14px] font-semibold text-white">
                Device Execution Policy · {activeDevice.name}
              </h2>
              <span className="text-[11px] font-mono text-[#737373]">{activeDevice.deviceId}</span>
            </div>
            <p className="text-[12px] text-[#888888] mt-1">
              Control how shell commands invoked by Gemini on this device via{" "}
              <code className="font-mono">run_command</code> are authorized.
            </p>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-4">
              <button
                type="button"
                disabled={saving}
                onClick={() => switchMode("auto")}
                className={`text-left rounded-lg border p-4 transition-colors cursor-pointer ${
                  settings.executionMode === "auto"
                    ? "border-white bg-[#141414]"
                    : "border-[#262626] bg-black hover:border-[#404040]"
                }`}
              >
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 text-[13px] font-medium text-white">
                    <Shield className="w-4 h-4" />
                    Auto (Risk Gate)
                  </div>
                  {settings.executionMode === "auto" && (
                    <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-white text-black">
                      ACTIVE
                    </span>
                  )}
                </div>
                <p className="text-[12px] text-[#888888] mt-2 leading-relaxed">
                  Moderate/high-risk commands pause and prompt you to reply “允许” or “拒绝” in Gemini.
                </p>
              </button>

              <button
                type="button"
                disabled={saving}
                onClick={() => switchMode("bypass")}
                className={`text-left rounded-lg border p-4 transition-colors cursor-pointer ${
                  settings.executionMode === "bypass"
                    ? "border-amber-400 bg-amber-500/5"
                    : "border-[#262626] bg-black hover:border-[#404040]"
                }`}
              >
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 text-[13px] font-medium text-white">
                    <Zap className="w-4 h-4 text-amber-400" />
                    Bypass
                  </div>
                  {settings.executionMode === "bypass" && (
                    <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-amber-400 text-black">
                      ACTIVE
                    </span>
                  )}
                </div>
                <p className="text-[12px] text-[#888888] mt-2 leading-relaxed">
                  Skips confirmation prompts and executes every workspace command immediately on this device.
                </p>
              </button>
            </div>
          </div>

          {/* Per-Device MCP Password (Gateway Token) */}
          <div className="rounded-lg border border-[#262626] bg-[#0a0a0a] p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-[14px] font-semibold text-white flex items-center gap-2">
                  <KeyRound className="w-4 h-4" />
                  Device MCP Password ({activeDevice.name})
                </h2>
                <p className="text-[12px] text-[#888888] mt-0.5">
                  Server-issued password for <code className="font-mono">/mcp/{activeDevice.deviceId}</code>.
                  Changes automatically sync to the connected local client config file.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={toggleRevealDevice}
                  className="h-8 px-3 rounded-md border border-[#262626] bg-black text-[12px] text-[#d4d4d8] hover:text-white inline-flex items-center gap-1.5 cursor-pointer"
                >
                  {revealDeviceSecret ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  {revealDeviceSecret ? "Hide" : "Reveal"}
                </button>
                <button
                  type="button"
                  disabled={rotating === "gateway"}
                  onClick={handleRotateGateway}
                  className="h-8 px-3 rounded-md border border-[#262626] bg-black text-[12px] text-[#d4d4d8] hover:text-white inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${rotating === "gateway" ? "animate-spin" : ""}`} />
                  Rotate
                </button>
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 rounded border border-[#262626] bg-black px-3 py-2.5">
              <code className="text-[12px] font-mono text-[#ededed] truncate">
                {settings.gatewayTokenFull ?? settings.gatewayTokenPreview}
              </code>
              <button
                type="button"
                disabled={!settings.gatewayTokenFull}
                onClick={() => copy("gw", gatewayToken)}
                className="text-[#888888] hover:text-white disabled:opacity-30 cursor-pointer shrink-0"
                title={settings.gatewayTokenFull ? "Copy password" : "Click Reveal first"}
              >
                {copiedKey === "gw" ? (
                  <Check className="w-3.5 h-3.5 text-emerald-400" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
              </button>
            </div>

            <form
              onSubmit={handleSetCustomDevicePassword}
              className="flex flex-col sm:flex-row gap-2.5 pt-1"
            >
              <input
                type="password"
                minLength={6}
                value={customDevicePassword}
                onChange={(e) => setCustomDevicePassword(e.target.value)}
                placeholder="Set custom device MCP password (min 6 chars)"
                className="flex-1 h-10 sm:h-9 px-3 rounded-md border border-[#262626] bg-black text-[13px] font-mono text-white placeholder-[#525252] focus:outline-none focus:border-white"
              />
              <button
                type="submit"
                disabled={saving || customDevicePassword.trim().length < 6}
                className="h-10 sm:h-9 px-4 rounded-md border border-[#262626] bg-[#141414] text-white text-[13px] font-medium hover:bg-[#1f1f1f] disabled:opacity-40 cursor-pointer"
              >
                Set Device Password
              </button>
            </form>
          </div>

          {/* Device Gateway Header & Timeout */}
          <form
            onSubmit={handleSaveDevicePolicy}
            className="rounded-lg border border-[#262626] bg-[#0a0a0a] p-5 space-y-4"
          >
            <h2 className="text-[14px] font-semibold text-white">Device Header & Limits</h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-[12px] font-medium text-[#a1a1aa] mb-1.5">
                  Custom Gateway Header Name
                </label>
                <input
                  type="text"
                  value={headerName}
                  onChange={(e) => setHeaderName(e.target.value)}
                  className="w-full h-10 sm:h-9 px-3 rounded-md border border-[#262626] bg-black text-[13px] font-mono text-white focus:outline-none focus:border-white"
                />
                <p className="text-[11px] text-[#666666] mt-1">
                  Accepted alongside <code className="font-mono">Authorization: Bearer</code> and{" "}
                  <code className="font-mono">X-API-Key</code>.
                </p>
              </div>
              <div>
                <label className="block text-[12px] font-medium text-[#a1a1aa] mb-1.5">
                  Command Timeout (seconds)
                </label>
                <input
                  type="number"
                  min={5}
                  max={300}
                  value={timeoutSec}
                  onChange={(e) => setTimeoutSec(e.target.value)}
                  className="w-full h-10 sm:h-9 px-3 rounded-md border border-[#262626] bg-black text-[13px] font-mono text-white focus:outline-none focus:border-white"
                />
                <p className="text-[11px] text-[#666666] mt-1">Allowed range: 5s – 300s.</p>
              </div>
            </div>
            <div className="flex justify-end">
              <button
                type="submit"
                disabled={saving}
                className="w-full sm:w-auto h-10 sm:h-9 px-4 rounded-md bg-white text-black text-[13px] font-medium hover:bg-[#e5e5e5] disabled:opacity-40 cursor-pointer"
              >
                {saving ? "Saving..." : "Save Device Config"}
              </button>
            </div>
          </form>
        </>
      )}

      {/* Global Client Registration Token */}
      {globalSettings && (
        <div className="rounded-lg border border-[#262626] bg-[#0a0a0a] p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-[14px] font-semibold text-white flex items-center gap-2">
                <Terminal className="w-4 h-4" />
                Global Client Registration Token
              </h2>
              <p className="text-[12px] text-[#888888] mt-0.5">
                Used by local client daemons to connect & register new devices to this gateway.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={toggleRevealClient}
                className="h-8 px-3 rounded-md border border-[#262626] bg-black text-[12px] text-[#d4d4d8] hover:text-white inline-flex items-center gap-1.5 cursor-pointer"
              >
                {revealClientSecret ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                {revealClientSecret ? "Hide" : "Reveal"}
              </button>
              <button
                type="button"
                disabled={rotating === "client"}
                onClick={handleRotateClientToken}
                className="h-8 px-3 rounded-md border border-[#262626] bg-black text-[12px] text-[#d4d4d8] hover:text-white inline-flex items-center gap-1.5 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${rotating === "client" ? "animate-spin" : ""}`} />
                Rotate
              </button>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 rounded border border-[#262626] bg-black px-3 py-2.5">
            <code className="text-[12px] font-mono text-[#ededed] truncate">
              {globalSettings.clientTokenFull ?? globalSettings.clientTokenPreview}
            </code>
            <button
              type="button"
              disabled={!globalSettings.clientTokenFull}
              onClick={() => copy("cli", clientToken)}
              className="text-[#888888] hover:text-white disabled:opacity-30 cursor-pointer shrink-0"
            >
              {copiedKey === "cli" ? (
                <Check className="w-3.5 h-3.5 text-emerald-400" />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
            </button>
          </div>

          <div>
            <div className="flex items-center justify-between text-[11px] text-[#737373] mb-1.5">
              <span>Connect a new device (auto-writes ~/.gemini-mcp/config.json):</span>
              <button
                type="button"
                onClick={() => copy("cmd", clientCliCmd)}
                className="text-[#a1a1aa] hover:text-white inline-flex items-center gap-1 cursor-pointer"
              >
                {copiedKey === "cmd" ? (
                  <Check className="w-3 h-3 text-emerald-400" />
                ) : (
                  <Copy className="w-3 h-3" />
                )}
                Copy Command
              </button>
            </div>
            <pre className="rounded border border-[#262626] bg-black px-3 py-2.5 text-[12px] font-mono text-[#a1a1aa] overflow-x-auto">
              {clientCliCmd}
            </pre>
          </div>
        </div>
      )}

      {/* Global WebUI Admin Password */}
      <form
        onSubmit={handleChangeAdminPassword}
        className="rounded-lg border border-[#262626] bg-[#0a0a0a] p-5 space-y-4"
      >
        <div>
          <h2 className="text-[14px] font-semibold text-white flex items-center gap-2">
            <Lock className="w-4 h-4" />
            WebUI Admin Password
          </h2>
          <p className="text-[12px] text-[#888888] mt-0.5">
            Change the administrator login password for this WebUI. Changing it revokes older browser sessions.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <input
            type="password"
            required
            value={currentAdminPw}
            onChange={(e) => setCurrentAdminPw(e.target.value)}
            placeholder="Current password"
            className="h-10 sm:h-9 px-3 rounded-md border border-[#262626] bg-black text-[13px] text-white placeholder-[#525252] focus:outline-none focus:border-white"
          />
          <input
            type="password"
            required
            minLength={6}
            value={newAdminPw}
            onChange={(e) => setNewAdminPw(e.target.value)}
            placeholder="New password (min 6 chars)"
            className="h-10 sm:h-9 px-3 rounded-md border border-[#262626] bg-black text-[13px] text-white placeholder-[#525252] focus:outline-none focus:border-white"
          />
          <input
            type="password"
            required
            minLength={6}
            value={confirmAdminPw}
            onChange={(e) => setConfirmAdminPw(e.target.value)}
            placeholder="Confirm new password"
            className="h-10 sm:h-9 px-3 rounded-md border border-[#262626] bg-black text-[13px] text-white placeholder-[#525252] focus:outline-none focus:border-white"
          />
        </div>

        <div className="flex justify-end">
          <button
            type="submit"
            disabled={saving || !currentAdminPw || !newAdminPw || !confirmAdminPw}
            className="w-full sm:w-auto h-10 sm:h-9 px-4 rounded-md bg-white text-black text-[13px] font-medium hover:bg-[#e5e5e5] disabled:opacity-40 cursor-pointer"
          >
            Update Admin Password
          </button>
        </div>
      </form>
    </div>
  );
}
