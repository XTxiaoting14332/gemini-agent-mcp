import { DurableObject } from "cloudflare:workers";
import type {
  DeviceAccessMode,
  DeviceRoutingRule,
  DeviceSummary,
  ExecutionMode,
  GlobalSettings,
  TodoItem,
  TodoItemStatus,
  TodoListState
} from "@gemini-mcp/shared";
import { generateToken, hashPassword, maskToken, verifyPassword } from "./auth.js";
import type { Env } from "./env.js";

interface GlobalSettingRow extends Record<string, SqlStorageValue> {
  key: string;
  value: string;
}

interface DeviceRow extends Record<string, SqlStorageValue> {
  device_id: string;
  name: string;
  hostname: string;
  platform: string;
  arch: string;
  node_version: string;
  client_version: string | null;
  execution_mode: string | null;
  online: number;
  connected_at: number | null;
  last_seen_at: number | null;
  created_at: number;
}

interface DeviceRuleRow extends Record<string, SqlStorageValue> {
  device_id: string;
  enabled_in_all: number;
  access_mode: string;
  force_approval: number;
  tags: string;
  routing_hint: string;
  updated_at: number;
}

const DEFAULT_DEVICE_RULE: DeviceRoutingRule = {
  enabledInAll: true,
  accessMode: "full",
  forceApproval: false,
  tags: [],
  routingHint: ""
};

function sanitizeAccessMode(raw: unknown): DeviceAccessMode {
  if (raw === "read_only" || raw === "disabled") return raw;
  return "full";
}

function parseTagsJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((t): t is string => typeof t === "string")
      .map((t) => t.trim())
      .filter(Boolean)
      .slice(0, 10);
  } catch {
    return [];
  }
}

function mapRuleRow(row: DeviceRuleRow | undefined): DeviceRoutingRule {
  if (!row) {
    return { ...DEFAULT_DEVICE_RULE, tags: [] };
  }
  return {
    enabledInAll: row.enabled_in_all !== 0,
    accessMode: sanitizeAccessMode(row.access_mode),
    forceApproval: row.force_approval === 1,
    tags: parseTagsJson(row.tags),
    routingHint: typeof row.routing_hint === "string" ? row.routing_hint : ""
  };
}

function mapDeviceRow(row: DeviceRow, ruleRow?: DeviceRuleRow): DeviceSummary {
  return {
    deviceId: row.device_id,
    name: row.name,
    hostname: row.hostname,
    platform: row.platform,
    arch: row.arch,
    nodeVersion: row.node_version,
    ...(row.client_version ? { clientVersion: row.client_version } : {}),
    executionMode: row.execution_mode === "bypass" ? "bypass" : "auto",
    online: row.online === 1,
    connectedAt: row.connected_at,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
    rules: mapRuleRow(ruleRow)
  };
}

const SCHEMA_VERSION = 3;
const MAX_GLOBAL_TODO_ITEMS = 30;
const GLOBAL_TODO_GATE_WINDOW_MS = 10 * 60 * 1000;

function normalizeTodoStatus(raw: unknown): TodoItemStatus {
  if (raw === "in_progress" || raw === "completed" || raw === "blocked") {
    return raw;
  }
  return "pending";
}

export class RegistryHub extends DurableObject<Env> {
  private settingsCache = new Map<string, string>();
  private devicesCache: DeviceSummary[] | null = null;
  private untrackedGlobalMutations: number[] = [];

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      let settingsTableReady = false;
      try {
        this.loadSettingsCache();
        settingsTableReady = true;
      } catch {
        // Fresh Durable Object: global_settings table does not exist yet
      }
      if (!settingsTableReady || Number(this.settingsCache.get("schema_version") ?? "0") < SCHEMA_VERSION) {
        this.initSchema();
        this.loadSettingsCache();
        this.setSetting("schema_version", String(SCHEMA_VERSION));
      }

      if (!this.getSetting("clientToken")) {
        const initialClientToken = this.env.CLIENT_TOKEN?.trim() || generateToken("gcli_");
        this.setSetting("clientToken", initialClientToken);
      }

      if (!this.getSetting("passwordVersion")) {
        this.setSetting("passwordVersion", "1");
      }

