import type { DeviceSummary, UpstreamMcpState, Workspace } from "@gemini-mcp/shared";
import { constantTimeEquals } from "./auth.js";
import type { Env } from "./env.js";
import {
  SUPPORTED_PROTOCOL_VERSIONS,
  extractGatewayToken,
  handleToolCall,
  jsonRpcError,
  jsonRpcOk,
  mcpTextResult,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type McpToolCallResult
} from "./mcp.js";
import {
  AGGREGATABLE_READ_TOOLS,
  ALL_DEVICES_ID,
  SCOPED_ID_TOOLS,
  buildMultiDeviceInstructions,
  buildMultiDeviceTools,
  decodeScopedId,
  getEffectiveDeviceRules,
  isDeviceExposedInAll,
  resolveTargetDevice,
  rewriteResultWithScopedIds
} from "./mcp-all-helpers.js";
import {
  buildWwwAuthenticateHeader,
  getPublicOrigin,
  verifyAllDevicesOAuthAccessToken
} from "./oauth.js";
import type { RegistryHub } from "./registry-hub.js";

const FANOUT_TIMEOUT_MS = 2000;

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timed out waiting for device hub")), ms);
      })
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function fetchOnlineWorkspacesMap(
  env: Env,
  devices: DeviceSummary[]
): Promise<Map<string, Workspace[]>> {
  const map = new Map<string, Workspace[]>();
  const online = devices.filter((d) => d.online && isDeviceExposedInAll(d));
  const settled = await Promise.allSettled(
    online.map(async (d) => {
      const hub = env.RELAY_HUB.getByName(d.deviceId);
      const workspaces = await withTimeout(hub.listWorkspaces(), FANOUT_TIMEOUT_MS);
      return { deviceId: d.deviceId, workspaces };
    })
  );
  for (const item of settled) {
    if (item.status === "fulfilled") {
      map.set(item.value.deviceId, item.value.workspaces);
    }
  }
  return map;
}

