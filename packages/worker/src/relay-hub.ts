import { DurableObject } from "cloudflare:workers";
import type {
  ActivityRecord,
  ClientHelloPayload,
  ClientInfo,
  CommandRecord,
  CommandStatus,
  DeviceAssignedPayload,
  DiffRecord,
  ExecutionMode,
  PublicSettings,
  RiskLevel,
  SkillsConfig,
  SkillsIndexState,
  SkillsState,
  SkillSummary,
  SystemStatus,
  TodoItem,
  TodoItemStatus,
  TodoListState,
  ToolRequestPayload,
  ToolResponsePayload,
  UiEvent,
  UpstreamMcpState,
  UpstreamServerOverride,
  UpstreamServerSnapshot,
  UpstreamServerStatus,
  UpstreamToolsUpdatedPayload,
  UpstreamToolSummary,
  Workspace,
  WsClientMessage
} from "@gemini-mcp/shared";
import { generateToken, maskToken } from "./auth.js";
import type { Env } from "./env.js";

interface SettingRow extends Record<string, SqlStorageValue> {
  key: string;
  value: string;
}

interface WorkspaceRow extends Record<string, SqlStorageValue> {
  id: string;
  name: string;
  path: string;
  description: string;
  enabled: number;
  created_at: number;
  last_verified_at: number | null;
  exists_on_client: number | null;
  git_branch: string | null;
}

interface DiffRow extends Record<string, SqlStorageValue> {
  id: string;
  workspace_id: string | null;
  workspace_name: string | null;
  file_path: string;
  operation: string;
  diff_text: string;
  additions: number;
  deletions: number;
  summary: string;
  created_at: number;
  can_revert: number;
  reverted_at: number | null;
}

interface DiffSnapshotRow extends DiffRow {
  before_content: string | null;
  existed_before: number;
}

interface CommandRow extends Record<string, SqlStorageValue> {
  id: string;
  workspace_id: string | null;
  workspace_name: string | null;
  command: string;
  cwd: string;
  mode: string;
  model_risk: string;
  effective_risk: string;
  risk_reason: string;
  status: string;
  exit_code: number | null;
  stdout: string;
  stderr: string;
  duration_ms: number | null;
  created_at: number;
  resolved_at: number | null;
}

interface ActivityRow extends Record<string, SqlStorageValue> {
  id: string;
  type: string;
  title: string;
  detail: string;
  status: string;
  created_at: number;
}

interface PendingCall {
  resolve: (value: ToolResponsePayload) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const SCHEMA_VERSION = 1;
const MAX_OUTPUT_CHARS = 32_000;
const MAX_SNAPSHOT_BYTES = 256 * 1024;
const MAX_SNAPSHOTS_PER_FILE = 5;
const MAX_SNAPSHOTS_PER_DEVICE = 30;
const MAX_ACTIVITY_ITEMS = 100;
const MAX_DIFF_HISTORY = 200;
const MAX_COMMAND_HISTORY = 200;
const PRUNE_BATCH_INTERVAL = 25;
const MAX_TODO_ITEMS = 50;
const TODO_GATE_WINDOW_MS = 15 * 60 * 1000;
const MAX_SKILLS_CUSTOM_PATHS = 20;
const MAX_SKILLS_INDEXED = 100;
const MAX_UPSTREAM_SERVERS = 20;
const MAX_UPSTREAM_TOOLS_TOTAL = 200;
const LIVENESS_PROBE_IDLE_MS = 20_000;
const LIVENESS_PROBE_TIMEOUT_MS = 4_000;

function normalizeUpstreamStatus(raw: unknown): UpstreamServerStatus {
  if (raw === "connected" || raw === "error" || raw === "disabled" || raw === "connecting") {
    return raw;
  }
  return "error";
}

function normalizeTodoStatus(raw: unknown): TodoItemStatus {
  if (raw === "in_progress" || raw === "completed" || raw === "blocked" || raw === "pending") {
    return raw;
  }
  return "pending";
}

function truncateOutput(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) {
    return text;
  }
  return `${text.slice(0, MAX_OUTPUT_CHARS)}\n... [truncated ${text.length - MAX_OUTPUT_CHARS} chars]`;
}

function mapWorkspaceRow(row: WorkspaceRow): Workspace {
  return {
    id: row.id,
    name: row.name,
    path: row.path,
    description: row.description,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    lastVerifiedAt: row.last_verified_at,
    existsOnClient: row.exists_on_client === null ? null : row.exists_on_client === 1,
    gitBranch: row.git_branch
  };
}

function mapDiffRow(row: DiffRow): DiffRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    workspaceName: row.workspace_name,
    filePath: row.file_path,
    operation: row.operation as DiffRecord["operation"],
    diffText: row.diff_text,
    additions: row.additions,
    deletions: row.deletions,
    summary: row.summary,
    createdAt: row.created_at,
    canRevert: row.can_revert === 1,
    revertedAt: row.reverted_at ?? null
  };
}

function mapCommandRow(row: CommandRow): CommandRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    workspaceName: row.workspace_name,
    command: row.command,
    cwd: row.cwd,
    mode: row.mode as ExecutionMode,
    modelRisk: row.model_risk as RiskLevel,
    effectiveRisk: row.effective_risk as RiskLevel,
    riskReason: row.risk_reason,
    status: row.status as CommandStatus,
    exitCode: row.exit_code,
    stdout: row.stdout,
    stderr: row.stderr,
    durationMs: row.duration_ms,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at
  };
}

function mapActivityRow(row: ActivityRow): ActivityRecord {
  return {
    id: row.id,
    type: row.type as ActivityRecord["type"],
    title: row.title,
    detail: row.detail,
    status: row.status as ActivityRecord["status"],
    createdAt: row.created_at
  };
}