      if (!this.getSetting("adminPasswordHash") && this.env.ADMIN_PASSWORD?.trim()) {
        const hashed = await hashPassword(this.env.ADMIN_PASSWORD.trim());
        this.setSetting("adminPasswordHash", hashed);
      }
    });
  }

  private initSchema(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS global_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS devices (
        device_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        hostname TEXT NOT NULL DEFAULT '',
        platform TEXT NOT NULL DEFAULT '',
        arch TEXT NOT NULL DEFAULT '',
        node_version TEXT NOT NULL DEFAULT '',
        online INTEGER NOT NULL DEFAULT 0,
        connected_at INTEGER,
        last_seen_at INTEGER,
        created_at INTEGER NOT NULL,
        client_version TEXT,
        execution_mode TEXT NOT NULL DEFAULT 'auto'
      );

      CREATE TABLE IF NOT EXISTS device_rules (
        device_id TEXT PRIMARY KEY,
        enabled_in_all INTEGER NOT NULL DEFAULT 1,
        access_mode TEXT NOT NULL DEFAULT 'full',
        force_approval INTEGER NOT NULL DEFAULT 0,
        tags TEXT NOT NULL DEFAULT '[]',
        routing_hint TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      );
    `);

    try {
      this.ctx.storage.sql.exec("ALTER TABLE devices ADD COLUMN client_version TEXT");
    } catch {
      // column already exists on migrated Durable Objects
    }
    try {
      this.ctx.storage.sql.exec(
        "ALTER TABLE devices ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'auto'"
      );
    } catch {
      // column already exists on migrated Durable Objects
    }
  }

  private loadSettingsCache(): void {
    const rows = this.ctx.storage.sql
      .exec<GlobalSettingRow>("SELECT key, value FROM global_settings")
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
      "INSERT INTO global_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      value
    );
    this.settingsCache.set(key, value);
  }

  async isPasswordConfigured(): Promise<boolean> {
    if (this.getSetting("adminPasswordHash")) {
      return true;
    }
    return Boolean(this.env.ADMIN_PASSWORD?.trim());
  }

  async getPasswordVersion(): Promise<number> {
    return Number(this.getSetting("passwordVersion") ?? "1") || 1;
  }

  async verifyAdminPassword(
    password: string
  ): Promise<{ ok: boolean; configured: boolean; passwordVersion: number }> {
    let hash = this.getSetting("adminPasswordHash");
    if (!hash && this.env.ADMIN_PASSWORD?.trim()) {
      hash = await hashPassword(this.env.ADMIN_PASSWORD.trim());
      this.setSetting("adminPasswordHash", hash);
    }
    const pwVer = await this.getPasswordVersion();
    if (!hash) {
      return { ok: false, configured: false, passwordVersion: pwVer };
    }
    const ok = await verifyPassword(password, hash);
    return { ok, configured: true, passwordVersion: pwVer };
  }

  async changeAdminPassword(
    currentPassword: string,
    newPassword: string
  ): Promise<{ ok: boolean; error?: string; passwordVersion?: number }> {
    if (newPassword.trim().length < 6) {
      return { ok: false, error: "New password must be at least 6 characters" };
    }
    const check = await this.verifyAdminPassword(currentPassword);
    if (!check.configured) {
      return { ok: false, error: "Admin password is not configured" };
    }
    if (!check.ok) {
      return { ok: false, error: "Current password is incorrect" };
    }
    const nextHash = await hashPassword(newPassword);
    const nextVer = (await this.getPasswordVersion()) + 1;
    this.setSetting("adminPasswordHash", nextHash);
    this.setSetting("passwordVersion", String(nextVer));
    this.setSetting("passwordUpdatedAt", String(Date.now()));
    return { ok: true, passwordVersion: nextVer };
  }

  async getClientToken(): Promise<string> {
    let token = this.getSetting("clientToken");
    if (!token) {
      token = this.env.CLIENT_TOKEN?.trim() || generateToken("gcli_");
      this.setSetting("clientToken", token);
    }
    return token;
  }

  async rotateClientToken(): Promise<GlobalSettings> {
    const next = generateToken("gcli_");
    this.setSetting("clientToken", next);
    return this.getGlobalSettings(true);
  }

  async getGlobalGatewayToken(): Promise<string> {
    let token = this.getSetting("globalGatewayToken");
    if (!token) {
      token = generateToken("gmcp_all_");
      this.setSetting("globalGatewayToken", token);
    }
    return token;
  }

  async rotateGlobalGatewayToken(): Promise<GlobalSettings> {
    const next = generateToken("gmcp_all_");
    this.setSetting("globalGatewayToken", next);
    return this.getGlobalSettings(true);
  }

  async getGlobalSettings(includeSecret = false): Promise<GlobalSettings> {
    const [clientToken, globalGatewayToken] = await Promise.all([
      this.getClientToken(),
      this.getGlobalGatewayToken()
    ]);
    const updatedRaw = this.getSetting("passwordUpdatedAt");
    const deviceCount = (await this.listDevices()).length;

    return {
      clientTokenPreview: maskToken(clientToken),
      ...(includeSecret ? { clientTokenFull: clientToken } : {}),
      globalGatewayTokenPreview: maskToken(globalGatewayToken),
      ...(includeSecret ? { globalGatewayTokenFull: globalGatewayToken } : {}),
      passwordUpdatedAt: updatedRaw ? Number(updatedRaw) : null,
      deviceCount
    };
  }

  async upsertDevice(input: {
    deviceId: string;
    name: string;
    hostname: string;
    platform: string;
    arch: string;
    nodeVersion: string;
    clientVersion?: string;
    executionMode?: ExecutionMode;
    online: boolean;
    connectedAt: number | null;
    lastSeenAt: number | null;
  }): Promise<DeviceSummary> {
    const now = Date.now();
    const clientVersion =
      typeof input.clientVersion === "string" && input.clientVersion.trim()
        ? input.clientVersion.trim()
        : null;
    const explicitMode =
      input.executionMode === "bypass" || input.executionMode === "auto"
        ? input.executionMode
        : null;
    this.ctx.storage.sql.exec(
      `INSERT INTO devices (
        device_id, name, hostname, platform, arch, node_version, client_version,
        execution_mode, online, connected_at, last_seen_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(device_id) DO UPDATE SET
        name = excluded.name,
        hostname = excluded.hostname,
        platform = excluded.platform,
        arch = excluded.arch,
        node_version = excluded.node_version,
        client_version = COALESCE(excluded.client_version, devices.client_version),
        execution_mode = CASE WHEN ? IS NOT NULL THEN ? ELSE devices.execution_mode END,
        online = excluded.online,
        connected_at = COALESCE(excluded.connected_at, devices.connected_at),
        last_seen_at = COALESCE(excluded.last_seen_at, devices.last_seen_at)`,
      input.deviceId,
      input.name,
      input.hostname,
      input.platform,
      input.arch,
      input.nodeVersion,
      clientVersion,
      explicitMode ?? "auto",
      input.online ? 1 : 0,
      input.connectedAt,
      input.lastSeenAt,
      now,
      explicitMode,
      explicitMode
    );

    this.devicesCache = null;

    const row = this.ctx.storage.sql
      .exec<DeviceRow>("SELECT * FROM devices WHERE device_id = ?", input.deviceId)
      .one();
    const ruleRow = this.ctx.storage.sql
      .exec<DeviceRuleRow>("SELECT * FROM device_rules WHERE device_id = ?", input.deviceId)
      .toArray()[0];
    return mapDeviceRow(row, ruleRow);
  }

  async markDeviceOffline(deviceId: string): Promise<void> {
    this.ctx.storage.sql.exec(
      "UPDATE devices SET online = 0, last_seen_at = ? WHERE device_id = ?",
      Date.now(),
      deviceId
    );
    this.devicesCache = null;
  }

  async updateDeviceExecutionMode(deviceId: string, executionMode: ExecutionMode): Promise<void> {
    const mode: ExecutionMode = executionMode === "bypass" ? "bypass" : "auto";
    this.ctx.storage.sql.exec(
      "UPDATE devices SET execution_mode = ? WHERE device_id = ?",
      mode,
      deviceId
    );
    this.devicesCache = null;
  }

  async listDevices(): Promise<DeviceSummary[]> {
    if (this.devicesCache !== null) {
      return this.devicesCache;
    }
    const rows = this.ctx.storage.sql
      .exec<DeviceRow>(
        "SELECT * FROM devices ORDER BY online DESC, last_seen_at DESC, created_at DESC"
      )
      .toArray();
    const ruleRows = this.ctx.storage.sql
      .exec<DeviceRuleRow>("SELECT * FROM device_rules")
      .toArray();
    const ruleMap = new Map(ruleRows.map((r) => [r.device_id, r]));
    this.devicesCache = rows.map((row) => mapDeviceRow(row, ruleMap.get(row.device_id)));
    return this.devicesCache;
  }

  async updateDeviceRules(
    deviceId: string,
    patch: Partial<DeviceRoutingRule>
  ): Promise<DeviceSummary | null> {
    const existing = this.ctx.storage.sql
      .exec<DeviceRow>("SELECT * FROM devices WHERE device_id = ?", deviceId)
      .toArray()[0];
    if (!existing) {
      return null;
    }
    const currentRow = this.ctx.storage.sql
      .exec<DeviceRuleRow>("SELECT * FROM device_rules WHERE device_id = ?", deviceId)
      .toArray()[0];
    const current = mapRuleRow(currentRow);

    const nextEnabledInAll =
      typeof patch.enabledInAll === "boolean" ? patch.enabledInAll : current.enabledInAll;
    const nextAccessMode =
      patch.accessMode !== undefined ? sanitizeAccessMode(patch.accessMode) : current.accessMode;
    const nextForceApproval =
      typeof patch.forceApproval === "boolean" ? patch.forceApproval : current.forceApproval;
    const nextTags = Array.isArray(patch.tags)
      ? Array.from(
          new Set(
            patch.tags
              .filter((t): t is string => typeof t === "string")
              .map((t) => t.trim())
              .filter(Boolean)
          )
        ).slice(0, 10)
      : current.tags;
    const nextRoutingHint =
      typeof patch.routingHint === "string"
        ? patch.routingHint.trim().slice(0, 300)
        : current.routingHint;

    this.ctx.storage.sql.exec(
      `INSERT INTO device_rules (
        device_id, enabled_in_all, access_mode, force_approval, tags, routing_hint, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(device_id) DO UPDATE SET
        enabled_in_all = excluded.enabled_in_all,
        access_mode = excluded.access_mode,
        force_approval = excluded.force_approval,
        tags = excluded.tags,
        routing_hint = excluded.routing_hint,
        updated_at = excluded.updated_at`,
      deviceId,
      nextEnabledInAll ? 1 : 0,
      nextAccessMode,
      nextForceApproval ? 1 : 0,
      JSON.stringify(nextTags),
      nextRoutingHint,
      Date.now()
    );

    this.devicesCache = null;
    const updatedRuleRow = this.ctx.storage.sql
      .exec<DeviceRuleRow>("SELECT * FROM device_rules WHERE device_id = ?", deviceId)
      .toArray()[0];
    return mapDeviceRow(existing, updatedRuleRow);
  }

  async getGlobalTodoList(): Promise<TodoListState> {
    const raw = this.getSetting("global_todo_list");
    if (!raw) {
      return { title: "", items: [], updatedAt: 0 };
    }
    try {
      const parsed = JSON.parse(raw) as Partial<TodoListState>;
      const items = Array.isArray(parsed.items) ? parsed.items : [];
      return {
        title: typeof parsed.title === "string" ? parsed.title : "",
        items,
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0
      };
    } catch {
      return { title: "", items: [], updatedAt: 0 };
    }
  }

  async manageGlobalTodoList(input: {
    action: "set" | "update" | "get" | "clear";
    title?: string;
    items?: Array<{ id?: string; title?: string; status?: TodoItemStatus; note?: string }>;
  }): Promise<TodoListState> {
    const current = await this.getGlobalTodoList();
    if (input.action === "get") {
      return current;
    }

    if (input.action === "clear") {
      const cleared: TodoListState = { title: "", items: [], updatedAt: Date.now() };
      this.setSetting("global_todo_list", JSON.stringify(cleared));
      this.untrackedGlobalMutations = [];
      return cleared;
    }

    if (input.action === "set") {
      const rawItems = Array.isArray(input.items) ? input.items : [];
      const normalized: TodoItem[] = rawItems
        .slice(0, MAX_GLOBAL_TODO_ITEMS)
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
            : current.title || "Multi-Device Task Plan",
        items: normalized,
        updatedAt: Date.now()
      };
      this.setSetting("global_todo_list", JSON.stringify(nextState));
      this.untrackedGlobalMutations = [];
      return nextState;
    }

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
      } else if (patchTitle && nextItems.length < MAX_GLOBAL_TODO_ITEMS) {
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
          : current.title || "Multi-Device Task Plan",
      items: nextItems,
      updatedAt: Date.now()
    };
    this.setSetting("global_todo_list", JSON.stringify(nextState));
    return nextState;
  }

  async checkAndRecordGlobalTodoGate(): Promise<{ allowed: boolean; recentMutations: number }> {
    const todo = await this.getGlobalTodoList();
    if (todo.items.length > 0) {
      this.untrackedGlobalMutations = [];
      return { allowed: true, recentMutations: 0 };
    }
    const now = Date.now();
    const recent = this.untrackedGlobalMutations.filter((ts) => now - ts < GLOBAL_TODO_GATE_WINDOW_MS);
    if (recent.length >= 2) {
      this.untrackedGlobalMutations = recent.slice(-10);
      return { allowed: false, recentMutations: recent.length };
    }
    this.untrackedGlobalMutations = [...recent, now].slice(-10);
    return { allowed: true, recentMutations: this.untrackedGlobalMutations.length };
  }

  async deleteDevice(deviceId: string): Promise<boolean> {
    const existing = this.ctx.storage.sql
      .exec<DeviceRow>("SELECT * FROM devices WHERE device_id = ?", deviceId)
      .toArray()[0];
    if (!existing) {
      return false;
    }
    this.ctx.storage.sql.exec("DELETE FROM devices WHERE device_id = ?", deviceId);
    this.ctx.storage.sql.exec("DELETE FROM device_rules WHERE device_id = ?", deviceId);
    this.devicesCache = null;
    return true;
  }
}