async function handleMultiDeviceToolCall(
  env: Env,
  registry: DurableObjectStub<RegistryHub>,
  name: string,
  args: Record<string, unknown>
): Promise<McpToolCallResult> {
  const devices = await registry.listDevices();
  const exposedDevices = devices.filter(isDeviceExposedInAll);

  if (name === "list_devices") {
    const includeOffline = args.include_offline !== false;
    const filtered = includeOffline ? exposedDevices : exposedDevices.filter((d) => d.online);
    const workspacesMap = await fetchOnlineWorkspacesMap(env, filtered);
    return mcpTextResult({
      endpoint: "/mcp/all",
      total_devices: exposedDevices.length,
      online_devices: exposedDevices.filter((d) => d.online).length,
      devices: filtered.map((d) => {
        const ws = (workspacesMap.get(d.deviceId) ?? []).filter((w) => w.enabled);
        const rules = getEffectiveDeviceRules(d);
        return {
          device_id: d.deviceId,
          name: d.name,
          hostname: d.hostname,
          platform: d.platform,
          arch: d.arch,
          client_version: d.clientVersion ?? null,
          online: d.online,
          last_seen_at: d.lastSeenAt,
          access_mode: rules.accessMode,
          force_approval: rules.forceApproval,
          tags: rules.tags,
          routing_hint: rules.routingHint,
          workspaces: ws.map((w) => ({
            id: w.id,
            name: w.name,
            path: w.path,
            git_branch: w.gitBranch ?? null
          }))
        };
      })
    });
  }

  const rawDeviceArg = typeof args.device === "string" ? args.device.trim() : "";

  // Aggregate read-only tools across all online exposed devices when 'device' is omitted
  if (!rawDeviceArg && AGGREGATABLE_READ_TOOLS.has(name)) {
    const online = exposedDevices.filter((d) => d.online);
    if (online.length === 0) {
      return mcpTextResult(
        {
          error: "No devices enabled for /mcp/all are currently online.",
          devices: exposedDevices.map((d) => ({
            device_id: d.deviceId,
            name: d.name,
            online: d.online
          }))
        },
        true
      );
    }

    if (name === "list_workspaces") {
      const settled = await Promise.allSettled(
        online.map(async (d) => {
          const hub = env.RELAY_HUB.getByName(d.deviceId);
          const rules = getEffectiveDeviceRules(d);
          const [workspaces, skillsState] = await withTimeout(
            Promise.all([hub.listWorkspaces(), hub.getSkillsState()]),
            FANOUT_TIMEOUT_MS
          );
          return {
            device_id: d.deviceId,
            device_name: d.name,
            platform: d.platform,
            online: d.online,
            access_mode: rules.accessMode,
            force_approval: rules.forceApproval,
            tags: rules.tags,
            routing_hint: rules.routingHint,
            workspaces,
            skills_enabled: skillsState.config.enabled,
            skills_count: skillsState.index.skills.length
          };
        })
      );
      const results = settled.map((s, idx) =>
        s.status === "fulfilled"
          ? s.value
          : {
              device_id: online[idx]!.deviceId,
              device_name: online[idx]!.name,
              error: s.reason instanceof Error ? s.reason.message : String(s.reason)
            }
      );
      return mcpTextResult({ devices: results });
    }

    if (name === "list_skills") {
      const refresh = args.refresh === true;
      const settled = await Promise.allSettled(
        online.map(async (d) => {
          const hub = env.RELAY_HUB.getByName(d.deviceId);
          const state = await withTimeout(
            refresh ? hub.rescanSkills(false).catch(() => hub.getSkillsState()) : hub.getSkillsState(),
            FANOUT_TIMEOUT_MS
          );
          return {
            device_id: d.deviceId,
            device_name: d.name,
            enabled: state.config.enabled,
            count: state.index.skills.length,
            skills: state.index.skills.map((sk) => ({
              name: sk.name,
              description: sk.description,
              source: sk.source
            })),
            updated_at: state.index.updatedAt
          };
        })
      );
      const results = settled.map((s, idx) =>
        s.status === "fulfilled"
          ? s.value
          : {
              device_id: online[idx]!.deviceId,
              device_name: online[idx]!.name,
              error: s.reason instanceof Error ? s.reason.message : String(s.reason)
            }
      );
      return mcpTextResult({ devices: results });
    }

    if (name === "get_system_info") {
      const settled = await Promise.allSettled(
        online.map(async (d) => {
          const hub = env.RELAY_HUB.getByName(d.deviceId);
          const info = await withTimeout(hub.executeRemoteTool("get_system_info", {}), FANOUT_TIMEOUT_MS);
          return {
            device_id: d.deviceId,
            device_name: d.name,
            info
          };
        })
      );
      const results = settled.map((s, idx) =>
        s.status === "fulfilled"
          ? s.value
          : {
              device_id: online[idx]!.deviceId,
              device_name: online[idx]!.name,
              error: s.reason instanceof Error ? s.reason.message : String(s.reason)
            }
      );
      return mcpTextResult({ devices: results });
    }
  }

  // Decode composite device-scoped approval_id / job_id if present
  const forwardArgs: Record<string, unknown> = { ...args };
  delete forwardArgs.device;

  let inferredDeviceFromId: string | null = null;

  if (typeof forwardArgs.approval_id === "string" && forwardArgs.approval_id.trim()) {
    const decoded = decodeScopedId(forwardArgs.approval_id);
    if (decoded) {
      inferredDeviceFromId = decoded.deviceId;
      forwardArgs.approval_id = decoded.rawId;
    }
  }

  if (typeof forwardArgs.job_id === "string" && forwardArgs.job_id.trim()) {
    const decoded = decodeScopedId(forwardArgs.job_id);
    if (decoded) {
      if (inferredDeviceFromId && inferredDeviceFromId !== decoded.deviceId) {
        return mcpTextResult(
          { error: "Conflicting device prefixes between approval_id and job_id." },
          true
        );
      }
      inferredDeviceFromId = decoded.deviceId;
      forwardArgs.job_id = decoded.rawId;
    }
  }

  // If both explicit device and scoped ID were provided, verify they resolve to the same device
  let effectiveDeviceArg: unknown = rawDeviceArg || inferredDeviceFromId || undefined;
  if (rawDeviceArg && inferredDeviceFromId) {
    const explicitRes = resolveTargetDevice({
      devices,
      deviceArg: rawDeviceArg,
      toolName: name
    });
    const idRes = resolveTargetDevice({
      devices,
      deviceArg: inferredDeviceFromId,
      toolName: name
    });
    if (explicitRes.ok && idRes.ok && explicitRes.device.deviceId !== idRes.device.deviceId) {
      return mcpTextResult(
        {
          error: `Device mismatch: 'device' resolved to '${explicitRes.device.deviceId}', but the scoped ID belongs to '${idRes.device.deviceId}'.`
        },
        true
      );
    }
    if (!explicitRes.ok && SCOPED_ID_TOOLS.has(name)) {
      effectiveDeviceArg = inferredDeviceFromId;
    }
  }

  const needsWorkspaceFallback =
    !effectiveDeviceArg && typeof forwardArgs.workspace === "string" && forwardArgs.workspace.trim().length > 0;
  const workspacesByDevice = needsWorkspaceFallback
    ? await fetchOnlineWorkspacesMap(env, exposedDevices)
    : undefined;

  const resolution = resolveTargetDevice({
    devices,
    deviceArg: effectiveDeviceArg,
    workspaceArg: forwardArgs.workspace,
    workspacesByDevice,
    toolName: name
  });

  if (!resolution.ok) {
    return mcpTextResult(
      {
        code: resolution.code,
        error: resolution.error,
        ...(resolution.candidates ? { devices: resolution.candidates } : {})
      },
      true
    );
  }

  const targetDevice = resolution.device;
  const hub = env.RELAY_HUB.getByName(targetDevice.deviceId);
  const rawResult = await handleToolCall(hub, name, forwardArgs, {
    forceApproval: resolution.rules.forceApproval
  });
  return rewriteResultWithScopedIds(name, targetDevice.deviceId, rawResult);
}

