import { useEffect, useState, type FormEvent } from "react";
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  RefreshCw,
  Globe,
  Shield,
  SlidersHorizontal,
  Terminal,
  Zap
} from "lucide-react";
import type {
  DeviceAccessMode,
  DeviceSummary,
  ExecutionMode,
  GlobalSettings,
  PublicSettings
} from "@gemini-mcp/shared";
import { api } from "../api.js";
import { useI18n } from "../i18n.js";

interface SettingsTabProps {
  activeDevice: DeviceSummary | null;
  settings: PublicSettings | null;
  globalSettings: GlobalSettings | null;
  onSettingsUpdated: (next: PublicSettings) => void;
  onGlobalSettingsUpdated: (next: GlobalSettings) => void;
  onDeviceUpdated?: (next: DeviceSummary) => void;
}

export function SettingsTab({
  activeDevice,
  settings,
  globalSettings,
  onSettingsUpdated,
  onGlobalSettingsUpdated,
  onDeviceUpdated
}: SettingsTabProps) {
  const { lang, t } = useI18n();
  const isZh = lang === "zh";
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

  const [ruleEnabledInAll, setRuleEnabledInAll] = useState(activeDevice?.rules?.enabledInAll ?? true);
  const [ruleAccessMode, setRuleAccessMode] = useState<DeviceAccessMode>(
    activeDevice?.rules?.accessMode ?? "full"
  );
  const [ruleForceApproval, setRuleForceApproval] = useState(
    activeDevice?.rules?.forceApproval ?? false
  );
  const [ruleTagsText, setRuleTagsText] = useState((activeDevice?.rules?.tags ?? []).join(", "));
  const [ruleRoutingHint, setRuleRoutingHint] = useState(activeDevice?.rules?.routingHint ?? "");

  const [saving, setSaving] = useState(false);
  const [rotating, setRotating] = useState<"gateway" | "client" | "global_gateway" | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (settings) {
      setHeaderName(settings.gatewayHeaderName);
      setTimeoutSec(String(Math.round(settings.commandTimeoutMs / 1000)));
    }
  }, [settings]);

  useEffect(() => {
    setRuleEnabledInAll(activeDevice?.rules?.enabledInAll ?? true);
    setRuleAccessMode(activeDevice?.rules?.accessMode ?? "full");
    setRuleForceApproval(activeDevice?.rules?.forceApproval ?? false);
    setRuleTagsText((activeDevice?.rules?.tags ?? []).join(", "));
    setRuleRoutingHint(activeDevice?.rules?.routingHint ?? "");
  }, [activeDevice]);

  const origin =
    typeof window !== "undefined" ? window.location.origin : "https://your-worker.workers.dev";
  const clientToken = globalSettings?.clientTokenFull ?? "<CLIENT_TOKEN>";
  const gatewayToken = settings?.gatewayTokenFull ?? "<DEVICE_PASSWORD>";
  const clientCliCmd = `gemini-mcp --url ${origin} --token ${clientToken}`;
  const unifiedMcpUrl = `${origin}/mcp/all`;

  async function handleSaveDeviceRules(e: FormEvent) {
    e.preventDefault();
    if (!activeDevice) return;
    setSaving(true);
    setMessage(null);
    setError(null);
    try {
      const tags = ruleTagsText
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await api.updateDeviceRules(activeDevice.deviceId, {
        enabledInAll: ruleEnabledInAll,
        accessMode: ruleAccessMode,
        forceApproval: ruleForceApproval,
        tags,
        routingHint: ruleRoutingHint.trim()
      });
      onDeviceUpdated?.(res.device);
      setMessage(
        isZh
          ? `已保存设备「${activeDevice.name}」的 /mcp/all 多设备路由规则。`
          : `Saved /mcp/all routing rules for "${activeDevice.name}".`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save device rules");
    } finally {
      setSaving(false);
    }
  }

  async function handleRotateGlobalGatewayToken() {
    setRotating("global_gateway");
    setMessage(null);
    setError(null);
    try {
      const updated = await api.rotateGlobalGatewayToken();
      onGlobalSettingsUpdated(updated);
      setRevealClientSecret(true);
      setMessage(
        isZh
          ? "已重置 /mcp/all 全局 Gateway Token。"
          : "Rotated /mcp/all Global Gateway Token."
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to rotate global gateway token");
    } finally {
      setRotating(null);
    }
  }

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
      onSettingsUpdated(
        settings?.gatewayTokenFull
          ? { ...updated, gatewayTokenFull: settings.gatewayTokenFull }
          : updated
      );
      setMessage(`${t.msgModeSwitched}${mode}`);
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
      onSettingsUpdated(
        settings?.gatewayTokenFull
          ? { ...updated, gatewayTokenFull: settings.gatewayTokenFull }
          : updated
      );
      setMessage(t.msgSettingsSaved);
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
      setMessage(t.msgDevicePassUpdated);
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
      setMessage(t.msgDevicePassRotated);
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
      setMessage(t.msgClientTokenRotated);
    } finally {
      setRotating(null);
    }
  }

  async function handleChangeAdminPassword(e: FormEvent) {
    e.preventDefault();
    setMessage(null);
    setError(null);
    if (newAdminPw !== confirmAdminPw) {
      setError(t.msgPasswordMismatch);
      return;
    }
    setSaving(true);
    try {
      await api.changePassword(currentAdminPw, newAdminPw);
      setCurrentAdminPw("");
      setNewAdminPw("");
      setConfirmAdminPw("");
      onGlobalSettingsUpdated(await api.getGlobalSettings(revealClientSecret));
      setMessage(t.msgAdminPassUpdated);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update admin password");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-6 max-w-4xl">
      {message && (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-2.5 text-[13px] text-emerald-700 dark:text-emerald-300">
          {message}
        </div>
      )}
      {error && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-[13px] text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {activeDevice && settings && (
        <>
          {/* Device Command Execution Mode */}
          <div className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-[14px] font-semibold text-[var(--text-heading)]">
                {t.settingsDevicePolicyTitle} · {activeDevice.name}
              </h2>
              <span className="text-[11px] font-mono text-[var(--text-muted)]">
                {activeDevice.deviceId}
              </span>
            </div>
            <p className="text-[12px] text-[var(--text-muted)] mt-1">{t.settingsDevicePolicyDesc}</p>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-4">
              <button
                type="button"
                disabled={saving}
                onClick={() => switchMode("auto")}
                className={`text-left rounded-lg border p-4 transition-colors cursor-pointer ${
                  settings.executionMode === "auto"
                    ? "border-[var(--border-focus)] bg-[var(--bg-elevated)]"
                    : "border-[var(--border-default)] bg-[var(--bg-canvas)] hover:border-[var(--border-hover)]"
                }`}
              >
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 text-[13px] font-medium text-[var(--text-heading)]">
                    <Shield className="w-4 h-4" />
                    {t.settingsModeAutoTitle}
                  </div>
                  {settings.executionMode === "auto" && (
                    <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-[var(--btn-primary-bg)] text-[var(--btn-primary-fg)]">
                      {t.activeBadge}
                    </span>
                  )}
                </div>
                <p className="text-[12px] text-[var(--text-muted)] mt-2 leading-relaxed">
                  {t.settingsModeAutoBody}
                </p>
              </button>

              <button
                type="button"
                disabled={saving}
                onClick={() => switchMode("bypass")}
                className={`text-left rounded-lg border p-4 transition-colors cursor-pointer ${
                  settings.executionMode === "bypass"
                    ? "border-amber-400 bg-amber-500/10"
                    : "border-[var(--border-default)] bg-[var(--bg-canvas)] hover:border-[var(--border-hover)]"
                }`}
              >
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 text-[13px] font-medium text-[var(--text-heading)]">
                    <Zap className="w-4 h-4 text-amber-500" />
                    {t.settingsModeBypassTitle}
                  </div>
                  {settings.executionMode === "bypass" && (
                    <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-amber-400 text-black">
                      {t.activeBadge}
                    </span>
                  )}
                </div>
                <p className="text-[12px] text-[var(--text-muted)] mt-2 leading-relaxed">
                  {t.settingsModeBypassBody}
                </p>
              </button>
            </div>
          </div>

          {/* Per-Device MCP Password (Gateway Token) */}
          <div className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-[14px] font-semibold text-[var(--text-heading)] flex items-center gap-2">
                  <KeyRound className="w-4 h-4" />
                  {t.devicePasswordTitle} ({activeDevice.name})
                </h2>
                <p className="text-[12px] text-[var(--text-muted)] mt-0.5">
                  <code className="font-mono">/mcp/{activeDevice.deviceId}</code>
                  {t.devicePasswordDescSuffix}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={toggleRevealDevice}
                  className="h-8 px-3 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] text-[12px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] inline-flex items-center gap-1.5 cursor-pointer"
                >
                  {revealDeviceSecret ? (
                    <EyeOff className="w-3.5 h-3.5" />
                  ) : (
                    <Eye className="w-3.5 h-3.5" />
                  )}
                  {revealDeviceSecret ? t.hide : t.reveal}
                </button>
                <button
                  type="button"
                  disabled={rotating === "gateway"}
                  onClick={handleRotateGateway}
                  className="h-8 px-3 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] text-[12px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <RefreshCw
                    className={`w-3.5 h-3.5 ${rotating === "gateway" ? "animate-spin" : ""}`}
                  />
                  {t.rotateBtn}
                </button>
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 rounded border border-[var(--border-default)] bg-[var(--bg-code)] px-3 py-2.5">
              <code className="text-[12px] font-mono text-[var(--text-heading)] truncate">
                {settings.gatewayTokenFull ?? settings.gatewayTokenPreview}
              </code>
              <button
                type="button"
                disabled={!settings.gatewayTokenFull}
                onClick={() => copy("gw", gatewayToken)}
                className="text-[var(--text-muted)] hover:text-[var(--text-heading)] disabled:opacity-30 cursor-pointer shrink-0"
                title={settings.gatewayTokenFull ? t.copy : t.reveal}
              >
                {copiedKey === "gw" ? (
                  <Check className="w-3.5 h-3.5 text-emerald-500" />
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
                placeholder={t.customDevicePassPlaceholder}
                className="flex-1 h-10 sm:h-9 px-3 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] text-[13px] font-mono text-[var(--text-heading)] placeholder-[var(--text-faint)] focus:outline-none focus:border-[var(--border-focus)]"
              />
              <button
                type="submit"
                disabled={saving || customDevicePassword.trim().length < 6}
                className="h-10 sm:h-9 px-4 rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] text-[var(--text-heading)] text-[13px] font-medium hover:bg-[var(--bg-hover)] disabled:opacity-40 cursor-pointer"
              >
                {t.setDevicePassBtn}
              </button>
            </form>
          </div>

          {/* Device Gateway Header & Timeout */}
          <form
            onSubmit={handleSaveDevicePolicy}
            className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-5 space-y-4"
          >
            <h2 className="text-[14px] font-semibold text-[var(--text-heading)]">
              {t.deviceHeaderLimitsTitle}
            </h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1.5">
                  {t.customHeaderLabel}
                </label>
                <input
                  type="text"
                  value={headerName}
                  onChange={(e) => setHeaderName(e.target.value)}
                  className="w-full h-10 sm:h-9 px-3 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] text-[13px] font-mono text-[var(--text-heading)] focus:outline-none focus:border-[var(--border-focus)]"
                />
                <p className="text-[11px] text-[var(--text-faint)] mt-1">{t.customHeaderHint}</p>
              </div>
              <div>
                <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1.5">
                  {t.commandTimeoutLabel}
                </label>
                <input
                  type="number"
                  min={5}
                  max={300}
                  value={timeoutSec}
                  onChange={(e) => setTimeoutSec(e.target.value)}
                  className="w-full h-10 sm:h-9 px-3 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] text-[13px] font-mono text-[var(--text-heading)] focus:outline-none focus:border-[var(--border-focus)]"
                />
                <p className="text-[11px] text-[var(--text-faint)] mt-1">{t.commandTimeoutHint}</p>
              </div>
            </div>
            <div className="flex justify-end">
              <button
                type="submit"
                disabled={saving}
                className="w-full sm:w-auto h-10 sm:h-9 px-4 rounded-md bg-[var(--btn-primary-bg)] text-[var(--btn-primary-fg)] text-[13px] font-medium hover:bg-[var(--btn-primary-hover)] disabled:opacity-40 cursor-pointer"
              >
                {saving ? t.savingBtn : t.saveDeviceConfigBtn}
              </button>
            </div>
          </form>
        </>
      )}

      {/* Global Client Registration Token */}
      {globalSettings && (
        <div className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-[14px] font-semibold text-[var(--text-heading)] flex items-center gap-2">
                <Terminal className="w-4 h-4" />
                {t.globalClientTokenTitle}
              </h2>
              <p className="text-[12px] text-[var(--text-muted)] mt-0.5">
                {t.globalClientTokenDesc}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={toggleRevealClient}
                className="h-8 px-3 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] text-[12px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] inline-flex items-center gap-1.5 cursor-pointer"
              >
                {revealClientSecret ? (
                  <EyeOff className="w-3.5 h-3.5" />
                ) : (
                  <Eye className="w-3.5 h-3.5" />
                )}
                {revealClientSecret ? t.hide : t.reveal}
              </button>
              <button
                type="button"
                disabled={rotating === "client"}
                onClick={handleRotateClientToken}
                className="h-8 px-3 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] text-[12px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] inline-flex items-center gap-1.5 cursor-pointer"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${rotating === "client" ? "animate-spin" : ""}`}
                />
                {t.rotateBtn}
              </button>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 rounded border border-[var(--border-default)] bg-[var(--bg-code)] px-3 py-2.5">
            <code className="text-[12px] font-mono text-[var(--text-heading)] truncate">
              {globalSettings.clientTokenFull ?? globalSettings.clientTokenPreview}
            </code>
            <button
              type="button"
              disabled={!globalSettings.clientTokenFull}
              onClick={() => copy("cli", clientToken)}
              className="text-[var(--text-muted)] hover:text-[var(--text-heading)] disabled:opacity-30 cursor-pointer shrink-0"
            >
              {copiedKey === "cli" ? (
                <Check className="w-3.5 h-3.5 text-emerald-500" />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
            </button>
          </div>

          <div>
            <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)] mb-1.5">
              <span>{t.connectNewDeviceHint}</span>
              <button
                type="button"
                onClick={() => copy("cmd", clientCliCmd)}
                className="text-[var(--text-secondary)] hover:text-[var(--text-heading)] inline-flex items-center gap-1 cursor-pointer"
              >
                {copiedKey === "cmd" ? (
                  <Check className="w-3 h-3 text-emerald-500" />
                ) : (
                  <Copy className="w-3 h-3" />
                )}
                {t.copyCommandBtn}
              </button>
            </div>
            <pre className="rounded border border-[var(--border-default)] bg-[var(--bg-code)] px-3 py-2.5 text-[12px] font-mono text-[var(--text-secondary)] overflow-x-auto">
              {clientCliCmd}
            </pre>
          </div>
        </div>
      )}

      {/* Unified Multi-Device MCP Entrypoint (/mcp/all) */}
      <div className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-5 space-y-4">
        <div>
          <h2 className="text-[14px] font-semibold text-[var(--text-heading)] flex items-center gap-2">
            <Globe className="w-4 h-4" />
            {isZh ? "统一多设备入口 (/mcp/all)" : "Unified Multi-Device Endpoint (/mcp/all)"}
          </h2>
          <p className="text-[12px] text-[var(--text-muted)] mt-0.5">
            {isZh
              ? "单域名接入多台设备（解决 Gemini 按域名合并同域 MCP 的限制）。OAuth 客户端请直接使用管理员密码授权；非 OAuth 客户端可使用下方全局 Token。"
              : "Connect multiple devices through a single domain (avoids Gemini host-level MCP merging). OAuth clients authorize with your Admin Password; non-OAuth clients can use the Global Gateway Token below."}
          </p>
        </div>

        <div>
          <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)] mb-1.5">
            <span>{isZh ? "统一 MCP 接入地址（同时支持 /all 别名）" : "Unified MCP URL (also aliased at /all)"}</span>
            <button
              type="button"
              onClick={() => copy("mcp-all-url", unifiedMcpUrl)}
              className="text-[var(--text-secondary)] hover:text-[var(--text-heading)] inline-flex items-center gap-1 cursor-pointer"
            >
              {copiedKey === "mcp-all-url" ? (
                <Check className="w-3 h-3 text-emerald-500" />
              ) : (
                <Copy className="w-3 h-3" />
              )}
              {isZh ? "复制地址" : "Copy URL"}
            </button>
          </div>
          <pre className="rounded border border-[var(--border-default)] bg-[var(--bg-code)] px-3 py-2 text-[12px] font-mono text-[var(--text-secondary)] overflow-x-auto">
            {unifiedMcpUrl}
          </pre>
        </div>

        {globalSettings?.globalGatewayTokenPreview && (
          <div className="space-y-2">
            <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)]">
              <span>{isZh ? "全局 Gateway Token（Bearer / X-Gateway-Token）" : "Global Gateway Token (Bearer / X-Gateway-Token)"}</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={toggleRevealClient}
                  className="text-[var(--text-secondary)] hover:text-[var(--text-heading)] inline-flex items-center gap-1 cursor-pointer"
                >
                  {revealClientSecret ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                  {revealClientSecret ? (isZh ? "隐藏" : "Hide") : (isZh ? "显示" : "Reveal")}
                </button>
                {globalSettings.globalGatewayTokenFull && (
                  <button
                    type="button"
                    onClick={() => copy("global-gw-token", globalSettings.globalGatewayTokenFull!)}
                    className="text-[var(--text-secondary)] hover:text-[var(--text-heading)] inline-flex items-center gap-1 cursor-pointer"
                  >
                    {copiedKey === "global-gw-token" ? (
                      <Check className="w-3 h-3 text-emerald-500" />
                    ) : (
                      <Copy className="w-3 h-3" />
                    )}
                    {isZh ? "复制" : "Copy"}
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleRotateGlobalGatewayToken}
                  disabled={rotating === "global_gateway"}
                  className="text-[var(--text-secondary)] hover:text-[var(--text-heading)] inline-flex items-center gap-1 disabled:opacity-40 cursor-pointer"
                >
                  <RefreshCw className={`w-3 h-3 ${rotating === "global_gateway" ? "animate-spin" : ""}`} />
                  {isZh ? "重置" : "Rotate"}
                </button>
              </div>
            </div>
            <pre className="rounded border border-[var(--border-default)] bg-[var(--bg-code)] px-3 py-2 text-[12px] font-mono text-[var(--text-secondary)] overflow-x-auto">
              {globalSettings.globalGatewayTokenFull ?? globalSettings.globalGatewayTokenPreview}
            </pre>
          </div>
        )}
      </div>

      {/* Per-Device /mcp/all Routing Rules */}
      {activeDevice && (
        <form
          onSubmit={handleSaveDeviceRules}
          className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-5 space-y-4"
        >
          <div>
            <h2 className="text-[14px] font-semibold text-[var(--text-heading)] flex items-center gap-2">
              <SlidersHorizontal className="w-4 h-4" />
              {isZh
                ? `多设备路由规则（${activeDevice.name}）`
                : `Multi-Device Routing Rules (${activeDevice.name})`}
            </h2>
            <p className="text-[12px] text-[var(--text-muted)] mt-0.5">
              {isZh
                ? "控制该设备在 /mcp/all 中的可见性、读写权限、强制审批以及注入给 Gemini 的路由提示。"
                : "Control this device's visibility, access policy, forced command approval, and routing hint inside /mcp/all."}
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="flex items-start gap-2.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] p-3 cursor-pointer">
              <input
                type="checkbox"
                checked={ruleEnabledInAll}
                onChange={(e) => setRuleEnabledInAll(e.target.checked)}
                className="mt-0.5 accent-[var(--btn-primary-bg)]"
              />
              <div>
                <div className="text-[13px] font-medium text-[var(--text-heading)]">
                  {isZh ? "允许通过 /mcp/all 暴露此设备" : "Expose device in /mcp/all"}
                </div>
                <div className="text-[11px] text-[var(--text-muted)]">
                  {isZh ? "关闭后该设备对统一入口完全隐藏并拒绝调用。" : "When disabled, hidden and blocked from /mcp/all."}
                </div>
              </div>
            </label>

            <label className="flex items-start gap-2.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] p-3 cursor-pointer">
              <input
                type="checkbox"
                checked={ruleForceApproval}
                onChange={(e) => setRuleForceApproval(e.target.checked)}
                className="mt-0.5 accent-[var(--btn-primary-bg)]"
              />
              <div>
                <div className="text-[13px] font-medium text-[var(--text-heading)]">
                  {isZh ? "强制所有命令走人工审批" : "Force approval for all commands"}
                </div>
                <div className="text-[11px] text-[var(--text-muted)]">
                  {isZh
                    ? "即使本机开启 Bypass，通过 /mcp/all 执行命令时仍强制询问允许/拒绝。"
                    : "Overrides Bypass mode for /mcp/all calls so every shell command requires approval."}
                </div>
              </div>
            </label>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[12px] text-[var(--text-secondary)] mb-1">
                {isZh ? "访问权限策略" : "Access Policy"}
              </label>
              <select
                value={ruleAccessMode}
                onChange={(e) => setRuleAccessMode(e.target.value as DeviceAccessMode)}
                className="w-full h-10 sm:h-9 px-3 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] text-[13px] text-[var(--text-heading)] focus:outline-none focus:border-[var(--border-focus)]"
              >
                <option value="full">
                  {isZh ? "full — 完整读写与命令" : "full — Read, write & commands"}
                </option>
                <option value="read_only">
                  {isZh ? "read_only — 仅只读（拦截写文件与命令）" : "read_only — Read-only (blocks writes & commands)"}
                </option>
                <option value="disabled">
                  {isZh ? "disabled — 在 /mcp/all 中禁用" : "disabled — Disabled in /mcp/all"}
                </option>
              </select>
            </div>

            <div>
              <label className="block text-[12px] text-[var(--text-secondary)] mb-1">
                {isZh ? "设备标签（逗号分隔）" : "Device Tags (comma-separated)"}
              </label>
              <input
                type="text"
                value={ruleTagsText}
                onChange={(e) => setRuleTagsText(e.target.value)}
                placeholder={isZh ? "例如：dev, windows, build" : "e.g. dev, windows, build"}
                className="w-full h-10 sm:h-9 px-3 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] text-[13px] text-[var(--text-heading)] placeholder-[var(--text-faint)] focus:outline-none focus:border-[var(--border-focus)]"
              />
            </div>
          </div>

          <div>
            <label className="block text-[12px] text-[var(--text-secondary)] mb-1">
              {isZh ? "给 Gemini 的路由提示（routing_hint）" : "Routing Hint for Gemini (routing_hint)"}
            </label>
            <input
              type="text"
              maxLength={300}
              value={ruleRoutingHint}
              onChange={(e) => setRuleRoutingHint(e.target.value)}
              placeholder={
                isZh
                  ? "例如：主力 Windows 开发机，负责 Go/Node 编译与本地代码编辑"
                  : "e.g. Primary Windows workstation for Go/Node builds and local repo edits"
              }
              className="w-full h-10 sm:h-9 px-3 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] text-[13px] text-[var(--text-heading)] placeholder-[var(--text-faint)] focus:outline-none focus:border-[var(--border-focus)]"
            />
          </div>

          <div className="flex justify-end">
            <button
              type="submit"
              disabled={saving}
              className="w-full sm:w-auto h-10 sm:h-9 px-4 rounded-md bg-[var(--btn-primary-bg)] text-[var(--btn-primary-fg)] text-[13px] font-medium hover:bg-[var(--btn-primary-hover)] disabled:opacity-40 cursor-pointer"
            >
              {isZh ? "保存多设备规则" : "Save Routing Rules"}
            </button>
          </div>
        </form>
      )}

      {/* Global WebUI Admin Password */}
      <form
        onSubmit={handleChangeAdminPassword}
        className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-5 space-y-4"
      >
        <div>
          <h2 className="text-[14px] font-semibold text-[var(--text-heading)] flex items-center gap-2">
            <Lock className="w-4 h-4" />
            {t.adminPasswordTitle}
          </h2>
          <p className="text-[12px] text-[var(--text-muted)] mt-0.5">{t.adminPasswordDesc}</p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <input
            type="password"
            required
            value={currentAdminPw}
            onChange={(e) => setCurrentAdminPw(e.target.value)}
            placeholder={t.currentPasswordPlaceholder}
            className="h-10 sm:h-9 px-3 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] text-[13px] text-[var(--text-heading)] placeholder-[var(--text-faint)] focus:outline-none focus:border-[var(--border-focus)]"
          />
          <input
            type="password"
            required
            minLength={6}
            value={newAdminPw}
            onChange={(e) => setNewAdminPw(e.target.value)}
            placeholder={t.newPasswordPlaceholder}
            className="h-10 sm:h-9 px-3 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] text-[13px] text-[var(--text-heading)] placeholder-[var(--text-faint)] focus:outline-none focus:border-[var(--border-focus)]"
          />
          <input
            type="password"
            required
            minLength={6}
            value={confirmAdminPw}
            onChange={(e) => setConfirmAdminPw(e.target.value)}
            placeholder={t.confirmPasswordPlaceholder}
            className="h-10 sm:h-9 px-3 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] text-[13px] text-[var(--text-heading)] placeholder-[var(--text-faint)] focus:outline-none focus:border-[var(--border-focus)]"
          />
        </div>

        <div className="flex justify-end">
          <button
            type="submit"
            disabled={saving || !currentAdminPw || !newAdminPw || !confirmAdminPw}
            className="w-full sm:w-auto h-10 sm:h-9 px-4 rounded-md bg-[var(--btn-primary-bg)] text-[var(--btn-primary-fg)] text-[13px] font-medium hover:bg-[var(--btn-primary-hover)] disabled:opacity-40 cursor-pointer"
          >
            {t.updateAdminPasswordBtn}
          </button>
        </div>
      </form>
    </div>
  );
}
