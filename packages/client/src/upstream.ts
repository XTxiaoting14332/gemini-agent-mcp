import { spawn, type ChildProcess } from "node:child_process";
import readline from "node:readline";
import type {
  UpstreamServerSnapshot,
  UpstreamServerStatus,
  UpstreamToolSummary
} from "@gemini-mcp/shared";
import type { UpstreamServerConfig } from "./config.js";
import { killProcessTree } from "./jobs.js";

const UPSTREAM_PROTOCOL_VERSION = "2025-11-25";
const MAX_LIST_PAGES = 10;

interface RpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  result?: unknown;
  error?: { code: number; message: string };
}

interface RawToolDef {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

interface UpstreamClient {
  initialize(): Promise<void>;
  listTools(): Promise<RawToolDef[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
  close(): void;
}

function sanitizePrefix(name: string): string {
  const s = name.trim().replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  return s || "mcp";
}

function parseSseJsonRpc(bodyText: string, expectedId: number): RpcResponse {
  const blocks = bodyText.split(/\r?\n\r?\n/);
  let lastResp: RpcResponse | null = null;
  for (const block of blocks) {
    const dataLines = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim());
    if (dataLines.length === 0) continue;
    try {
      const msg = JSON.parse(dataLines.join("\n")) as RpcResponse;
      if (msg.result !== undefined || msg.error !== undefined) {
        if (Number(msg.id) === expectedId) {
          lastResp = msg;
        } else if (!lastResp) {
          lastResp = msg;
        }
      }
    } catch {
      // ignore non-JSON SSE event
    }
  }
  if (!lastResp) {
    throw new Error("No JSON-RPC response found in SSE stream");
  }
  return lastResp;
}

class StdioUpstreamClient implements UpstreamClient {
  private readonly child: ChildProcess;
  private readonly rl: readline.Interface;
  private readonly pending = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private nextId = 1;
  private closed = false;

  constructor(
    cfg: UpstreamServerConfig,
    onToolsChanged: () => void
  ) {
    if (!cfg.command || !cfg.command.trim()) {
      throw new Error("stdio MCP server requires 'command'");
    }
    this.child = spawn(cfg.command, cfg.args ?? [], {
      cwd: cfg.cwd || undefined,
      env: cfg.env ? { ...process.env, ...cfg.env } : process.env,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "ignore"]
    });

    this.rl = readline.createInterface({ input: this.child.stdout! });
    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: RpcResponse;
      try {
        msg = JSON.parse(trimmed) as RpcResponse;
      } catch {
        return;
      }
      if (msg.id === undefined || msg.id === null) {
        if (msg.method === "notifications/tools/list_changed") {
          onToolsChanged();
        }
        return;
      }
      const id = Number(msg.id);
      const entry = this.pending.get(id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(id);
      if (msg.error) {
        entry.reject(new Error(`MCP error ${msg.error.code}: ${msg.error.message}`));
      } else {
        entry.resolve(msg.result);
      }
    });