async function processMultiDeviceRpc(
  env: Env,
  registry: DurableObjectStub<RegistryHub>,
  req: JsonRpcRequest
): Promise<{ response: JsonRpcResponse | null; sessionId?: string }> {
  const id = req.id ?? null;
  const method = req.method;

  if (!method || typeof method !== "string") {
    return { response: jsonRpcError(id, -32600, "Invalid JSON-RPC Request") };
  }

  if (req.id === undefined && method.startsWith("notifications/")) {
    return { response: null };
  }

  switch (method) {
    case "initialize": {
      const requestedVersion =
        typeof req.params?.protocolVersion === "string" ? req.params.protocolVersion : "";
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
        ? requestedVersion
        : "2025-11-25";
      const sessionId = crypto.randomUUID();
      const devices = await registry.listDevices();
      const workspacesMap = await fetchOnlineWorkspacesMap(env, devices);
      return {
        sessionId,
        response: jsonRpcOk(id, {
          protocolVersion,
          capabilities: {
            tools: { listChanged: true },
            resources: { subscribe: false, listChanged: false },
            prompts: { listChanged: false }
          },
          serverInfo: {
            name: "gemini-mcp-gateway-all",
            version: "1.0.0"
          },
          instructions: buildMultiDeviceInstructions(devices, workspacesMap)
        })
      };
    }

    case "ping": {
      return { response: jsonRpcOk(id, {}) };
    }

    case "tools/list": {
      const devices = await registry.listDevices();
      const workspacesMap = await fetchOnlineWorkspacesMap(env, devices);
      return {
        response: jsonRpcOk(id, {
          tools: buildMultiDeviceTools(devices, workspacesMap)
        })
      };
    }

    case "tools/call": {
      const toolName = typeof req.params?.name === "string" ? req.params.name : "";
      const toolArgs =
        req.params?.arguments && typeof req.params.arguments === "object"
          ? (req.params.arguments as Record<string, unknown>)
          : {};
      if (!toolName) {
        return { response: jsonRpcError(id, -32602, "Missing tool name in params.name") };
      }
      try {
        const result = await handleMultiDeviceToolCall(env, registry, toolName, toolArgs);
        return { response: jsonRpcOk(id, result) };
      } catch (err) {
        return {
          response: jsonRpcOk(
            id,
            mcpTextResult({ error: err instanceof Error ? err.message : String(err) }, true)
          )
        };
      }
    }

    case "resources/list": {
      const devices = (await registry.listDevices()).filter(isDeviceExposedInAll);
      const perDeviceResources = devices.flatMap((d) => [
        {
          uri: `gemini-mcp://devices/${encodeURIComponent(d.deviceId)}/workspaces`,
          name: `${d.name} Workspaces`,
          description: `Registered workspaces on device ${d.deviceId} (${d.online ? "online" : "offline"})`,
          mimeType: "application/json"
        },
        {
          uri: `gemini-mcp://devices/${encodeURIComponent(d.deviceId)}/skills`,
          name: `${d.name} Skills`,
          description: `Local Agent Skills on device ${d.deviceId}`,
          mimeType: "application/json"
        }
      ]);
      return {
        response: jsonRpcOk(id, {
          resources: [
            {
              uri: "gemini-mcp://devices",
              name: "Connected Devices",
              description: "All devices enabled on this unified multi-device gateway",
              mimeType: "application/json"
            },
            ...perDeviceResources
          ]
        })
      };
    }

    case "resources/read": {
      const uri = typeof req.params?.uri === "string" ? req.params.uri : "";
      const exposedDevices = (await registry.listDevices()).filter(isDeviceExposedInAll);

      if (uri === "gemini-mcp://devices") {
        const workspacesMap = await fetchOnlineWorkspacesMap(env, exposedDevices);
        return {
          response: jsonRpcOk(id, {
            contents: [
              {
                uri,
                mimeType: "application/json",
                text: JSON.stringify(
                  {
                    devices: exposedDevices.map((d) => ({
                      ...d,
                      workspaces: (workspacesMap.get(d.deviceId) ?? []).filter((w) => w.enabled)
                    }))
                  },
                  null,
                  2
                )
              }
            ]
          })
        };
      }

      const devResMatch = uri.match(/^gemini-mcp:\/\/devices\/([^/]+)\/(workspaces|skills|upstream-mcp)$/);
      if (devResMatch?.[1] && devResMatch[2]) {
        const deviceId = decodeURIComponent(devResMatch[1]);
        const kind = devResMatch[2];
        if (!exposedDevices.some((d) => d.deviceId === deviceId)) {
          return {
            response: jsonRpcError(id, -32602, `Device '${deviceId}' is unknown or disabled for /mcp/all`)
          };
        }
        const hub = env.RELAY_HUB.getByName(deviceId);
        if (kind === "workspaces") {
          const [workspaces, status] = await Promise.all([hub.listWorkspaces(), hub.getStatus(deviceId)]);
          return {
            response: jsonRpcOk(id, {
              contents: [
                {
                  uri,
                  mimeType: "application/json",
                  text: JSON.stringify({ deviceId, status, workspaces }, null, 2)
                }
              ]
            })
          };
        }
        if (kind === "skills") {
          const state = await hub.getSkillsState();
          return {
            response: jsonRpcOk(id, {
              contents: [
                {
                  uri,
                  mimeType: "application/json",
                  text: JSON.stringify(
                    {
                      deviceId,
                      enabled: state.config.enabled,
                      autoDiscover: state.config.autoDiscover,
                      skills: state.index.skills.map((s) => ({
                        name: s.name,
                        description: s.description,
                        source: s.source
                      })),
                      updatedAt: state.index.updatedAt
                    },
                    null,
                    2
                  )
                }
              ]
            })
          };
        }
        if (kind === "upstream-mcp") {
          const state = JSON.parse(await hub.getUpstreamMcpStateJson()) as UpstreamMcpState;
          return {
            response: jsonRpcOk(id, {
              contents: [
                {
                  uri,
                  mimeType: "application/json",
                  text: JSON.stringify({ deviceId, ...state }, null, 2)
                }
              ]
            })
          };
        }
      }

      return { response: jsonRpcError(id, -32602, `Unknown resource URI: ${uri}`) };
    }

    case "prompts/list": {
      return {
        response: jsonRpcOk(id, {
          prompts: [
            {
              name: "multi-device-coding-harness",
              description: "Standard workflow for discovering devices and safely operating across multiple machines."
            }
          ]
        })
      };
    }

    case "prompts/get": {
      const promptName = typeof req.params?.name === "string" ? req.params.name : "";
      if (promptName === "multi-device-coding-harness") {
        return {
          response: jsonRpcOk(id, {
            description: "Unified multi-device coding harness instructions",
            messages: [
              {
                role: "user",
                content: {
                  type: "text",
                  text: "First call list_devices to inspect connected machines, their access policies, tags, routing hints, and enabled workspaces. Always pass the 'device' parameter for file, git, and command operations, strictly obey read_only and force_approval policies, and confirm with the user before mutating files or running commands if the target device is ambiguous."
                }
              }
            ]
          })
        };
      }
      return { response: jsonRpcError(id, -32602, `Unknown prompt: ${promptName}`) };
    }

    default: {
      return { response: jsonRpcError(id, -32601, `Method not found: ${method}`) };
    }
  }
}