export class RelayHub extends DurableObject<Env> {
  private pendingCalls = new Map<string, PendingCall>();
  private settingsCache = new Map<string, string>();
  private workspacesCache: Workspace[] | null = null;
  private countsCache: {
    diffCount: number;
    commandCount: number;
    pendingApprovalCount: number;
  } | null = null;
  private activeRevertSnapshotCount: number | null = null;
  private activitiesBuffer: ActivityRecord[] = [];
  private untrackedMutations: number[] = [];
  private diffInsertsSincePrune = 0;
  private commandInsertsSincePrune = 0;
  private lastClientActivityAt = 0;
  private inFlightProbe: Promise<void> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this.ctx.blockConcurrencyWhile(async () => {
      let settingsTableReady = false;
      try {
        this.loadSettingsCache();
        settingsTableReady = true;
      } catch {
        // Fresh Durable Object: settings table does not exist yet
      }
      if (!settingsTableReady || Number(this.settingsCache.get("schema_version") ?? "0") < SCHEMA_VERSION) {
        this.initSchema();
        this.loadSettingsCache();
        this.setSetting("schema_version", String(SCHEMA_VERSION));
      }
      this.seedDefaultSettings();
    });
  }

  private initSchema(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE,
        description TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        last_verified_at INTEGER,
        exists_on_client INTEGER,
        git_branch TEXT
      );

      CREATE TABLE IF NOT EXISTS diffs (
        id TEXT PRIMARY KEY,
        workspace_id TEXT,
        workspace_name TEXT,
        file_path TEXT NOT NULL,
        operation TEXT NOT NULL,
        diff_text TEXT NOT NULL,
        additions INTEGER NOT NULL DEFAULT 0,
        deletions INTEGER NOT NULL DEFAULT 0,
        summary TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        before_content TEXT,
        existed_before INTEGER NOT NULL DEFAULT 1,
        can_revert INTEGER NOT NULL DEFAULT 0,
        reverted_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS commands (
        id TEXT PRIMARY KEY,
        workspace_id TEXT,
        workspace_name TEXT,
        command TEXT NOT NULL,
        cwd TEXT NOT NULL,
        mode TEXT NOT NULL,
        model_risk TEXT NOT NULL,
        effective_risk TEXT NOT NULL,
        risk_reason TEXT NOT NULL,
        status TEXT NOT NULL,
        exit_code INTEGER,
        stdout TEXT NOT NULL DEFAULT '',
        stderr TEXT NOT NULL DEFAULT '',
        duration_ms INTEGER,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS activities (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        detail TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_diffs_created ON diffs(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_commands_created ON commands(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_activities_created ON activities(created_at DESC);
    `);

    const diffMigrations = [
      "ALTER TABLE diffs ADD COLUMN before_content TEXT",
      "ALTER TABLE diffs ADD COLUMN existed_before INTEGER NOT NULL DEFAULT 1",
      "ALTER TABLE diffs ADD COLUMN can_revert INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE diffs ADD COLUMN reverted_at INTEGER"
    ];
    for (const stmt of diffMigrations) {
      try {
        this.ctx.storage.sql.exec(stmt);
      } catch {
        // column already exists on migrated Durable Objects
      }
    }
    this.ctx.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS idx_diffs_file_created ON diffs(file_path, created_at DESC)"
    );
  }

  private loadSettingsCache(): void {
    const rows = this.ctx.storage.sql
      .exec<SettingRow>("SELECT key, value FROM settings")
      .toArray();
    this.settingsCache.clear();
    for (const row of rows) {
      this.settingsCache.set(row.key, row.value);
    }
  }

  private getSetting(key: string): string | null {
    return this.settingsCache.get(key) ?? null;
  }

  private setSetting(key: string, value: string): void {
    if (this.settingsCache.get(key) === value) {
      return;
    }
    this.ctx.storage.sql.exec(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      value
    );
    this.settingsCache.set(key, value);
  }

  private seedDefaultSettings(): void {
    if (!this.getSetting("executionMode")) {
      this.setSetting("executionMode", "auto");
    }
    if (!this.getSetting("gatewayHeaderName")) {
      this.setSetting("gatewayHeaderName", "X-Gateway-Token");
    }
    if (!this.getSetting("commandTimeoutMs")) {
      this.setSetting("commandTimeoutMs", "60000");
    }
    if (!this.getSetting("gatewayToken")) {
      this.setSetting("gatewayToken", generateToken("gmcp_"));
    }
    if (!this.getSetting("deviceId")) {
      this.setSetting("deviceId", "primary");
    }
  }

  private getResolvedDeviceId(overrideId?: string): string {
    if (overrideId && overrideId.trim().length > 0) {
      this.setSetting("deviceId", overrideId.trim());
      return overrideId.trim();
    }
    return this.getSetting("deviceId") ?? "primary";
  }

  private pushDeviceAssigned(ws: WebSocket, deviceName: string): void {
    const deviceId = this.getResolvedDeviceId();
    const origin = this.getSetting("publicOrigin") ?? "";
    const mcpUrl = origin ? `${origin}/mcp/${deviceId}` : `/mcp/${deviceId}`;
    const payload: DeviceAssignedPayload = {
      type: "device_assigned",
      deviceId,
      deviceName,
      mcpUrl,
      gatewayToken: this.getSetting("gatewayToken") ?? "",
      gatewayHeaderName: this.getSetting("gatewayHeaderName") ?? "X-Gateway-Token"
    };
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // ignore if socket closed
    }
  }

  private getActiveClientSocket(): WebSocket | null {
    const sockets = this.ctx.getWebSockets("client");
    if (sockets.length === 0) {
      return null;
    }
    return sockets[sockets.length - 1] ?? null;
  }

  private getActiveClientInfo(): ClientInfo | null {
    const ws = this.getActiveClientSocket();
    if (!ws) {
      return null;
    }
    try {
      const attachment = ws.deserializeAttachment() as ClientInfo | null;
      return attachment ?? null;
    } catch {
      return null;
    }
  }

  private broadcastUi(event: UiEvent): void {
    const payload = JSON.stringify(event);
    const uiSockets = this.ctx.getWebSockets("ui");
    for (const ws of uiSockets) {
      try {
        ws.send(payload);
      } catch {
        // Ignore broken UI sockets; webSocketClose/Error cleans them up.
      }
    }
  }

  private addActivity(
    type: ActivityRecord["type"],
    title: string,
    detail: string,
    status: ActivityRecord["status"] = "info"
  ): ActivityRecord {
    const record: ActivityRecord = {
      id: crypto.randomUUID(),
      type,
      title,
      detail,
      status,
      createdAt: Date.now()
    };
    this.activitiesBuffer.unshift(record);
    if (this.activitiesBuffer.length > MAX_ACTIVITY_ITEMS) {
      this.activitiesBuffer.length = MAX_ACTIVITY_ITEMS;
    }
    this.broadcastUi({ type: "activity_created", payload: record });
    return record;
  }

  recordActivity(
    type: ActivityRecord["type"],
    title: string,
    detail: string,
    status: ActivityRecord["status"] = "info"
  ): ActivityRecord {
    return this.addActivity(type, title, detail, status);
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const upgradeHeader = request.headers.get("Upgrade");
    if (upgradeHeader?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    const pair = new WebSocketPair();
    const [clientSocket, serverSocket] = Object.values(pair) as [WebSocket, WebSocket];

    const headerDeviceId = request.headers.get("X-Device-Id")?.trim();
    if (headerDeviceId) {
      this.setSetting("deviceId", headerDeviceId);
    }
    const headerOrigin = request.headers.get("X-Public-Origin")?.trim();
    if (headerOrigin) {
      this.setSetting("publicOrigin", headerOrigin);
    }

    if (url.pathname === "/ws/client") {
      const deviceId = this.getResolvedDeviceId(headerDeviceId);
      this.lastClientActivityAt = 0;
      // Close stale client sockets for this device
      for (const existing of this.ctx.getWebSockets("client")) {
        try {
          existing.close(1000, "Replaced by newer client connection");
        } catch {
          // ignore
        }
      }
      const initialInfo: ClientInfo = {
        clientId: crypto.randomUUID(),
        deviceId,
        name: url.searchParams.get("name") || deviceId,
        hostname: "connecting...",
        platform: "unknown",
        arch: "unknown",
        nodeVersion: "unknown",
        pid: 0,
        connectedAt: Date.now(),
        lastSeenAt: Date.now()
      };
      serverSocket.serializeAttachment(initialInfo);
      this.ctx.acceptWebSocket(serverSocket, ["client"]);
      this.broadcastUi({ type: "status_changed", payload: await this.getStatus(deviceId) });
      return new Response(null, { status: 101, webSocket: clientSocket });
    }

    if (url.pathname === "/ws/ui") {
      const deviceId = this.getResolvedDeviceId(headerDeviceId);
      this.ctx.acceptWebSocket(serverSocket, ["ui"]);
      const snapshot = {
        status: await this.getStatus(deviceId),
        settings: await this.getSettings(false, deviceId),
        workspaces: await this.listWorkspaces(),
        diffs: await this.listDiffs(100),
        commands: await this.listCommands(100),
        activities: await this.listActivities(100),
        todoList: await this.getTodoList(),
        skills: await this.getSkillsState(),
        upstreamMcp: await this.getUpstreamMcpState()
      };
      serverSocket.send(JSON.stringify({ type: "snapshot", payload: snapshot } satisfies UiEvent));
      return new Response(null, { status: 101, webSocket: clientSocket });
    }

    return new Response("Not Found", { status: 404 });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const tags = this.ctx.getTags(ws);
    const text = typeof message === "string" ? message : new TextDecoder().decode(message);
    if (text === "ping") {
      ws.send("pong");
      return;
    }

    if (!tags.includes("client")) {
      return;
    }

    let parsed: WsClientMessage;
    try {
      parsed = JSON.parse(text) as WsClientMessage;
    } catch {
      return;
    }

    if (parsed.type === "client_hello") {
      this.lastClientActivityAt = Date.now();
      const hello = parsed as ClientHelloPayload;
      const deviceId = this.getResolvedDeviceId(hello.deviceId || undefined);
      const existing = (ws.deserializeAttachment() as ClientInfo | null) ?? {
        clientId: crypto.randomUUID(),
        deviceId,
        name: deviceId,
        connectedAt: Date.now()
      };
      const updated: ClientInfo = {
        clientId: existing.clientId,
        deviceId,
        name: hello.name || existing.name || deviceId,
        hostname: hello.hostname || "unknown",
        platform: hello.platform || "unknown",
        arch: hello.arch || "unknown",
        nodeVersion: hello.nodeVersion || "unknown",
        ...(typeof hello.clientVersion === "string" && hello.clientVersion.trim()
          ? { clientVersion: hello.clientVersion.trim() }
          : "clientVersion" in existing && existing.clientVersion
            ? { clientVersion: existing.clientVersion }
            : {}),
        pid: hello.pid || 0,
        connectedAt: existing.connectedAt,
        lastSeenAt: Date.now()
      };
      ws.serializeAttachment(updated);

      const registry = this.env.REGISTRY_HUB.getByName("global");
      const currentExecutionMode: ExecutionMode =
        this.getSetting("executionMode") === "bypass" ? "bypass" : "auto";
      await registry.upsertDevice({
        deviceId,
        name: updated.name,
        hostname: updated.hostname,
        platform: updated.platform,
        arch: updated.arch,
        nodeVersion: updated.nodeVersion,
        ...(updated.clientVersion ? { clientVersion: updated.clientVersion } : {}),
        executionMode: currentExecutionMode,
        online: true,
        connectedAt: updated.connectedAt,
        lastSeenAt: updated.lastSeenAt
      });

      this.pushDeviceAssigned(ws, updated.name);
      this.addActivity("client", "Local client connected", `${updated.name} (${updated.hostname} · ${updated.platform})`, "success");
      if (hello.skillsConfig && typeof hello.skillsConfig === "object") {
        const curCfg = this.getSkillsConfig();
        const hint = hello.skillsConfig;
        const hintPaths = Array.isArray(hint.customPaths)
          ? hint.customPaths.filter((p): p is string => typeof p === "string").map((p) => p.trim()).filter(Boolean)
          : [];
        const mergedPaths = Array.from(new Set([...curCfg.customPaths, ...hintPaths])).slice(0, MAX_SKILLS_CUSTOM_PATHS);
        const nextCfg: SkillsConfig = {
          enabled: typeof hint.enabled === "boolean" ? hint.enabled : curCfg.enabled,
          autoDiscover: typeof hint.autoDiscover === "boolean" ? hint.autoDiscover : curCfg.autoDiscover,
          customPaths: mergedPaths
        };
        this.setSetting("skills_config", JSON.stringify(nextCfg));
        this.broadcastUi({ type: "skills_updated", payload: await this.getSkillsState() });
      }
      if (Array.isArray(hello.upstreamServers)) {
        const nextUpstream = this.saveUpstreamServers(hello.upstreamServers);
        this.broadcastUi({ type: "upstream_updated", payload: nextUpstream });
      }
      if (this.getSkillsConfig().enabled) {
        this.ctx.waitUntil(this.rescanSkills(false).catch(() => {}));
      }
      this.broadcastUi({ type: "status_changed", payload: await this.getStatus(deviceId) });
      return;
    }

    if (parsed.type === "upstream_tools_updated") {
      this.lastClientActivityAt = Date.now();
      const msg = parsed as UpstreamToolsUpdatedPayload;
      if (Array.isArray(msg.servers)) {
        const nextUpstream = this.saveUpstreamServers(msg.servers);
        this.broadcastUi({ type: "upstream_updated", payload: nextUpstream });
        const totalTools = nextUpstream.servers
          .filter((s) => s.enabled)
          .reduce((sum, s) => sum + s.tools.length, 0);
        this.addActivity(
          "settings",
          `Upstream MCP tools updated (${totalTools})`,
          `${nextUpstream.servers.length} mounted server(s)`,
          "info"
        );
      }
      return;
    }

    if (parsed.type === "tool_response") {
      this.lastClientActivityAt = Date.now();
      const pending = this.pendingCalls.get(parsed.requestId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingCalls.delete(parsed.requestId);
        pending.resolve(parsed);
      }
      // Update lastSeenAt
      const info = ws.deserializeAttachment() as ClientInfo | null;
      if (info) {
        info.lastSeenAt = Date.now();
        ws.serializeAttachment(info);
      }
    }
  }

  override async webSocketClose(ws: WebSocket, _code: number, _reason: string, _wasClean: boolean): Promise<void> {
    const tags = this.ctx.getTags(ws);
    if (tags.includes("client")) {
      const remaining = this.ctx.getWebSockets("client").filter((s) => s !== ws);
      if (remaining.length === 0) {
        this.lastClientActivityAt = 0;
        const deviceId = this.getResolvedDeviceId();
        const registry = this.env.REGISTRY_HUB.getByName("global");
        await registry.markDeviceOffline(deviceId);
        for (const [reqId, pending] of this.pendingCalls.entries()) {
          clearTimeout(pending.timer);
          this.pendingCalls.delete(reqId);
          pending.reject(new Error("Local client disconnected while executing tool"));
        }
        this.addActivity("client", "Local client disconnected", "WebSocket connection closed", "warning");
        this.broadcastUi({ type: "status_changed", payload: await this.getStatus(deviceId) });
      }
    }
  }

  override async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    const tags = this.ctx.getTags(ws);
    if (tags.includes("client")) {
      this.broadcastUi({ type: "status_changed", payload: await this.getStatus() });
    }
  }

  async getAuthSecrets(): Promise<{
    gatewayToken: string;
    gatewayHeaderName: string;
  }> {
    return {
      gatewayToken: this.getSetting("gatewayToken") ?? "",
      gatewayHeaderName: this.getSetting("gatewayHeaderName") ?? "X-Gateway-Token"
    };
  }

  async getSettings(includeSecrets = false, deviceIdOverride?: string): Promise<PublicSettings> {
    const deviceId = this.getResolvedDeviceId(deviceIdOverride);
    const gatewayToken = this.getSetting("gatewayToken") ?? "";
    const executionMode = (this.getSetting("executionMode") === "bypass" ? "bypass" : "auto") as ExecutionMode;
    const gatewayHeaderName = this.getSetting("gatewayHeaderName") ?? "X-Gateway-Token";
    const commandTimeoutMs = Number(this.getSetting("commandTimeoutMs") ?? "60000") || 60000;

    return {
      deviceId,
      executionMode,
      gatewayHeaderName,
      gatewayTokenPreview: maskToken(gatewayToken),
      ...(includeSecrets ? { gatewayTokenFull: gatewayToken } : {}),
      commandTimeoutMs
    };
  }

  async updateSettings(patch: {
    executionMode?: ExecutionMode;
    gatewayHeaderName?: string;
    commandTimeoutMs?: number;
    gatewayToken?: string;
  }): Promise<PublicSettings> {
    if (patch.executionMode === "auto" || patch.executionMode === "bypass") {
      this.setSetting("executionMode", patch.executionMode);
      const registry = this.env.REGISTRY_HUB.getByName("global");
      await registry
        .updateDeviceExecutionMode(this.getResolvedDeviceId(), patch.executionMode)
        .catch(() => {});
      this.addActivity(
        "settings",
        `Execution mode set to ${patch.executionMode}`,
        patch.executionMode === "auto"
          ? "Moderate/high-risk commands require user approval"
          : "All commands execute directly without approval prompts",
        patch.executionMode === "bypass" ? "warning" : "info"
      );
    }
    if (typeof patch.gatewayHeaderName === "string" && patch.gatewayHeaderName.trim().length > 0) {
      const cleaned = patch.gatewayHeaderName.trim().replace(/[^a-zA-Z0-9-_]/g, "");
      if (cleaned.length > 0) {
        this.setSetting("gatewayHeaderName", cleaned);
      }
    }
    if (typeof patch.commandTimeoutMs === "number" && Number.isFinite(patch.commandTimeoutMs)) {
      const clamped = Math.max(5000, Math.min(300000, Math.round(patch.commandTimeoutMs)));
      this.setSetting("commandTimeoutMs", String(clamped));
    }
    let tokenChanged = false;
    if (typeof patch.gatewayToken === "string" && patch.gatewayToken.trim().length > 0) {
      const nextToken = patch.gatewayToken.trim();
      if (nextToken.length < 6) {
        throw new Error("Device password / Gateway token must be at least 6 characters");
      }
      this.setSetting("gatewayToken", nextToken);
      tokenChanged = true;
      this.addActivity("settings", "Device password updated", "Updated device MCP Gateway password", "warning");
      const activeWs = this.getActiveClientSocket();
      const activeInfo = this.getActiveClientInfo();
      if (activeWs && activeInfo) {
        this.pushDeviceAssigned(activeWs, activeInfo.name);
      }
    }

    const updated = await this.getSettings(tokenChanged);
    this.broadcastUi({ type: "settings_updated", payload: await this.getSettings(false) });
    this.broadcastUi({ type: "status_changed", payload: await this.getStatus() });
    return updated;
  }

  async rotateGatewayToken(): Promise<PublicSettings> {
    this.setSetting("gatewayToken", generateToken("gmcp_"));
    this.addActivity("settings", "Device password rotated", "Previous device Gateway token revoked", "warning");
    const activeWs = this.getActiveClientSocket();
    const activeInfo = this.getActiveClientInfo();
    if (activeWs && activeInfo) {
      this.pushDeviceAssigned(activeWs, activeInfo.name);
    }
    const updated = await this.getSettings(true);
    this.broadcastUi({ type: "settings_updated", payload: await this.getSettings(false) });
    this.broadcastUi({ type: "status_changed", payload: await this.getStatus() });
    return updated;
  }

  async getTodoList(): Promise<TodoListState> {
    const raw = this.getSetting("todo_list");
    if (!raw) {
      return { title: "", items: [], updatedAt: null };
    }
    try {
      const parsed = JSON.parse(raw) as Partial<TodoListState>;
      const items = Array.isArray(parsed.items)
        ? parsed.items
            .slice(0, MAX_TODO_ITEMS)
            .map((it, idx) => ({
              id: typeof it.id === "string" && it.id.trim() ? it.id.trim() : String(idx + 1),
              title: typeof it.title === "string" ? it.title : "",
              status: normalizeTodoStatus(it.status),
              ...(typeof it.note === "string" && it.note.trim() ? { note: it.note.trim() } : {})
            }))
            .filter((it) => it.title.length > 0)
        : [];
      return {
        title: typeof parsed.title === "string" ? parsed.title : "",
        items,
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : null
      };
    } catch {
      return { title: "", items: [], updatedAt: null };
    }
  }

  async manageTodoList(input: {
    action: "set" | "update" | "get" | "clear";
    title?: string;
    items?: Array<{ id?: string; title?: string; status?: TodoItemStatus; note?: string }>;
  }): Promise<TodoListState> {
    const current = await this.getTodoList();
    if (input.action === "get") {
      return current;
    }

    if (input.action === "clear") {
      const cleared: TodoListState = { title: "", items: [], updatedAt: Date.now() };
      this.setSetting("todo_list", JSON.stringify(cleared));
      this.untrackedMutations = [];
      this.addActivity("settings", "Todo list cleared", "Cleared active task checklist", "info");
      this.broadcastUi({ type: "todo_updated", payload: cleared });
      return cleared;
    }

    if (input.action === "set") {
      const rawItems = Array.isArray(input.items) ? input.items : [];
      const normalized: TodoItem[] = rawItems
        .slice(0, MAX_TODO_ITEMS)
        .map((it, idx) => ({
          id: typeof it.id === "string" && it.id.trim() ? it.id.trim() : String(idx + 1),
          title: typeof it.title === "string" ? it.title.trim() : "",
          status: normalizeTodoStatus(it.status),
          ...(typeof it.note === "string" && it.note.trim() ? { note: it.note.trim() } : {})
        }))
        .filter((it) => it.title.length > 0);
      if (normalized.length === 0) {
        throw new Error("manage_todo_list action='set' requires at least 1 item with a non-empty title");
      }
      const nextState: TodoListState = {
        title:
          typeof input.title === "string" && input.title.trim()
            ? input.title.trim()
            : current.title || "Task Plan",
        items: normalized,
        updatedAt: Date.now()
      };
      this.setSetting("todo_list", JSON.stringify(nextState));
      this.untrackedMutations = [];
      this.addActivity(
        "settings",
        `Task plan set (${normalized.length} steps)`,
        nextState.title,
        "info"
      );
      this.broadcastUi({ type: "todo_updated", payload: nextState });
      return nextState;
    }

    // action === "update"
    const patches = Array.isArray(input.items) ? input.items : [];
    const nextItems = current.items.map((it) => ({ ...it }));
    for (const patch of patches) {
      const patchId = typeof patch.id === "string" && patch.id.trim() ? patch.id.trim() : "";
      const patchTitle = typeof patch.title === "string" ? patch.title.trim() : "";
      let idx = -1;
      if (patchId) {
        idx = nextItems.findIndex((it) => it.id === patchId);
      }
      if (idx === -1 && patchTitle) {
        idx = nextItems.findIndex((it) => it.title === patchTitle);
      }
      if (idx >= 0) {
        const existing = nextItems[idx]!;
        nextItems[idx] = {
          id: existing.id,
          title: patchTitle || existing.title,
          status: patch.status !== undefined ? normalizeTodoStatus(patch.status) : existing.status,
          ...(patch.note !== undefined
            ? patch.note.trim()
              ? { note: patch.note.trim() }
              : {}
            : existing.note
              ? { note: existing.note }
              : {})
        };
      } else if (patchTitle && nextItems.length < MAX_TODO_ITEMS) {
        nextItems.push({
          id: patchId || String(nextItems.length + 1),
          title: patchTitle,
          status: normalizeTodoStatus(patch.status),
          ...(typeof patch.note === "string" && patch.note.trim() ? { note: patch.note.trim() } : {})
        });
      }
    }

    const nextState: TodoListState = {
      title:
        typeof input.title === "string" && input.title.trim()
          ? input.title.trim()
          : current.title || "Task Plan",
      items: nextItems,
      updatedAt: Date.now()
    };
    this.setSetting("todo_list", JSON.stringify(nextState));
    const completed = nextItems.filter((it) => it.status === "completed").length;
    this.addActivity(
      "settings",
      `Task progress ${completed}/${nextItems.length}`,
      nextState.title,
      completed === nextItems.length && nextItems.length > 0 ? "success" : "info"
    );
    this.broadcastUi({ type: "todo_updated", payload: nextState });
    return nextState;
  }

  async checkAndRecordTodoGate(): Promise<{ allowed: boolean; recentMutations: number }> {
    const todo = await this.getTodoList();
    if (todo.items.length > 0) {
      this.untrackedMutations = [];
      return { allowed: true, recentMutations: 0 };
    }

    const now = Date.now();
    const recent = this.untrackedMutations.filter((ts) => now - ts < TODO_GATE_WINDOW_MS);

    if (recent.length >= 2) {
      this.untrackedMutations = recent.slice(-10);
      return { allowed: false, recentMutations: recent.length };
    }

    this.untrackedMutations = [...recent, now].slice(-10);
    return { allowed: true, recentMutations: this.untrackedMutations.length };
  }

  private getSkillsConfig(): SkillsConfig {
    const raw = this.getSetting("skills_config");
    if (!raw) {
      return { enabled: false, autoDiscover: true, customPaths: [] };
    }
    try {
      const parsed = JSON.parse(raw) as Partial<SkillsConfig>;
      const customPaths = Array.isArray(parsed.customPaths)
        ? Array.from(
            new Set(
              parsed.customPaths
                .filter((p): p is string => typeof p === "string")
                .map((p) => p.trim())
                .filter(Boolean)
            )
          ).slice(0, MAX_SKILLS_CUSTOM_PATHS)
        : [];
      return {
        enabled: parsed.enabled === true,
        autoDiscover: parsed.autoDiscover !== false,
        customPaths
      };
    } catch {
      return { enabled: false, autoDiscover: true, customPaths: [] };
    }
  }

  private getSkillsIndex(): SkillsIndexState {
    const raw = this.getSetting("skills_index");
    if (!raw) {
      return { skills: [], scannedRoots: [], updatedAt: null };
    }
    try {
      const parsed = JSON.parse(raw) as Partial<SkillsIndexState>;
      const skills: SkillSummary[] = Array.isArray(parsed.skills)
        ? parsed.skills
            .slice(0, MAX_SKILLS_INDEXED)
            .filter((s): s is SkillSummary => Boolean(s && typeof s.name === "string" && typeof s.skillDir === "string"))
            .map((s) => ({
              name: s.name.trim(),
              description: typeof s.description === "string" ? s.description.trim().slice(0, 300) : "",
              source: typeof s.source === "string" ? s.source : "custom",
              rootPath: typeof s.rootPath === "string" ? s.rootPath : "",
              skillDir: s.skillDir,
              skillFile: typeof s.skillFile === "string" ? s.skillFile : `${s.skillDir}/SKILL.md`
            }))
        : [];
      const scannedRoots = Array.isArray(parsed.scannedRoots)
        ? parsed.scannedRoots.filter((r): r is string => typeof r === "string")
        : [];
      return {
        skills,
        scannedRoots,
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : null
      };
    } catch {
      return { skills: [], scannedRoots: [], updatedAt: null };
    }
  }

  async getSkillsState(): Promise<SkillsState> {
    return {
      config: this.getSkillsConfig(),
      index: this.getSkillsIndex()
    };
  }

  async updateSkillsConfig(patch: Partial<SkillsConfig>): Promise<SkillsState> {
    const cur = this.getSkillsConfig();
    const customPaths = Array.isArray(patch.customPaths)
      ? Array.from(
          new Set(
            patch.customPaths
              .filter((p): p is string => typeof p === "string")
              .map((p) => p.trim())
              .filter(Boolean)
          )
        ).slice(0, MAX_SKILLS_CUSTOM_PATHS)
      : cur.customPaths;

    const nextConfig: SkillsConfig = {
      enabled: typeof patch.enabled === "boolean" ? patch.enabled : cur.enabled,
      autoDiscover: typeof patch.autoDiscover === "boolean" ? patch.autoDiscover : cur.autoDiscover,
      customPaths
    };
    this.setSetting("skills_config", JSON.stringify(nextConfig));

    if (!nextConfig.enabled) {
      const emptyIndex: SkillsIndexState = { skills: [], scannedRoots: [], updatedAt: Date.now() };
      this.setSetting("skills_index", JSON.stringify(emptyIndex));
      const state: SkillsState = { config: nextConfig, index: emptyIndex };
      this.addActivity("settings", "Agent Skills disabled", "Cleared skill index", "info");
      this.broadcastUi({ type: "skills_updated", payload: state });
      return state;
    }

    if (this.getActiveClientSocket()) {
      return this.rescanSkills(false);
    }

    const state = await this.getSkillsState();
    this.broadcastUi({ type: "skills_updated", payload: state });
    return state;
  }

  async rescanSkills(strict = false): Promise<SkillsState> {
    const config = this.getSkillsConfig();
    if (!config.enabled) {
      const emptyIndex: SkillsIndexState = { skills: [], scannedRoots: [], updatedAt: Date.now() };
      this.setSetting("skills_index", JSON.stringify(emptyIndex));
      const state: SkillsState = { config, index: emptyIndex };
      this.broadcastUi({ type: "skills_updated", payload: state });
      return state;
    }

    if (!this.getActiveClientSocket()) {
      if (strict) {
        throw new Error("No local client daemon is connected.");
      }
      return this.getSkillsState();
    }

    const res = await this.dispatchToolToClient("scan_skills", {
      autoDiscover: config.autoDiscover,
      customPaths: config.customPaths
    });
    if (!res.ok) {
      if (strict) {
        throw new Error(res.error ?? "Failed to scan local Agent Skills");
      }
      this.addActivity("tool_call", "Skills scan failed", res.error ?? "Unknown error", "error");
      return this.getSkillsState();
    }

    const rawResult = (res.result && typeof res.result === "object" ? res.result : {}) as {
      skills?: unknown[];
      scannedRoots?: unknown[];
    };
    const skills: SkillSummary[] = Array.isArray(rawResult.skills)
      ? rawResult.skills
          .slice(0, MAX_SKILLS_INDEXED)
          .filter(
            (s): s is Record<string, unknown> =>
              Boolean(s && typeof s === "object" && typeof (s as Record<string, unknown>).name === "string" && typeof (s as Record<string, unknown>).skillDir === "string")
          )
          .map((s) => ({
            name: String(s.name).trim(),
            description: typeof s.description === "string" ? s.description.trim().slice(0, 300) : "",
            source: typeof s.source === "string" ? s.source : "custom",
            rootPath: typeof s.rootPath === "string" ? s.rootPath : "",
            skillDir: String(s.skillDir),
            skillFile: typeof s.skillFile === "string" ? s.skillFile : `${String(s.skillDir)}/SKILL.md`
          }))
      : [];
    const scannedRoots = Array.isArray(rawResult.scannedRoots)
      ? rawResult.scannedRoots.filter((r): r is string => typeof r === "string")
      : [];

    const nextIndex: SkillsIndexState = {
      skills,
      scannedRoots,
      updatedAt: Date.now()
    };
    this.setSetting("skills_index", JSON.stringify(nextIndex));
    const state: SkillsState = { config, index: nextIndex };
    this.broadcastUi({ type: "skills_updated", payload: state });
    this.addActivity(
      "settings",
      `Agent Skills indexed (${skills.length})`,
      scannedRoots.length > 0 ? scannedRoots.join(", ").slice(0, 160) : "No skill directories found",
      "info"
    );
    return state;
  }

  async readSkill(name: string, file?: string): Promise<unknown> {
    const config = this.getSkillsConfig();
    if (!config.enabled) {
      throw new Error(
        "Agent Skills support is disabled on this device. Enable it in the WebUI Workspaces tab or pass --skills to the client."
      );
    }

    const needle = name.trim();
    if (!needle) {
      throw new Error("Missing required parameter: name");
    }

    let index = this.getSkillsIndex();
    let matched =
      index.skills.find((s) => s.name === needle) ??
      index.skills.find((s) => s.name.toLowerCase() === needle.toLowerCase());

    if (!matched && index.updatedAt === null && this.getActiveClientSocket()) {
      const refreshed = await this.rescanSkills(false);
      index = refreshed.index;
      matched =
        index.skills.find((s) => s.name === needle) ??
        index.skills.find((s) => s.name.toLowerCase() === needle.toLowerCase());
    }

    if (!matched) {
      throw new Error(`Skill '${needle}' not found. Call list_skills to see available skills.`);
    }

    const relFile = typeof file === "string" && file.trim() ? file.trim() : "SKILL.md";
    const res = await this.dispatchToolToClient("read_skill", {
      name: matched.name,
      skillDir: matched.skillDir,
      file: relFile
    });
    if (!res.ok) {
      this.addActivity("tool_call", `Failed to read skill: ${matched.name}`, res.error ?? "Unknown error", "error");
      throw new Error(res.error ?? `Failed to read skill '${matched.name}'`);
    }
    this.addActivity("tool_call", `Read skill: ${matched.name}`, relFile, "info");
    return res.result;
  }

  private getUpstreamOverrides(): Record<string, UpstreamServerOverride> {
    const raw = this.getSetting("upstream_mcp_overrides");
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const out: Record<string, UpstreamServerOverride> = {};
      for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
        if (!val || typeof val !== "object") continue;
        const rec = val as Record<string, unknown>;
        const entry: UpstreamServerOverride = {};
        if (typeof rec.enabled === "boolean") entry.enabled = rec.enabled;
        if (typeof rec.requireApproval === "boolean") entry.requireApproval = rec.requireApproval;
        out[key] = entry;
      }
      return out;
    } catch {
      return {};
    }
  }

  private getRawUpstreamServers(): { servers: UpstreamServerSnapshot[]; updatedAt: number | null } {
    const raw = this.getSetting("upstream_mcp_servers");
    if (!raw) return { servers: [], updatedAt: null };
    try {
      const parsed = JSON.parse(raw) as {
        servers?: unknown[];
        updatedAt?: number | null;
      };
      const servers = Array.isArray(parsed.servers)
        ? this.normalizeUpstreamServers(parsed.servers)
        : [];
      return {
        servers,
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : null
      };
    } catch {
      return { servers: [], updatedAt: null };
    }
  }

  private normalizeUpstreamServers(rawServers: unknown[]): UpstreamServerSnapshot[] {
    let remainingTools = MAX_UPSTREAM_TOOLS_TOTAL;
    const result: UpstreamServerSnapshot[] = [];
    for (const item of rawServers.slice(0, MAX_UPSTREAM_SERVERS)) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const name = typeof rec.name === "string" ? rec.name.trim() : "";
      if (!name) continue;
      const transport: "stdio" | "http" = rec.transport === "http" ? "http" : "stdio";
      const enabled = rec.enabled !== false;
      const requireApproval = rec.requireApproval === true;
      const status = normalizeUpstreamStatus(rec.status);
      const error = typeof rec.error === "string" && rec.error.trim() ? rec.error.trim() : undefined;

      const tools: UpstreamToolSummary[] = [];
      if (Array.isArray(rec.tools) && remainingTools > 0) {
        for (const t of rec.tools) {
          if (remainingTools <= 0) break;
          if (!t || typeof t !== "object") continue;
          const tr = t as Record<string, unknown>;
          const toolName = typeof tr.name === "string" ? tr.name.trim() : "";
          const originalName =
            typeof tr.originalName === "string" && tr.originalName.trim()
              ? tr.originalName.trim()
              : toolName;
          if (!toolName || !originalName) continue;
          const description =
            typeof tr.description === "string" ? tr.description.trim().slice(0, 1000) : "";
          const inputSchema =
            tr.inputSchema && typeof tr.inputSchema === "object" && !Array.isArray(tr.inputSchema)
              ? (tr.inputSchema as Record<string, unknown>)
              : { type: "object", properties: {} };
          tools.push({ name: toolName, originalName, description, inputSchema });
          remainingTools -= 1;
        }
      }

      result.push({
        name,
        transport,
        enabled,
        requireApproval,
        status,
        ...(error ? { error } : {}),
        tools
      });
    }
    return result;
  }

  private mergeUpstreamState(
    rawServers: UpstreamServerSnapshot[],
    overrides: Record<string, UpstreamServerOverride>,
    updatedAt: number | null
  ): UpstreamMcpState {
    const merged = rawServers.map((srv) => {
      const ov = overrides[srv.name];
      const enabled = ov?.enabled !== undefined ? ov.enabled : srv.enabled;
      const requireApproval =
        ov?.requireApproval !== undefined ? ov.requireApproval : srv.requireApproval;
      return {
        ...srv,
        enabled,
        requireApproval,
        status: enabled ? srv.status : ("disabled" as UpstreamServerStatus)
      };
    });
    return { servers: merged, overrides, updatedAt };
  }

  private saveUpstreamServers(rawServers: unknown[]): UpstreamMcpState {
    const normalized = this.normalizeUpstreamServers(rawServers);
    const updatedAt = Date.now();
    this.setSetting(
      "upstream_mcp_servers",
      JSON.stringify({ servers: normalized, updatedAt })
    );
    return this.mergeUpstreamState(normalized, this.getUpstreamOverrides(), updatedAt);
  }

  private async getUpstreamMcpState(): Promise<UpstreamMcpState> {
    const raw = this.getRawUpstreamServers();
    return this.mergeUpstreamState(raw.servers, this.getUpstreamOverrides(), raw.updatedAt);
  }

  async getUpstreamMcpStateJson(): Promise<string> {
    return JSON.stringify(await this.getUpstreamMcpState());
  }

  async updateUpstreamOverrideJson(
    serverName: string,
    patch: UpstreamServerOverride
  ): Promise<string> {
    const needle = serverName.trim();
    if (!needle) {
      throw new Error("Server name is required");
    }
    const overrides = this.getUpstreamOverrides();
    const cur = overrides[needle] ?? {};
    const next: UpstreamServerOverride = { ...cur };
    if (typeof patch.enabled === "boolean") next.enabled = patch.enabled;
    if (typeof patch.requireApproval === "boolean") next.requireApproval = patch.requireApproval;
    overrides[needle] = next;
    this.setSetting("upstream_mcp_overrides", JSON.stringify(overrides));
    const state = await this.getUpstreamMcpState();
    this.broadcastUi({ type: "upstream_updated", payload: state });
    this.addActivity(
      "settings",
      `Upstream MCP updated: ${needle}`,
      `enabled=${String(next.enabled ?? "default")}, requireApproval=${String(next.requireApproval ?? "default")}`,
      "info"
    );
    return JSON.stringify(state);
  }

  async refreshUpstreamMcpJson(strict = false): Promise<string> {
    if (!this.getActiveClientSocket()) {
      if (strict) {
        throw new Error("No local client daemon is connected.");
      }
      return JSON.stringify(await this.getUpstreamMcpState());
    }
    const res = await this.dispatchToolToClient("refresh_upstream_mcp", {});
    if (!res.ok) {
      if (strict) {
        throw new Error(res.error ?? "Failed to refresh upstream MCP servers");
      }
      this.addActivity("tool_call", "Upstream MCP refresh failed", res.error ?? "Unknown error", "error");
      return JSON.stringify(await this.getUpstreamMcpState());
    }
    const rawResult = (res.result && typeof res.result === "object" ? res.result : {}) as {
      servers?: unknown[];
    };
    const state = this.saveUpstreamServers(Array.isArray(rawResult.servers) ? rawResult.servers : []);
    this.broadcastUi({ type: "upstream_updated", payload: state });
    const totalTools = state.servers
      .filter((s) => s.enabled)
      .reduce((sum, s) => sum + s.tools.length, 0);
    this.addActivity(
      "settings",
      `Upstream MCP refreshed (${totalTools} tools)`,
      `${state.servers.length} mounted server(s)`,
      "info"
    );
    return JSON.stringify(state);
  }

  async callUpstreamTool(
    serverName: string,
    originalToolName: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    const res = await this.dispatchToolToClient("call_upstream_tool", {
      server: serverName,
      tool: originalToolName,
      arguments: args
    });
    if (!res.ok) {
      this.addActivity(
        "tool_call",
        `Upstream tool failed: ${serverName}__${originalToolName}`,
        res.error ?? "Unknown error",
        "error"
      );
      throw new Error(res.error ?? `Upstream tool '${serverName}__${originalToolName}' failed`);
    }
    this.addActivity(
      "tool_call",
      `Executed MCP ${serverName}__${originalToolName}`,
      JSON.stringify(args).slice(0, 160),
      "info"
    );
    return res.result;
  }

  async approveAndCallUpstreamTool(
    approvalId: string,
    serverName: string,
    originalToolName: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    const existing = await this.getCommandById(approvalId);
    if (!existing) {
      throw new Error(`Approval ID '${approvalId}' not found`);
    }
    if (existing.status !== "pending_approval") {
      throw new Error(`Approval ID '${approvalId}' is not pending (status: ${existing.status})`);
    }

    this.ctx.storage.sql.exec(
      "UPDATE commands SET status = 'user_approved', resolved_at = ? WHERE id = ?",
      Date.now(),
      approvalId
    );
    if (this.countsCache) {
      this.countsCache.pendingApprovalCount = Math.max(0, this.countsCache.pendingApprovalCount - 1);
    }

    try {
      const res = await this.dispatchToolToClient("call_upstream_tool", {
        server: serverName,
        tool: originalToolName,
        arguments: args
      });
      if (!res.ok) {
        const errMsg = res.error ?? `Upstream tool '${serverName}__${originalToolName}' failed`;
        const resolvedAt = Date.now();
        const stderrText = truncateOutput(errMsg);
        this.ctx.storage.sql.exec(
          "UPDATE commands SET status = 'failed', exit_code = 1, stderr = ?, resolved_at = ? WHERE id = ?",
          stderrText,
          resolvedAt,
          approvalId
        );
        const failed: CommandRecord = {
          ...existing,
          status: "failed",
          exitCode: 1,
          stderr: stderrText,
          resolvedAt
        };
        this.broadcastUi({ type: "command_updated", payload: failed });
        this.broadcastUi({ type: "status_changed", payload: await this.getStatus() });
        this.addActivity("tool_call", `Upstream tool failed: ${serverName}__${originalToolName}`, errMsg, "error");
        throw new Error(errMsg);
      }

      const resolvedAt = Date.now();
      const stdoutText = truncateOutput(JSON.stringify(res.result ?? {}));
      this.ctx.storage.sql.exec(
        "UPDATE commands SET status = 'user_approved', exit_code = 0, stdout = ?, resolved_at = ? WHERE id = ?",
        stdoutText,
        resolvedAt,
        approvalId
      );
      const updated: CommandRecord = {
        ...existing,
        status: "user_approved",
        exitCode: 0,
        stdout: stdoutText,
        resolvedAt
      };
      this.broadcastUi({ type: "command_updated", payload: updated });
      this.broadcastUi({ type: "status_changed", payload: await this.getStatus() });
      this.addActivity("tool_call", `Approved MCP ${serverName}__${originalToolName}`, existing.cwd, "success");
      return res.result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const resolvedAt = Date.now();
      const stderrText = truncateOutput(msg);
      this.ctx.storage.sql.exec(
        "UPDATE commands SET status = 'failed', exit_code = 1, stderr = ?, resolved_at = ? WHERE id = ?",
        stderrText,
        resolvedAt,
        approvalId
      );
      const failed: CommandRecord = {
        ...existing,
        status: "failed",
        exitCode: 1,
        stderr: stderrText,
        resolvedAt
      };
      this.broadcastUi({ type: "command_updated", payload: failed });
      this.broadcastUi({ type: "status_changed", payload: await this.getStatus() });
      throw err;
    }
  }

  async disconnectAllSockets(): Promise<void> {
    for (const ws of [...this.ctx.getWebSockets("client"), ...this.ctx.getWebSockets("ui")]) {
      try {
        ws.close(1000, "Device removed");
      } catch {
        // ignore
      }
    }
  }

  private getCounts(): {
    diffCount: number;
    commandCount: number;
    pendingApprovalCount: number;
  } {
    if (this.countsCache === null) {
      const diffCount = this.ctx.storage.sql
        .exec<{ c: number }>("SELECT COUNT(*) AS c FROM diffs")
        .one().c;
      const commandCount = this.ctx.storage.sql
        .exec<{ c: number }>("SELECT COUNT(*) AS c FROM commands")
        .one().c;
      const pendingApprovalCount = this.ctx.storage.sql
        .exec<{ c: number }>("SELECT COUNT(*) AS c FROM commands WHERE status = 'pending_approval'")
        .one().c;
      this.countsCache = { diffCount, commandCount, pendingApprovalCount };
    }
    return this.countsCache;
  }

  async getStatus(deviceIdOverride?: string): Promise<SystemStatus> {
    const deviceId = this.getResolvedDeviceId(deviceIdOverride);
    const client = this.getActiveClientInfo();
    const executionMode = (this.getSetting("executionMode") === "bypass" ? "bypass" : "auto") as ExecutionMode;
    const workspaces = await this.listWorkspaces();
    const wsCount = workspaces.length;
    const enabledWsCount = workspaces.filter((w) => w.enabled).length;
    const { diffCount, commandCount, pendingApprovalCount } = this.getCounts();

    return {
      deviceId,
      mcpPath: `/mcp/${deviceId}`,
      online: client !== null,
      client,
      executionMode,
      workspaceCount: wsCount,
      enabledWorkspaceCount: enabledWsCount,
      pendingApprovalCount,
      diffCount,
      commandCount
    };
  }

  async listWorkspaces(): Promise<Workspace[]> {
    if (this.workspacesCache !== null) {
      return this.workspacesCache;
    }
    const rows = this.ctx.storage.sql
      .exec<WorkspaceRow>("SELECT * FROM workspaces ORDER BY created_at ASC")
      .toArray();
    this.workspacesCache = rows.map(mapWorkspaceRow);
    return this.workspacesCache;
  }

  async addWorkspace(input: { name: string; path: string; description?: string }): Promise<Workspace> {
    const id = crypto.randomUUID();
    const cleanPath = input.path.trim().replace(/\/+$/, "") || "/";
    const cleanName = input.name.trim() || cleanPath.split("/").filter(Boolean).pop() || "workspace";
    const description = (input.description ?? "").trim();
    const now = Date.now();

    this.ctx.storage.sql.exec(
      `INSERT INTO workspaces (id, name, path, description, enabled, created_at)
       VALUES (?, ?, ?, ?, 1, ?)`,
      id,
      cleanName,
      cleanPath,
      description,
      now
    );
    this.workspacesCache = null;

    const row = this.ctx.storage.sql.exec<WorkspaceRow>("SELECT * FROM workspaces WHERE id = ?", id).one();
    let workspace = mapWorkspaceRow(row);

    // Best-effort live verification if client is online
    if (this.getActiveClientSocket()) {
      try {
        workspace = await this.verifyWorkspace(id);
      } catch {
        // ignore verification failure
      }
    }

    this.addActivity("workspace", `Workspace added: ${workspace.name}`, workspace.path, "info");
    this.broadcastUi({ type: "workspace_updated", payload: await this.listWorkspaces() });
    this.broadcastUi({ type: "status_changed", payload: await this.getStatus() });
    return workspace;
  }

  async updateWorkspace(
    id: string,
    patch: { name?: string; path?: string; description?: string; enabled?: boolean }
  ): Promise<Workspace | null> {
    const existingRows = this.ctx.storage.sql
      .exec<WorkspaceRow>("SELECT * FROM workspaces WHERE id = ?", id)
      .toArray();
    const existing = existingRows[0];
    if (!existing) {
      return null;
    }

    const name = patch.name !== undefined ? patch.name.trim() : existing.name;
    const path = patch.path !== undefined ? patch.path.trim().replace(/\/+$/, "") || "/" : existing.path;
    const description = patch.description !== undefined ? patch.description.trim() : existing.description;
    const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled;

    this.ctx.storage.sql.exec(
      "UPDATE workspaces SET name = ?, path = ?, description = ?, enabled = ? WHERE id = ?",
      name,
      path,
      description,
      enabled,
      id
    );
    this.workspacesCache = null;

    const updated = mapWorkspaceRow(
      this.ctx.storage.sql.exec<WorkspaceRow>("SELECT * FROM workspaces WHERE id = ?", id).one()
    );
    this.broadcastUi({ type: "workspace_updated", payload: await this.listWorkspaces() });
    this.broadcastUi({ type: "status_changed", payload: await this.getStatus() });
    return updated;
  }

  async deleteWorkspace(id: string): Promise<boolean> {
    const existing = this.ctx.storage.sql
      .exec<WorkspaceRow>("SELECT * FROM workspaces WHERE id = ?", id)
      .toArray()[0];
    if (!existing) {
      return false;
    }
    this.ctx.storage.sql.exec("DELETE FROM workspaces WHERE id = ?", id);
    this.workspacesCache = null;
    this.addActivity("workspace", `Workspace removed: ${existing.name}`, existing.path, "warning");
    this.broadcastUi({ type: "workspace_updated", payload: await this.listWorkspaces() });
    this.broadcastUi({ type: "status_changed", payload: await this.getStatus() });
    return true;
  }

  async verifyWorkspace(id: string): Promise<Workspace> {
    const existing = this.ctx.storage.sql
      .exec<WorkspaceRow>("SELECT * FROM workspaces WHERE id = ?", id)
      .toArray()[0];
    if (!existing) {
      throw new Error("Workspace not found");
    }

    const response = await this.dispatchToolToClient("verify_workspace", { path: existing.path });
    const data = (response.result ?? {}) as { exists?: boolean; gitBranch?: string | null };
    const now = Date.now();
    this.ctx.storage.sql.exec(
      "UPDATE workspaces SET last_verified_at = ?, exists_on_client = ?, git_branch = ? WHERE id = ?",
      now,
      data.exists ? 1 : 0,
      data.gitBranch ?? null,
      id
    );
    this.workspacesCache = null;
    const updated = mapWorkspaceRow(
      this.ctx.storage.sql.exec<WorkspaceRow>("SELECT * FROM workspaces WHERE id = ?", id).one()
    );
    this.broadcastUi({ type: "workspace_updated", payload: await this.listWorkspaces() });
    return updated;
  }

  async listDiffs(limit = 100): Promise<DiffRecord[]> {
    const safeLimit = Math.max(1, Math.min(500, limit));
    const rows = this.ctx.storage.sql
      .exec<DiffRow>(
        `SELECT id, workspace_id, workspace_name, file_path, operation, diff_text, additions, deletions, summary, created_at, can_revert, reverted_at
         FROM diffs
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
        safeLimit
      )
      .toArray();
    return rows.map(mapDiffRow);
  }

  private pruneDiffSnapshots(filePath: string): string[] {
    const expiredIds: string[] = [];
    const perFileExpired = this.ctx.storage.sql
      .exec<{ id: string }>(
        `SELECT id FROM diffs
         WHERE file_path = ? AND can_revert = 1
         ORDER BY created_at DESC, rowid DESC
         LIMIT 20 OFFSET ?`,
        filePath,
        MAX_SNAPSHOTS_PER_FILE
      )
      .toArray();
    for (const row of perFileExpired) {
      this.ctx.storage.sql.exec(
        "UPDATE diffs SET before_content = NULL, can_revert = 0 WHERE id = ?",
        row.id
      );
      expiredIds.push(row.id);
    }
    if (this.activeRevertSnapshotCount !== null && perFileExpired.length > 0) {
      this.activeRevertSnapshotCount = Math.max(
        0,
        this.activeRevertSnapshotCount - perFileExpired.length
      );
    }

    if (this.activeRevertSnapshotCount === null) {
      this.activeRevertSnapshotCount = this.ctx.storage.sql
        .exec<{ c: number }>("SELECT COUNT(*) AS c FROM diffs WHERE can_revert = 1")
        .one().c;
    }

    if (this.activeRevertSnapshotCount > MAX_SNAPSHOTS_PER_DEVICE) {
      const perDeviceExpired = this.ctx.storage.sql
        .exec<{ id: string }>(
          `SELECT id FROM diffs
           WHERE can_revert = 1
           ORDER BY created_at DESC, rowid DESC
           LIMIT 20 OFFSET ?`,
          MAX_SNAPSHOTS_PER_DEVICE
        )
        .toArray();
      for (const row of perDeviceExpired) {
        this.ctx.storage.sql.exec(
          "UPDATE diffs SET before_content = NULL, can_revert = 0 WHERE id = ?",
          row.id
        );
        expiredIds.push(row.id);
      }
      this.activeRevertSnapshotCount = Math.max(
        0,
        this.activeRevertSnapshotCount - perDeviceExpired.length
      );
    }

    return expiredIds;
  }

  private pruneOldDiffs(): void {
    this.diffInsertsSincePrune += 1;
    if (this.diffInsertsSincePrune < PRUNE_BATCH_INTERVAL) {
      return;
    }
    this.diffInsertsSincePrune = 0;
    const cutoffRows = this.ctx.storage.sql
      .exec<{ created_at: number }>(
        "SELECT created_at FROM diffs ORDER BY created_at DESC LIMIT 1 OFFSET ?",
        MAX_DIFF_HISTORY - 1
      )
      .toArray();
    const cutoff = cutoffRows[0]?.created_at;
    if (cutoff !== undefined) {
      this.ctx.storage.sql.exec("DELETE FROM diffs WHERE created_at < ?", cutoff);
      this.countsCache = null;
      this.activeRevertSnapshotCount = null;
    }
  }

  private pruneOldCommands(): void {
    this.commandInsertsSincePrune += 1;
    if (this.commandInsertsSincePrune < PRUNE_BATCH_INTERVAL) {
      return;
    }
    this.commandInsertsSincePrune = 0;
    const cutoffRows = this.ctx.storage.sql
      .exec<{ created_at: number }>(
        "SELECT created_at FROM commands ORDER BY created_at DESC LIMIT 1 OFFSET ?",
        MAX_COMMAND_HISTORY - 1
      )
      .toArray();
    const cutoff = cutoffRows[0]?.created_at;
    if (cutoff !== undefined) {
      this.ctx.storage.sql.exec(
        "DELETE FROM commands WHERE created_at < ? AND status != 'pending_approval'",
        cutoff
      );
      this.countsCache = null;
    }
  }

  async listCommands(limit = 100): Promise<CommandRecord[]> {
    const safeLimit = Math.max(1, Math.min(500, limit));
    const rows = this.ctx.storage.sql
      .exec<CommandRow>("SELECT * FROM commands ORDER BY created_at DESC LIMIT ?", safeLimit)
      .toArray();
    return rows.map(mapCommandRow);
  }

  async getCommandById(id: string): Promise<CommandRecord | null> {
    const rows = this.ctx.storage.sql
      .exec<CommandRow>("SELECT * FROM commands WHERE id = ?", id)
      .toArray();
    return rows[0] ? mapCommandRow(rows[0]) : null;
  }

  async listActivities(limit = 100): Promise<ActivityRecord[]> {
    const safeLimit = Math.max(1, Math.min(MAX_ACTIVITY_ITEMS, limit));
    return this.activitiesBuffer.slice(0, safeLimit);
  }

  private async ensureClientSocketAlive(ws: WebSocket): Promise<void> {
    if (Date.now() - this.lastClientActivityAt < LIVENESS_PROBE_IDLE_MS) {
      return;
    }
    if (this.inFlightProbe) {
      return this.inFlightProbe;
    }

    const probe = (async () => {
      const probeId = crypto.randomUUID();
      try {
        await new Promise<ToolResponsePayload>((resolve, reject) => {
          const timer = setTimeout(() => {
            this.pendingCalls.delete(probeId);
            reject(new Error("liveness probe timeout"));
          }, LIVENESS_PROBE_TIMEOUT_MS);

          this.pendingCalls.set(probeId, { resolve, reject, timer });
          try {
            ws.send(
              JSON.stringify({
                type: "tool_request",
                requestId: probeId,
                tool: "__ping",
                args: {},
                workspaces: [],
                commandTimeoutMs: LIVENESS_PROBE_TIMEOUT_MS
              } satisfies ToolRequestPayload)
            );
          } catch (err) {
            clearTimeout(timer);
            this.pendingCalls.delete(probeId);
            reject(err instanceof Error ? err : new Error("Failed to send liveness probe"));
          }
        });
      } catch {
        this.lastClientActivityAt = 0;
        try {
          ws.close(1011, "Client liveness probe timed out");
        } catch {
          // ignore
        }
        const remaining = this.ctx.getWebSockets("client").filter((s) => s !== ws);
        if (remaining.length === 0) {
          const deviceId = this.getResolvedDeviceId();
          const registry = this.env.REGISTRY_HUB.getByName("global");
          await registry.markDeviceOffline(deviceId);
          this.broadcastUi({ type: "status_changed", payload: await this.getStatus(deviceId) });
        }
        throw new Error(
          "Local client connection was stale or unresponsive (liveness probe timed out after 4s) and has been reset. Wait a moment for the client to reconnect and retry."
        );
      }
    })();

    this.inFlightProbe = probe;
    try {
      await probe;
    } finally {
      this.inFlightProbe = null;
    }
  }

  private async dispatchToolToClient(
    tool: string,
    args: Record<string, unknown>
  ): Promise<ToolResponsePayload> {
    const initialWs = this.getActiveClientSocket();
    if (!initialWs) {
      throw new Error(
        "No local client daemon is connected. Start packages/client on your machine to connect via WebSocket."
      );
    }

    await this.ensureClientSocketAlive(initialWs);

    const ws = this.getActiveClientSocket();
    if (!ws) {
      throw new Error(
        "No local client daemon is connected. Start packages/client on your machine to connect via WebSocket."
      );
    }

    const requestId = crypto.randomUUID();
    const workspaces = await this.listWorkspaces();
    const commandTimeoutMs = Number(this.getSetting("commandTimeoutMs") ?? "60000") || 60000;

    const payload: ToolRequestPayload = {
      type: "tool_request",
      requestId,
      tool,
      args,
      workspaces,
      commandTimeoutMs
    };

    const timeoutMs = Math.max(30_000, commandTimeoutMs + 15_000);

    return new Promise<ToolResponsePayload>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCalls.delete(requestId);
        reject(new Error(`Tool '${tool}' timed out after ${timeoutMs}ms waiting for local client`));
      }, timeoutMs);

      this.pendingCalls.set(requestId, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pendingCalls.delete(requestId);
        reject(err instanceof Error ? err : new Error("Failed to send message to client WebSocket"));
      }
    });
  }

  async executeRemoteTool(tool: string, args: Record<string, unknown>): Promise<unknown> {
    const res = await this.dispatchToolToClient(tool, args);
    if (!res.ok) {
      this.addActivity("tool_call", `Tool failed: ${tool}`, res.error ?? "Unknown error", "error");
      throw new Error(res.error ?? `Tool '${tool}' failed on local client`);
    }

    if (res.diff) {
      const existedBefore = res.diff.existedBefore ?? (res.diff.operation !== "create");
      const rawBefore =
        existedBefore && typeof res.diff.beforeContent === "string" ? res.diff.beforeContent : null;
      const beforeContent =
        rawBefore !== null && new TextEncoder().encode(rawBefore).length <= MAX_SNAPSHOT_BYTES
          ? rawBefore
          : null;
      const canRevert = !existedBefore || beforeContent !== null;

      const diffRecord: DiffRecord = {
        id: crypto.randomUUID(),
        workspaceId: res.diff.workspaceId,
        workspaceName: res.diff.workspaceName,
        filePath: res.diff.filePath,
        operation: res.diff.operation,
        diffText: res.diff.diffText,
        additions: res.diff.additions,
        deletions: res.diff.deletions,
        summary: res.diff.summary,
        createdAt: Date.now(),
        canRevert,
        revertedAt: null
      };
      this.ctx.storage.sql.exec(
        `INSERT INTO diffs (id, workspace_id, workspace_name, file_path, operation, diff_text, additions, deletions, summary, created_at, before_content, existed_before, can_revert, reverted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        diffRecord.id,
        diffRecord.workspaceId,
        diffRecord.workspaceName,
        diffRecord.filePath,
        diffRecord.operation,
        diffRecord.diffText,
        diffRecord.additions,
        diffRecord.deletions,
        diffRecord.summary,
        diffRecord.createdAt,
        beforeContent,
        existedBefore ? 1 : 0,
        canRevert ? 1 : 0,
        null
      );
      if (this.countsCache) {
        this.countsCache.diffCount += 1;
      }
      if (canRevert && this.activeRevertSnapshotCount !== null) {
        this.activeRevertSnapshotCount += 1;
      }
      const expiredIds = canRevert ? this.pruneDiffSnapshots(diffRecord.filePath) : [];
      this.pruneOldDiffs();
      this.broadcastUi({ type: "diff_created", payload: diffRecord });
      if (expiredIds.length > 0) {
        this.broadcastUi({ type: "diffs_snapshots_expired", payload: { ids: expiredIds } });
      }
      this.broadcastUi({ type: "status_changed", payload: await this.getStatus() });
      this.addActivity(
        "diff",
        `${diffRecord.operation.toUpperCase()} ${diffRecord.filePath}`,
        `+${diffRecord.additions} / -${diffRecord.deletions} lines`,
        "success"
      );
    } else if (tool !== "list_workspaces" && tool !== "get_system_info") {
      this.addActivity("tool_call", `Executed ${tool}`, JSON.stringify(args).slice(0, 160), "info");
    }

    return res.result;
  }

  async revertDiff(
    diffId: string
  ): Promise<{ ok: true; revertedDiffId: string; diffs: DiffRecord[] }> {
    const rows = this.ctx.storage.sql
      .exec<DiffSnapshotRow>(
        `SELECT id, workspace_id, workspace_name, file_path, operation, diff_text, additions, deletions, summary, created_at, before_content, existed_before, can_revert, reverted_at
         FROM diffs
         WHERE id = ?`,
        diffId
      )
      .toArray();
    const row = rows[0];
    if (!row) {
      throw new Error("Diff record not found");
    }
    if (row.can_revert !== 1) {
      throw new Error(
        "Rollback snapshot is no longer available (expired by per-file limit or file exceeded 256 KB)"
      );
    }

    const wsArgs = row.workspace_id ? { workspace: row.workspace_id } : {};
    if (row.existed_before === 0 || row.operation === "create") {
      await this.executeRemoteTool("delete_file", { path: row.file_path, ...wsArgs });
    } else {
      if (row.before_content === null) {
        throw new Error("Rollback snapshot content is missing");
      }
      await this.executeRemoteTool("write_file", {
        path: row.file_path,
        content: row.before_content,
        ...wsArgs
      });
    }

    this.ctx.storage.sql.exec(
      "UPDATE diffs SET reverted_at = ?, before_content = NULL, can_revert = 0 WHERE id = ?",
      Date.now(),
      diffId
    );
    if (this.activeRevertSnapshotCount !== null) {
      this.activeRevertSnapshotCount = Math.max(0, this.activeRevertSnapshotCount - 1);
    }
    this.addActivity("diff", `Reverted ${row.file_path}`, `Rolled back ${row.operation} (${diffId.slice(0, 8)})`, "warning");
    const diffs = await this.listDiffs(100);
    this.broadcastUi({ type: "diffs_updated", payload: diffs });
    this.broadcastUi({ type: "status_changed", payload: await this.getStatus() });
    return { ok: true, revertedDiffId: diffId, diffs };
  }

  async createPendingCommand(input: {
    workspaceId: string | null;
    workspaceName: string | null;
    command: string;
    cwd: string;
    mode: ExecutionMode;
    modelRisk: RiskLevel;
    effectiveRisk: RiskLevel;
    riskReason: string;
  }): Promise<CommandRecord> {
    const record: CommandRecord = {
      id: crypto.randomUUID(),
      workspaceId: input.workspaceId,
      workspaceName: input.workspaceName,
      command: input.command,
      cwd: input.cwd,
      mode: input.mode,
      modelRisk: input.modelRisk,
      effectiveRisk: input.effectiveRisk,
      riskReason: input.riskReason,
      status: "pending_approval",
      exitCode: null,
      stdout: "",
      stderr: "",
      durationMs: null,
      createdAt: Date.now(),
      resolvedAt: null
    };

    this.ctx.storage.sql.exec(
      `INSERT INTO commands (
        id, workspace_id, workspace_name, command, cwd, mode,
        model_risk, effective_risk, risk_reason, status,
        exit_code, stdout, stderr, duration_ms, created_at, resolved_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, '', '', NULL, ?, NULL)`,
      record.id,
      record.workspaceId,
      record.workspaceName,
      record.command,
      record.cwd,
      record.mode,
      record.modelRisk,
      record.effectiveRisk,
      record.riskReason,
      record.status,
      record.createdAt
    );

    if (this.countsCache) {
      this.countsCache.commandCount += 1;
      this.countsCache.pendingApprovalCount += 1;
    }
    this.pruneOldCommands();
    this.broadcastUi({ type: "command_updated", payload: record });
    this.broadcastUi({ type: "status_changed", payload: await this.getStatus() });
    this.addActivity(
      "approval",
      `Approval required (${record.effectiveRisk})`,
      `${record.command} — ${record.riskReason}`,
      "warning"
    );
    return record;
  }

  async runAndRecordCommand(input: {
    existingId?: string;
    workspaceId: string | null;
    workspaceName: string | null;
    command: string;
    cwd: string;
    mode: ExecutionMode;
    modelRisk: RiskLevel;
    effectiveRisk: RiskLevel;
    riskReason: string;
    approvalStatus: "auto_approved" | "user_approved" | "bypassed";
  }): Promise<CommandRecord> {
    const id = input.existingId ?? crypto.randomUUID();
    const now = Date.now();

    if (input.existingId) {
      this.ctx.storage.sql.exec(
        "UPDATE commands SET status = ?, resolved_at = ? WHERE id = ?",
        input.approvalStatus,
        now,
        id
      );
      if (this.countsCache) {
        this.countsCache.pendingApprovalCount = Math.max(0, this.countsCache.pendingApprovalCount - 1);
      }
    }

    let exitCode: number | null = null;
    let stdout = "";
    let stderr = "";
    let durationMs = 0;
    let finalStatus: CommandStatus = input.approvalStatus;

    try {
      const res = await this.dispatchToolToClient("run_command", {
        command: input.command,
        cwd: input.cwd
      });
      if (!res.ok) {
        finalStatus = "failed";
        stderr = truncateOutput(res.error ?? "Command dispatch failed");
        exitCode = 1;
      } else if (res.commandResult) {
        exitCode = res.commandResult.exitCode;
        stdout = truncateOutput(res.commandResult.stdout);
        stderr = truncateOutput(res.commandResult.stderr);
        durationMs = res.commandResult.durationMs;
        finalStatus = exitCode === 0 ? input.approvalStatus : "failed";
      }
    } catch (err) {
      finalStatus = "failed";
      stderr = truncateOutput(err instanceof Error ? err.message : String(err));
      exitCode = 1;
    }

    const resolvedAt = Date.now();
    let record: CommandRecord;
    if (input.existingId) {
      this.ctx.storage.sql.exec(
        `UPDATE commands
         SET status = ?, exit_code = ?, stdout = ?, stderr = ?, duration_ms = ?, resolved_at = ?
         WHERE id = ?`,
        finalStatus,
        exitCode,
        stdout,
        stderr,
        durationMs,
        resolvedAt,
        id
      );
      record = mapCommandRow(
        this.ctx.storage.sql.exec<CommandRow>("SELECT * FROM commands WHERE id = ?", id).one()
      );
    } else {
      this.ctx.storage.sql.exec(
        `INSERT INTO commands (
          id, workspace_id, workspace_name, command, cwd, mode,
          model_risk, effective_risk, risk_reason, status,
          exit_code, stdout, stderr, duration_ms, created_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.workspaceId,
        input.workspaceName,
        input.command,
        input.cwd,
        input.mode,
        input.modelRisk,
        input.effectiveRisk,
        input.riskReason,
        finalStatus,
        exitCode,
        stdout,
        stderr,
        durationMs,
        now,
        resolvedAt
      );
      if (this.countsCache) {
        this.countsCache.commandCount += 1;
      }
      this.pruneOldCommands();
      record = {
        id,
        workspaceId: input.workspaceId,
        workspaceName: input.workspaceName,
        command: input.command,
        cwd: input.cwd,
        mode: input.mode,
        modelRisk: input.modelRisk,
        effectiveRisk: input.effectiveRisk,
        riskReason: input.riskReason,
        status: finalStatus,
        exitCode,
        stdout,
        stderr,
        durationMs,
        createdAt: now,
        resolvedAt
      };
    }

    this.broadcastUi({ type: "command_updated", payload: record });
    this.broadcastUi({ type: "status_changed", payload: await this.getStatus() });
    this.addActivity(
      "command",
      `Command ${finalStatus} (exit ${exitCode ?? "?"})`,
      `${record.command} @ ${record.cwd}`,
      exitCode === 0 ? "success" : "error"
    );
    return record;
  }

  async resolvePendingCommand(
    id: string,
    decision: "allow" | "reject",
    reason?: string
  ): Promise<CommandRecord | null> {
    const existing = await this.getCommandById(id);
    if (!existing) {
      return null;
    }
    if (existing.status !== "pending_approval") {
      return existing;
    }

    if (decision === "reject") {
      const now = Date.now();
      const stderrText = reason ? `Rejected by user: ${reason}` : "Rejected by user";
      this.ctx.storage.sql.exec(
        "UPDATE commands SET status = 'rejected', stderr = ?, resolved_at = ? WHERE id = ?",
        stderrText,
        now,
        id
      );
      if (this.countsCache) {
        this.countsCache.pendingApprovalCount = Math.max(0, this.countsCache.pendingApprovalCount - 1);
      }
      const updated: CommandRecord = {
        ...existing,
        status: "rejected",
        stderr: stderrText,
        resolvedAt: now
      };
      this.broadcastUi({ type: "command_updated", payload: updated });
      this.broadcastUi({ type: "status_changed", payload: await this.getStatus() });
      this.addActivity("approval", "Command rejected", existing.command, "warning");
      return updated;
    }

    return this.runAndRecordCommand({
      existingId: existing.id,
      workspaceId: existing.workspaceId,
      workspaceName: existing.workspaceName,
      command: existing.command,
      cwd: existing.cwd,
      mode: existing.mode,
      modelRisk: existing.modelRisk,
      effectiveRisk: existing.effectiveRisk,
      riskReason: existing.riskReason,
      approvalStatus: "user_approved"
    });
  }

  async startApprovedBackgroundCommand(approvalId: string): Promise<unknown> {
    const existing = await this.getCommandById(approvalId);
    if (!existing) {
      throw new Error(`Approval ID '${approvalId}' not found`);
    }
    if (existing.status !== "pending_approval") {
      throw new Error(`Approval ID '${approvalId}' is not pending (status: ${existing.status})`);
    }

    const now = Date.now();
    this.ctx.storage.sql.exec(
      "UPDATE commands SET status = 'user_approved', resolved_at = ? WHERE id = ?",
      now,
      approvalId
    );
    if (this.countsCache) {
      this.countsCache.pendingApprovalCount = Math.max(0, this.countsCache.pendingApprovalCount - 1);
    }

    try {
      const res = await this.dispatchToolToClient("start_background_command", {
        command: existing.command,
        cwd: existing.cwd
      });
      if (!res.ok) {
        const errMsg = res.error ?? "Failed to start background command";
        const resolvedAt = Date.now();
        const stderrText = truncateOutput(errMsg);
        this.ctx.storage.sql.exec(
          "UPDATE commands SET status = 'failed', exit_code = 1, stderr = ?, resolved_at = ? WHERE id = ?",
          stderrText,
          resolvedAt,
          approvalId
        );
        const failed: CommandRecord = {
          ...existing,
          status: "failed",
          exitCode: 1,
          stderr: stderrText,
          resolvedAt
        };
        this.broadcastUi({ type: "command_updated", payload: failed });
        this.broadcastUi({ type: "status_changed", payload: await this.getStatus() });
        this.addActivity("command", "Background command failed", `${existing.command} @ ${existing.cwd}`, "error");
        throw new Error(errMsg);
      }

      const summary = JSON.stringify(res.result ?? {});
      const resolvedAt = Date.now();
      const stdoutText = truncateOutput(summary);
      this.ctx.storage.sql.exec(
        "UPDATE commands SET status = 'user_approved', exit_code = 0, stdout = ?, resolved_at = ? WHERE id = ?",
        stdoutText,
        resolvedAt,
        approvalId
      );
      const updated: CommandRecord = {
        ...existing,
        status: "user_approved",
        exitCode: 0,
        stdout: stdoutText,
        resolvedAt
      };
      this.broadcastUi({ type: "command_updated", payload: updated });
      this.broadcastUi({ type: "status_changed", payload: await this.getStatus() });
      this.addActivity("command", "Background command started", `${existing.command} @ ${existing.cwd}`, "success");
      return res.result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const resolvedAt = Date.now();
      const stderrText = truncateOutput(msg);
      this.ctx.storage.sql.exec(
        "UPDATE commands SET status = 'failed', exit_code = 1, stderr = ?, resolved_at = ? WHERE id = ?",
        stderrText,
        resolvedAt,
        approvalId
      );
      const failed: CommandRecord = {
        ...existing,
        status: "failed",
        exitCode: 1,
        stderr: stderrText,
        resolvedAt
      };
      this.broadcastUi({ type: "command_updated", payload: failed });
      this.broadcastUi({ type: "status_changed", payload: await this.getStatus() });
      throw err;
    }
  }
}