    const failAll = (reason: string) => {
      this.closed = true;
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
        this.pending.delete(id);
      }
    };
    this.child.on("exit", () => failAll("stdio MCP process closed"));
    this.child.on("error", (err) => failAll(err.message));
  }

  private call(method: string, params: Record<string, unknown>, timeoutMs = 15_000): Promise<unknown> {
    if (this.closed || !this.child.stdin?.writable) {
      return Promise.reject(new Error("stdio MCP process closed"));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`stdio MCP '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async initialize(): Promise<void> {
    await this.call("initialize", {
      protocolVersion: UPSTREAM_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "gemini-mcp-client-node", version: "1.0.0" }
    });
    if (!this.closed && this.child.stdin?.writable) {
      this.child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n"
      );
    }
  }

  async listTools(): Promise<RawToolDef[]> {
    const all: RawToolDef[] = [];
    let cursor = "";
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const res = (await this.call("tools/list", cursor ? { cursor } : {})) as {
        tools?: RawToolDef[];
        nextCursor?: string;
      };
      if (Array.isArray(res?.tools)) {
        for (const t of res.tools) {
          if (t && typeof t.name === "string" && t.name.trim()) {
            all.push(t);
          }
        }
      }
      if (!res?.nextCursor) break;
      cursor = res.nextCursor;
    }
    return all;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    return this.call("tools/call", { name, arguments: args }, 60_000);
  }

  close(): void {
    this.closed = true;
    this.rl.close();
    try {
      this.child.stdin?.end();
    } catch {
      // ignore
    }
    killProcessTree(this.child, "SIGTERM");
  }
}

class HttpUpstreamClient implements UpstreamClient {
  private readonly endpoint: string;
  private readonly headers: Record<string, string>;
  private sessionId = "";
  private nextId = 1;

  constructor(cfg: UpstreamServerConfig) {
    if (!cfg.url || !cfg.url.trim()) {
      throw new Error("http MCP server requires 'url'");
    }
    this.endpoint = cfg.url.trim();
    this.headers = cfg.headers ?? {};
  }

  private async postRpc(
    payload: Record<string, unknown>,
    expectResponse: boolean,
    expectedId: number
  ): Promise<unknown> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...this.headers
    };
    if (this.sessionId) {
      headers["Mcp-Session-Id"] = this.sessionId;
    }

    const res = await fetch(this.endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(payload)
    });

    const sid = res.headers.get("mcp-session-id")?.trim();
    if (sid) {
      this.sessionId = sid;
    }

    if (!res.ok) {
      const errText = (await res.text()).slice(0, 4096);
      throw new Error(`HTTP MCP ${res.status}: ${errText.trim()}`);
    }
    if (!expectResponse || res.status === 202 || res.status === 204) {
      return undefined;
    }

    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    const rawText = await res.text();
    const parsed: RpcResponse = ct.includes("text/event-stream")
      ? parseSseJsonRpc(rawText, expectedId)
      : (JSON.parse(rawText) as RpcResponse);

    if (parsed.error) {
      throw new Error(`MCP error ${parsed.error.code}: ${parsed.error.message}`);
    }
    return parsed.result;
  }

  private call(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    return this.postRpc({ jsonrpc: "2.0", id, method, params }, true, id);
  }

  async initialize(): Promise<void> {
    await this.call("initialize", {
      protocolVersion: UPSTREAM_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "gemini-mcp-client-node", version: "1.0.0" }
    });
    await this.postRpc({ jsonrpc: "2.0", method: "notifications/initialized" }, false, 0).catch(
      () => {}
    );
  }

  async listTools(): Promise<RawToolDef[]> {
    const all: RawToolDef[] = [];
    let cursor = "";
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const res = (await this.call("tools/list", cursor ? { cursor } : {})) as {
        tools?: RawToolDef[];
        nextCursor?: string;
      };
      if (Array.isArray(res?.tools)) {
        for (const t of res.tools) {
          if (t && typeof t.name === "string" && t.name.trim()) {
            all.push(t);
          }
        }
      }
      if (!res?.nextCursor) break;
      cursor = res.nextCursor;
    }
    return all;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    return this.call("tools/call", { name, arguments: args });
  }

  close(): void {
    // stateless HTTP client
  }
}

interface ServerEntry {
  name: string;
  prefix: string;
  transport: "stdio" | "http";
  cfg: UpstreamServerConfig;
  enabled: boolean;
  requireApproval: boolean;
  status: UpstreamServerStatus;
  error?: string;
  tools: UpstreamToolSummary[];
  client: UpstreamClient | null;
}

export class UpstreamMcpManager {
  private readonly entries = new Map<string, ServerEntry>();
  private onToolsChanged: ((snaps: UpstreamServerSnapshot[]) => void) | null = null;

  constructor(servers: Record<string, UpstreamServerConfig> = {}) {
    for (const name of Object.keys(servers).sort()) {
      const cfg = servers[name]!;
      const rawTransport = (cfg.transport ?? "").trim().toLowerCase();
      const transport: "stdio" | "http" =
        rawTransport === "http" || (!rawTransport && Boolean(cfg.url?.trim())) ? "http" : "stdio";
      const enabled = cfg.enabled !== false;
      this.entries.set(name, {
        name,
        prefix: sanitizePrefix(name),
        transport,
        cfg,
        enabled,
        requireApproval: cfg.requireApproval === true,
        status: enabled ? "connecting" : "disabled",
        tools: [],
        client: null
      });
    }
  }

  hasServers(): boolean {
    return this.entries.size > 0;
  }

  setOnToolsChanged(fn: (snaps: UpstreamServerSnapshot[]) => void): void {
    this.onToolsChanged = fn;
  }

  snapshots(): UpstreamServerSnapshot[] {
    return Array.from(this.entries.values()).map((e) => ({
      name: e.name,
      transport: e.transport,
      enabled: e.enabled,
      requireApproval: e.requireApproval,
      status: e.status,
      ...(e.error ? { error: e.error } : {}),
      tools: e.tools
    }));
  }

  private async connectAndList(entry: ServerEntry): Promise<void> {
    if (!entry.enabled) {
      entry.status = "disabled";
      delete entry.error;
      entry.tools = [];
      return;
    }

    if (!entry.client) {
      try {
        const client: UpstreamClient =
          entry.transport === "http"
            ? new HttpUpstreamClient(entry.cfg)
            : new StdioUpstreamClient(entry.cfg, () => {
                void this.refreshEntryTools(entry).then(() => {
                  this.onToolsChanged?.(this.snapshots());
                });
              });
        await client.initialize();
        entry.client = client;
      } catch (err) {
        entry.status = "error";
        entry.error = err instanceof Error ? err.message : String(err);
        return;
      }
    }

    await this.refreshEntryTools(entry);
  }

  private async refreshEntryTools(entry: ServerEntry): Promise<void> {
    if (!entry.client) return;
    try {
      const rawTools = await entry.client.listTools();
      entry.tools = rawTools.map((t) => ({
        name: `${entry.prefix}__${t.name}`,
        originalName: t.name,
        description: t.description?.trim()
          ? `[MCP: ${entry.name}] ${t.description.trim()}`
          : `[MCP: ${entry.name}] ${t.name}`,
        inputSchema:
          t.inputSchema && typeof t.inputSchema === "object"
            ? t.inputSchema
            : { type: "object", properties: {} }
      }));
      entry.status = "connected";
      delete entry.error;
    } catch (err) {
      entry.status = "error";
      entry.error = err instanceof Error ? err.message : String(err);
    }
  }

  async refreshAll(): Promise<UpstreamServerSnapshot[]> {
    await Promise.all(Array.from(this.entries.values()).map((e) => this.connectAndList(e)));
    return this.snapshots();
  }

  async callTool(
    serverName: string,
    originalToolName: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    const entry = this.entries.get(serverName);
    if (!entry) {
      throw new Error(`Upstream MCP server '${serverName}' not found`);
    }
    if (!entry.enabled) {
      throw new Error(`Upstream MCP server '${serverName}' is disabled`);
    }
    if (!entry.client) {
      await this.connectAndList(entry);
    }
    if (!entry.client) {
      throw new Error(entry.error ?? `Upstream MCP server '${serverName}' failed to connect`);
    }
    return entry.client.callTool(originalToolName, args);
  }

  close(): void {
    for (const entry of this.entries.values()) {
      entry.client?.close();
      entry.client = null;
    }
  }
}