export async function handleAllDevicesMcpRequest(
  request: Request,
  registry: DurableObjectStub<RegistryHub>,
  corsHeaders: HeadersInit,
  env: Env
): Promise<Response> {
  const presentedToken = extractGatewayToken(request, "X-Gateway-Token");
  const url = new URL(request.url);
  const origin = getPublicOrigin(request, url);
  const normalizedPath = url.pathname.replace(/\/+$/, "") || "/mcp/all";
  const unauthHeaders: HeadersInit = {
    ...corsHeaders,
    "WWW-Authenticate": buildWwwAuthenticateHeader(origin, ALL_DEVICES_ID, normalizedPath)
  };

  if (!presentedToken) {
    return Response.json(
      { error: "Unauthorized: missing Gateway token for /mcp/all" },
      { status: 401, headers: unauthHeaders }
    );
  }

  let valid = false;
  if (presentedToken.startsWith("gmcp_oauth_")) {
    const adminPwVersion = await registry.getPasswordVersion();
    valid = await verifyAllDevicesOAuthAccessToken(presentedToken, env, adminPwVersion);
  } else {
    const globalGatewayToken = await registry.getGlobalGatewayToken();
    valid = await constantTimeEquals(presentedToken, globalGatewayToken);
  }

  if (!valid) {
    return Response.json(
      { error: "Unauthorized: invalid or non-all-device Gateway token" },
      { status: 401, headers: unauthHeaders }
    );
  }

  if (request.method === "GET") {
    const accept = request.headers.get("Accept") ?? "";
    if (!accept.includes("text/event-stream")) {
      return new Response("Method Not Allowed (use POST for JSON-RPC or Accept: text/event-stream)", {
        status: 405,
        headers: corsHeaders
      });
    }

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(": connected to gemini-mcp-gateway (/mcp/all)\n\n"));
        const timer = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(": keepalive\n\n"));
          } catch {
            clearInterval(timer);
          }
        }, 25_000);
        request.signal.addEventListener("abort", () => {
          clearInterval(timer);
          try {
            controller.close();
          } catch {
            // ignore
          }
        });
      }
    });

    return new Response(stream, {
      status: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive"
      }
    });
  }

  if (request.method === "DELETE") {
    return Response.json({ ok: true }, { status: 200, headers: corsHeaders });
  }

  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: corsHeaders });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json(
      jsonRpcError(null, -32700, "Parse error: invalid JSON"),
      { status: 400, headers: corsHeaders }
    );
  }

  const incomingSession = request.headers.get("Mcp-Session-Id");

  if (Array.isArray(body)) {
    const responses: JsonRpcResponse[] = [];
    let newSessionId: string | undefined;
    for (const item of body) {
      if (!item || typeof item !== "object") {
        responses.push(jsonRpcError(null, -32600, "Invalid Request"));
        continue;
      }
      const res = await processMultiDeviceRpc(env, registry, item as JsonRpcRequest);
      if (res.sessionId) {
        newSessionId = res.sessionId;
      }
      if (res.response) {
        responses.push(res.response);
      }
    }
    if (responses.length === 0) {
      return new Response(null, { status: 202, headers: corsHeaders });
    }
    const headers = new Headers(corsHeaders);
    headers.set("Content-Type", "application/json");
    if (newSessionId || incomingSession) {
      headers.set("Mcp-Session-Id", newSessionId ?? incomingSession!);
    }
    return new Response(JSON.stringify(responses), { status: 200, headers });
  }

  if (!body || typeof body !== "object") {
    return Response.json(
      jsonRpcError(null, -32600, "Invalid Request"),
      { status: 400, headers: corsHeaders }
    );
  }

  const single = await processMultiDeviceRpc(env, registry, body as JsonRpcRequest);
  if (!single.response) {
    const headers = new Headers(corsHeaders);
    if (incomingSession) {
      headers.set("Mcp-Session-Id", incomingSession);
    }
    return new Response(null, { status: 202, headers });
  }

  const headers = new Headers(corsHeaders);
  headers.set("Content-Type", "application/json");
  if (single.sessionId || incomingSession) {
    headers.set("Mcp-Session-Id", single.sessionId ?? incomingSession!);
  }
  return new Response(JSON.stringify(single.response), { status: 200, headers });
}
