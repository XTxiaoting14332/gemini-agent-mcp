import test from "node:test";
import assert from "node:assert/strict";
import {
  buildMultiDeviceInstructions,
  buildMultiDeviceTools,
  buildMultiDeviceUpstreamTools,
  decodeScopedId,
  decodeUpstreamToolName,
  encodeScopedId,
  encodeUpstreamToolName,
  resolveTargetDevice,
  rewriteResultWithScopedIds
} from "../.test-dist/mcp-all-helpers.js";
import { handleAllDevicesMcpRequest } from "../.test-dist/mcp-all.js";
import { handleOAuthAndMetadata, isAllDevicesResource, verifyOAuthAccessToken } from "../.test-dist/oauth.js";

const DEVICES = [
  {
    deviceId: "win-dev",
    name: "Windows Workstation",
    hostname: "DESKTOP-WIN",
    platform: "win32",
    arch: "x64",
    nodeVersion: "v24.0.0",
    online: true,
    connectedAt: 1000,
    lastSeenAt: 2000,
    createdAt: 500
  },
  {
    deviceId: "gcp-vps",
    name: "GCP Ubuntu VPS",
    hostname: "gcp-ubuntu",
    platform: "linux",
    arch: "x64",
    nodeVersion: "v22.0.0",
    online: true,
    connectedAt: 1000,
    lastSeenAt: 2000,
    createdAt: 500
  },
  {
    deviceId: "mac-offline",
    name: "MacBook Pro",
    hostname: "mbp-local",
    platform: "darwin",
    arch: "arm64",
    nodeVersion: "v22.0.0",
    online: false,
    connectedAt: 900,
    lastSeenAt: 1500,
    createdAt: 400
  }
];

const WORKSPACES_BY_DEVICE = new Map([
  [
    "win-dev",
    [
      { id: "ws-1", name: "gemini-agent-mcp", path: "D:\\Codex\\gemini-agent-mcp", enabled: true },
      { id: "ws-shared", name: "shared-repo", path: "D:\\Codex\\shared-repo", enabled: true }
    ]
  ],
  [
    "gcp-vps",
    [
      { id: "ws-2", name: "nginx-ops", path: "/srv/nginx-ops", enabled: true },
      { id: "ws-shared-2", name: "shared-repo", path: "/srv/shared-repo", enabled: true }
    ]
  ]
]);

test("encodeScopedId / decodeScopedId roundtrip and idempotency", () => {
  const encoded = encodeScopedId("win-dev", "cmd_123");
  assert.equal(encoded, "win-dev::cmd_123");
  assert.equal(encodeScopedId("win-dev", encoded), "win-dev::cmd_123");
  assert.deepEqual(decodeScopedId(encoded), { deviceId: "win-dev", rawId: "cmd_123" });
  assert.equal(decodeScopedId("plain_id"), null);
  assert.equal(decodeScopedId("::missing_dev"), null);
  assert.equal(decodeScopedId("missing_raw::"), null);
});

test("resolveTargetDevice matches by device_id, name, hostname and enforces offline/ambiguity/mutation safety", () => {
  // Exact device_id
  const r1 = resolveTargetDevice({ devices: DEVICES, deviceArg: "win-dev", toolName: "read_file" });
  assert.equal(r1.ok, true);
  if (r1.ok) {
    assert.equal(r1.device.deviceId, "win-dev");
    assert.equal(r1.inferredBy, "device_id");
  }

  // Case-insensitive name
  const r2 = resolveTargetDevice({ devices: DEVICES, deviceArg: "gcp ubuntu vps", toolName: "run_command" });
  assert.equal(r2.ok, true);
  if (r2.ok) {
    assert.equal(r2.device.deviceId, "gcp-vps");
    assert.equal(r2.inferredBy, "name");
  }

  // Hostname
  const r3 = resolveTargetDevice({ devices: DEVICES, deviceArg: "DESKTOP-WIN", toolName: "read_file" });
  assert.equal(r3.ok, true);
  if (r3.ok) {
    assert.equal(r3.device.deviceId, "win-dev");
    assert.equal(r3.inferredBy, "hostname");
  }

  // Offline device
  const rOffline = resolveTargetDevice({ devices: DEVICES, deviceArg: "mac-offline", toolName: "read_file" });
  assert.equal(rOffline.ok, false);
  if (!rOffline.ok) assert.equal(rOffline.code, "DEVICE_OFFLINE");

  // Unknown device
  const rNotFound = resolveTargetDevice({ devices: DEVICES, deviceArg: "ghost", toolName: "read_file" });
  assert.equal(rNotFound.ok, false);
  if (!rNotFound.ok) assert.equal(rNotFound.code, "DEVICE_NOT_FOUND");

  // Read-only unique workspace fallback
  const rUniqueWs = resolveTargetDevice({
    devices: DEVICES,
    workspaceArg: "nginx-ops",
    workspacesByDevice: WORKSPACES_BY_DEVICE,
    toolName: "read_file"
  });
  assert.equal(rUniqueWs.ok, true);
  if (rUniqueWs.ok) {
    assert.equal(rUniqueWs.device.deviceId, "gcp-vps");
    assert.equal(rUniqueWs.inferredBy, "unique_workspace");
  }

  // Read-only ambiguous workspace
  const rAmbWs = resolveTargetDevice({
    devices: DEVICES,
    workspaceArg: "shared-repo",
    workspacesByDevice: WORKSPACES_BY_DEVICE,
    toolName: "read_file"
  });
  assert.equal(rAmbWs.ok, false);
  if (!rAmbWs.ok) assert.equal(rAmbWs.code, "AMBIGUOUS_WORKSPACE");

  // Mutating tool MUST require explicit device when multiple devices exist (even if workspace is unique)
  const rMutate = resolveTargetDevice({
    devices: DEVICES,
    workspaceArg: "nginx-ops",
    workspacesByDevice: WORKSPACES_BY_DEVICE,
    toolName: "write_file"
  });
  assert.equal(rMutate.ok, false);
  if (!rMutate.ok) assert.equal(rMutate.code, "DEVICE_REQUIRED");

  // Single registered online device fallback works even for mutating tool
  const rSingle = resolveTargetDevice({
    devices: [DEVICES[0]],
    toolName: "run_command"
  });
  assert.equal(rSingle.ok, true);
  if (rSingle.ok) {
    assert.equal(rSingle.device.deviceId, "win-dev");
    assert.equal(rSingle.inferredBy, "single_online");
  }
});

test("buildMultiDeviceTools injects list_devices and device parameter with proper required rules", () => {
  const tools = buildMultiDeviceTools(DEVICES, WORKSPACES_BY_DEVICE);
  assert.equal(tools[0].name, "list_devices");

  const readTool = tools.find((t) => t.name === "read_file");
  assert.ok(readTool);
  assert.ok(readTool.inputSchema.properties.device);
  assert.ok(readTool.inputSchema.required.includes("device"));

  const runTool = tools.find((t) => t.name === "run_command");
  assert.ok(runTool);
  assert.ok(runTool.inputSchema.required.includes("device"));

  const listWsTool = tools.find((t) => t.name === "list_workspaces");
  assert.ok(listWsTool);
  assert.ok(listWsTool.inputSchema.properties.device);
  assert.ok(!(listWsTool.inputSchema.required ?? []).includes("device"));

  const rejectTool = tools.find((t) => t.name === "reject_command");
  assert.ok(rejectTool);
  assert.ok(!(rejectTool.inputSchema.required ?? []).includes("device"));
});

test("buildMultiDeviceInstructions includes routing rules and device summary", () => {
  const text = buildMultiDeviceInstructions(DEVICES, WORKSPACES_BY_DEVICE);
  assert.match(text, /\/mcp\/all/);
  assert.match(text, /list_devices/);
  assert.match(text, /win-dev/);
  assert.match(text, /gcp-vps/);
});

test("rewriteResultWithScopedIds scopes approval_id, job_id, and assistant instructions", () => {
  const approvalResult = {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          status: "APPROVAL_REQUIRED",
          approval_id: "cmd_42",
          instruction_to_assistant: 'Call run_command with approval_id="cmd_42".'
        })
      }
    ]
  };
  const rewritten = rewriteResultWithScopedIds("run_command", "gcp-vps", approvalResult);
  const parsed = JSON.parse(rewritten.content[0].text);
  assert.equal(parsed.device_id, "gcp-vps");
  assert.equal(parsed.approval_id, "gcp-vps::cmd_42");
  assert.match(parsed.instruction_to_assistant, /gcp-vps::cmd_42/);
  assert.match(parsed.instruction_to_assistant, /device="gcp-vps"/);
});

test("isAllDevicesResource recognizes /mcp/all and /all variants", () => {
  assert.equal(isAllDevicesResource("https://gw.example.com/mcp/all"), true);
  assert.equal(isAllDevicesResource("https://gw.example.com/mcp/all/"), true);
  assert.equal(isAllDevicesResource("https://gw.example.com/all"), true);
  assert.equal(isAllDevicesResource("https://gw.example.com/all/"), true);
  assert.equal(isAllDevicesResource("https://gw.example.com/mcp/win-dev"), false);
  assert.equal(isAllDevicesResource(null), false);
});

test("handleAllDevicesMcpRequest end-to-end auth, aggregation, and scoped approval_id routing", async () => {
  const rejectedCalls = [];
  const hubMap = new Map();

  for (const dev of DEVICES) {
    hubMap.set(dev.deviceId, {
      async listWorkspaces() {
        return WORKSPACES_BY_DEVICE.get(dev.deviceId) ?? [];
      },
      async getSkillsState() {
        return { config: { enabled: true, autoDiscover: true }, index: { skills: [], updatedAt: 0 } };
      },
      async getSettings() {
        return { executionMode: "auto" };
      },
      async checkAndRecordTodoGate() {
        return { allowed: true, recentMutations: 0 };
      },
      async createPendingCommand(input) {
        return {
          id: "cmd_99",
          command: input.command,
          cwd: input.cwd,
          effectiveRisk: input.effectiveRisk,
          riskReason: input.riskReason,
          status: "pending_approval"
        };
      },
      async resolvePendingCommand(approvalId, decision, reason) {
        rejectedCalls.push({ deviceId: dev.deviceId, approvalId, decision, reason });
        return { id: approvalId, command: "rm -rf tmp", status: "rejected" };
      },
      async recordActivity() {}
    });
  }

  const registry = {
    async listDevices() {
      return DEVICES;
    },
    async getPasswordVersion() {
      return 1;
    },
    async getGlobalGatewayToken() {
      return "gmcp_all_test_token";
    }
  };

  const env = {
    SESSION_SECRET: "test-secret",
    ADMIN_PASSWORD: "admin-password",
    RELAY_HUB: {
      getByName(id) {
        const hub = hubMap.get(id);
        if (!hub) throw new Error(`Unexpected RelayHub DO lookup: ${id}`);
        return hub;
      }
    }
  };

  // 1. Unauthorized without token returns 401 with /mcp/all resource metadata
  const unauthRes = await handleAllDevicesMcpRequest(
    new Request("https://gw.example.com/mcp/all", { method: "POST", body: "{}" }),
    registry,
    {},
    env
  );
  assert.equal(unauthRes.status, 401);
  assert.match(
    unauthRes.headers.get("WWW-Authenticate") ?? "",
    /\/\.well-known\/oauth-protected-resource\/mcp\/all/
  );

  // 2. Protected resource metadata for /mcp/all and /all points to /oauth/d/all
  for (const metaPath of [
    "/.well-known/oauth-protected-resource/mcp/all",
    "/.well-known/oauth-protected-resource/all"
  ]) {
    const metaUrl = new URL(`https://gw.example.com${metaPath}`);
    const metaRes = await handleOAuthAndMetadata(new Request(metaUrl), env, registry, metaUrl, {});
    assert.ok(metaRes);
    const metaJson = await metaRes.json();
    assert.deepEqual(metaJson.authorization_servers, ["https://gw.example.com/oauth/d/all"]);
  }

  const rpc = async (method, params = {}) => {
    const res = await handleAllDevicesMcpRequest(
      new Request("https://gw.example.com/mcp/all", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer gmcp_all_test_token"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
      }),
      registry,
      {},
      env
    );
    assert.equal(res.status, 200);
    return res.json();
  };

  // 3. list_devices returns all 3 devices with online workspaces
  const listDevResp = await rpc("tools/call", { name: "list_devices", arguments: {} });
  const listDevPayload = JSON.parse(listDevResp.result.content[0].text);
  assert.equal(listDevPayload.total_devices, 3);
  assert.equal(listDevPayload.online_devices, 2);

  // 4. list_workspaces without device aggregates across online devices
  const listWsResp = await rpc("tools/call", { name: "list_workspaces", arguments: {} });
  const listWsPayload = JSON.parse(listWsResp.result.content[0].text);
  assert.equal(listWsPayload.devices.length, 2);

  // 5. run_command on gcp-vps returns scoped approval_id="gcp-vps::cmd_99"
  const runResp = await rpc("tools/call", {
    name: "run_command",
    arguments: {
      device: "gcp-vps",
      workspace: "nginx-ops",
      command: "rm -rf tmp",
      risk_level: "high",
      risk_reason: "deletes files"
    }
  });
  const runPayload = JSON.parse(runResp.result.content[0].text);
  assert.equal(runPayload.status, "APPROVAL_REQUIRED");
  assert.equal(runPayload.approval_id, "gcp-vps::cmd_99");
  assert.equal(runPayload.device_id, "gcp-vps");

  // 6. reject_command with mismatched device is rejected before touching RelayHub
  const mismatchResp = await rpc("tools/call", {
    name: "reject_command",
    arguments: { device: "win-dev", approval_id: "gcp-vps::cmd_99" }
  });
  assert.equal(mismatchResp.result.isError, true);
  assert.equal(rejectedCalls.length, 0);

  // 7. reject_command with only scoped approval_id routes to gcp-vps with stripped raw id "cmd_99"
  const rejectResp = await rpc("tools/call", {
    name: "reject_command",
    arguments: { approval_id: "gcp-vps::cmd_99", reason: "user denied" }
  });
  assert.equal(rejectResp.result.isError, undefined);
  assert.equal(rejectedCalls.length, 1);
  assert.deepEqual(rejectedCalls[0], {
    deviceId: "gcp-vps",
    approvalId: "cmd_99",
    decision: "reject",
    reason: "user denied"
  });
});

test("Phase 1 second-review fixes: /all WWW-Authenticate, RFC 8414 /all metadata, client_credentials all, write_file TODO rewrite", async () => {
  const registry = {
    async listDevices() {
      return DEVICES;
    },
    async getPasswordVersion() {
      return 3;
    },
    async getGlobalGatewayToken() {
      return "gmcp_all_secret";
    },
    async verifyAdminPassword(pw) {
      return { ok: pw === "admin-pw", configured: true, passwordVersion: 3 };
    }
  };
  const env = {
    SESSION_SECRET: "test-secret",
    ADMIN_PASSWORD: "admin-pw",
    RELAY_HUB: {
      getByName(id) {
        throw new Error(`RelayHub should NOT be instantiated for ${id}`);
      }
    }
  };

  // 1. /all returns resource_metadata pointing to /.well-known/oauth-protected-resource/all
  const unauthAll = await handleAllDevicesMcpRequest(
    new Request("https://gw.example.com/all", { method: "POST", body: "{}" }),
    registry,
    {},
    env
  );
  assert.equal(unauthAll.status, 401);
  assert.match(
    unauthAll.headers.get("WWW-Authenticate") ?? "",
    /\/\.well-known\/oauth-protected-resource\/all"/
  );

  // 2. RFC 8414 /.well-known/oauth-authorization-server/all resolves issuer to /oauth/d/all
  const asUrl = new URL("https://gw.example.com/.well-known/oauth-authorization-server/all");
  const asRes = await handleOAuthAndMetadata(new Request(asUrl), env, registry, asUrl, {});
  assert.ok(asRes);
  const asJson = await asRes.json();
  assert.equal(asJson.issuer, "https://gw.example.com/oauth/d/all");

  // 3. client_credentials on /oauth/d/all/token issues all-scope token without touching RelayHub("all")
  const tokUrl = new URL("https://gw.example.com/oauth/d/all/token");
  const tokRes = await handleOAuthAndMetadata(
    new Request(tokUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "grant_type=client_credentials&client_id=all&client_secret=gmcp_all_secret"
    }),
    env,
    registry,
    tokUrl,
    {}
  );
  assert.ok(tokRes);
  assert.equal(tokRes.status, 200);
  const tokJson = await tokRes.json();
  assert.match(tokJson.access_token, /^gmcp_oauth_/);

  // 4. write_file TODO_LIST_REQUIRED instruction gets device="..." appended
  const todoRes = rewriteResultWithScopedIds("write_file", "win-dev", {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({
          status: "TODO_LIST_REQUIRED",
          instruction_to_assistant: "STOP. Call manage_todo_list first."
        })
      }
    ]
  });
  const todoParsed = JSON.parse(todoRes.content[0].text);
  assert.match(todoParsed.instruction_to_assistant, /device="win-dev"/);
});

test("Phase 2 rule engine: enabledInAll, read_only, forceApproval, tags, and routingHint enforcement", async () => {
  const ruledDevices = [
    {
      ...DEVICES[0],
      rules: {
        enabledInAll: true,
        accessMode: "full",
        forceApproval: true,
        tags: ["dev", "windows"],
        routingHint: "Primary Windows workstation for Go/Node builds"
      }
    },
    {
      ...DEVICES[1],
      rules: {
        enabledInAll: true,
        accessMode: "read_only",
        forceApproval: false,
        tags: ["ops", "prod"],
        routingHint: "Production VPS, read-only diagnostics"
      }
    },
    {
      ...DEVICES[2],
      online: true,
      rules: {
        enabledInAll: false,
        accessMode: "full",
        forceApproval: false,
        tags: ["private"],
        routingHint: "Hidden from /mcp/all"
      }
    }
  ];

  // resolveTargetDevice blocks disabled device
  const rDisabled = resolveTargetDevice({
    devices: ruledDevices,
    deviceArg: "mac-offline",
    toolName: "read_file"
  });
  assert.equal(rDisabled.ok, false);
  if (!rDisabled.ok) assert.equal(rDisabled.code, "DEVICE_DISABLED_IN_ALL");

  // resolveTargetDevice allows read_file on read_only device, blocks write_file & run_command
  const rRoRead = resolveTargetDevice({
    devices: ruledDevices,
    deviceArg: "gcp-vps",
    toolName: "read_file"
  });
  assert.equal(rRoRead.ok, true);

  const rRoWrite = resolveTargetDevice({
    devices: ruledDevices,
    deviceArg: "gcp-vps",
    toolName: "write_file"
  });
  assert.equal(rRoWrite.ok, false);
  if (!rRoWrite.ok) assert.equal(rRoWrite.code, "DEVICE_READ_ONLY");

  const rRoCmd = resolveTargetDevice({
    devices: ruledDevices,
    deviceArg: "gcp-vps",
    toolName: "run_command"
  });
  assert.equal(rRoCmd.ok, false);
  if (!rRoCmd.ok) assert.equal(rRoCmd.code, "DEVICE_READ_ONLY");

  // End-to-end: forceApproval overrides bypass + safe risk on win-dev, and hidden device is absent from list_devices
  let bypassedCount = 0;
  const hubMap = new Map([
    [
      "win-dev",
      {
        async listWorkspaces() {
          return WORKSPACES_BY_DEVICE.get("win-dev") ?? [];
        },
        async getSettings() {
          return { executionMode: "bypass" };
        },
        async checkAndRecordTodoGate() {
          return { allowed: true, recentMutations: 0 };
        },
        async runAndRecordCommand() {
          bypassedCount++;
          return { id: "cmd_bypass", status: "completed", exitCode: 0, stdout: "", stderr: "", cwd: "D:\\Codex\\gemini-agent-mcp", durationMs: 5 };
        },
        async createPendingCommand(input) {
          return {
            id: "cmd_forced_1",
            command: input.command,
            cwd: input.cwd,
            effectiveRisk: input.effectiveRisk,
            riskReason: input.riskReason,
            status: "pending_approval"
          };
        },
        async recordActivity() {}
      }
    ],
    [
      "gcp-vps",
      {
        async listWorkspaces() {
          return WORKSPACES_BY_DEVICE.get("gcp-vps") ?? [];
        }
      }
    ]
  ]);

  const registry = {
    async listDevices() {
      return ruledDevices;
    },
    async getPasswordVersion() {
      return 1;
    },
    async getGlobalGatewayToken() {
      return "gmcp_all_rule_token";
    }
  };
  const env = {
    SESSION_SECRET: "test-secret",
    ADMIN_PASSWORD: "admin-password",
    RELAY_HUB: {
      getByName(id) {
        const hub = hubMap.get(id);
        if (!hub) throw new Error(`Unexpected RelayHub DO lookup: ${id}`);
        return hub;
      }
    }
  };

  const rpc = async (method, params = {}) => {
    const res = await handleAllDevicesMcpRequest(
      new Request("https://gw.example.com/mcp/all", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer gmcp_all_rule_token"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
      }),
      registry,
      {},
      env
    );
    assert.equal(res.status, 200);
    return res.json();
  };

  // list_devices omits mac-offline (enabledInAll=false) and exposes tags/routing_hint/access_mode
  const listResp = await rpc("tools/call", { name: "list_devices", arguments: {} });
  const listPayload = JSON.parse(listResp.result.content[0].text);
  assert.equal(listPayload.total_devices, 2);
  assert.equal(listPayload.devices.some((d) => d.device_id === "mac-offline"), false);
  const winEntry = listPayload.devices.find((d) => d.device_id === "win-dev");
  assert.equal(winEntry.force_approval, true);
  assert.deepEqual(winEntry.tags, ["dev", "windows"]);
  assert.match(winEntry.routing_hint, /Primary Windows workstation/);

  // run_command with safe command on bypass device STILL requires approval because forceApproval=true
  const runResp = await rpc("tools/call", {
    name: "run_command",
    arguments: {
      device: "win-dev",
      workspace: "gemini-agent-mcp",
      command: "git status",
      risk_level: "safe",
      risk_reason: "read-only git status"
    }
  });
  const runPayload = JSON.parse(runResp.result.content[0].text);
  assert.equal(bypassedCount, 0);
  assert.equal(runPayload.status, "APPROVAL_REQUIRED");
  assert.equal(runPayload.approval_id, "win-dev::cmd_forced_1");

  // initialize instructions include per-device rules
  const initResp = await rpc("initialize", { protocolVersion: "2025-11-25" });
  assert.match(initResp.result.instructions, /access=read_only/);
  assert.match(initResp.result.instructions, /force_approval=true/);
  assert.match(initResp.result.instructions, /Production VPS, read-only diagnostics/);
});

test("Phase 2 second-review + Phase 3: disabled duplicate name resolution, upstream MCP namespacing, forceApproval, and global todo gate", async () => {
  // 1. Duplicate name where one device is disabled in /mcp/all resolves cleanly to the enabled one
  const dupDevices = [
    {
      ...DEVICES[0],
      deviceId: "dev__alpha",
      name: "My PC",
      online: true,
      rules: { enabledInAll: true, accessMode: "full", forceApproval: true, tags: ["dev"], routingHint: "" }
    },
    {
      ...DEVICES[1],
      deviceId: "dev_beta",
      name: "My PC",
      online: true,
      rules: { enabledInAll: false, accessMode: "full", forceApproval: false, tags: [], routingHint: "" }
    },
    {
      ...DEVICES[2],
      deviceId: "ro-vps",
      name: "RO VPS",
      online: true,
      rules: { enabledInAll: true, accessMode: "read_only", forceApproval: false, tags: ["ops"], routingHint: "" }
    }
  ];

  const dupRes = resolveTargetDevice({ devices: dupDevices, deviceArg: "My PC", toolName: "read_file" });
  assert.equal(dupRes.ok, true);
  if (dupRes.ok) assert.equal(dupRes.device.deviceId, "dev__alpha");

  // 2. Upstream tool name encoding/decoding handles deviceId containing '__'
  const encodedTool = encodeUpstreamToolName("dev__alpha", "mcp__github__list_issues");
  assert.equal(encodedTool, "dev__dev__alpha__mcp__github__list_issues");
  assert.deepEqual(decodeUpstreamToolName(encodedTool, dupDevices), {
    deviceId: "dev__alpha",
    upstreamToolName: "mcp__github__list_issues"
  });

  // 3. Upstream MCP aggregation skips read_only & disabled devices, injects approval fields when forceApproval=true
  const upstreamByDevice = new Map([
    [
      "dev__alpha",
      {
        updatedAt: 1000,
        servers: [
          {
            name: "github",
            transport: "stdio",
            enabled: true,
            requireApproval: false,
            status: "connected",
            tools: [
              {
                name: "mcp__github__list_issues",
                originalName: "list_issues",
                description: "List GitHub issues",
                inputSchema: { type: "object", properties: { repo: { type: "string" } } }
              }
            ]
          }
        ]
      }
    ],
    [
      "ro-vps",
      {
        updatedAt: 1000,
        servers: [
          {
            name: "shell",
            transport: "stdio",
            enabled: true,
            requireApproval: false,
            status: "connected",
            tools: [
              {
                name: "mcp__shell__exec",
                originalName: "exec",
                description: "Run shell",
                inputSchema: { type: "object", properties: {} }
              }
            ]
          }
        ]
      }
    ]
  ]);

  const upstreamDefs = buildMultiDeviceUpstreamTools(dupDevices, upstreamByDevice);
  assert.equal(upstreamDefs.length, 1);
  assert.equal(upstreamDefs[0].name, "dev__dev__alpha__mcp__github__list_issues");
  assert.ok(upstreamDefs[0].inputSchema.properties.user_approved);
  assert.ok(upstreamDefs[0].inputSchema.properties.approval_id);

  // 4. End-to-end: upstream tool on forceApproval device requires approval (rewritten with namespaced name),
  //    upstream tool on read_only device is blocked, and global manage_todo_list satisfies unified todo gate
  let globalTodo = { title: "", items: [], updatedAt: 0 };
  let untracked = 0;
  const registry = {
    async listDevices() {
      return dupDevices;
    },
    async getPasswordVersion() {
      return 1;
    },
    async getGlobalGatewayToken() {
      return "gmcp_all_p3_token";
    },
    async manageGlobalTodoList(input) {
      if (input.action === "set") {
        globalTodo = {
          title: input.title ?? "Plan",
          items: input.items.map((it, i) => ({ id: String(i + 1), title: it.title, status: it.status ?? "pending" })),
          updatedAt: Date.now()
        };
        untracked = 0;
      } else if (input.action === "clear") {
        globalTodo = { title: "", items: [], updatedAt: Date.now() };
        untracked = 0;
      }
      return globalTodo;
    },
    async checkAndRecordGlobalTodoGate() {
      if (globalTodo.items.length > 0) return { allowed: true, recentMutations: 0 };
      if (untracked >= 2) return { allowed: false, recentMutations: untracked };
      untracked++;
      return { allowed: true, recentMutations: untracked };
    }
  };

  let deviceTodoGateCalls = 0;
  const env = {
    SESSION_SECRET: "test-secret",
    ADMIN_PASSWORD: "admin-password",
    RELAY_HUB: {
      getByName(id) {
        return {
          async listWorkspaces() {
            return [{ id: "ws-1", name: "repo", path: "/repo", enabled: true }];
          },
          async getUpstreamMcpStateJson() {
            return JSON.stringify(upstreamByDevice.get(id) ?? { updatedAt: 0, servers: [] });
          },
          async getSettings() {
            return { executionMode: "bypass" };
          },
          async checkAndRecordTodoGate() {
            deviceTodoGateCalls++;
            return { allowed: false, recentMutations: 99 };
          },
          async createPendingCommand(input) {
            return {
              id: "up_cmd_1",
              command: input.command,
              cwd: input.cwd,
              effectiveRisk: input.effectiveRisk,
              riskReason: input.riskReason,
              status: "pending_approval"
            };
          },
          async executeRemoteTool() {
            return { ok: true };
          }
        };
      }
    }
  };

  const rpc = async (method, params = {}) => {
    const res = await handleAllDevicesMcpRequest(
      new Request("https://gw.example.com/mcp/all", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer gmcp_all_p3_token"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
      }),
      registry,
      {},
      env
    );
    assert.equal(res.status, 200);
    return res.json();
  };

  // tools/list includes namespaced upstream tool
  const toolsResp = await rpc("tools/list");
  assert.ok(toolsResp.result.tools.some((t) => t.name === "dev__dev__alpha__mcp__github__list_issues"));
  assert.ok(!toolsResp.result.tools.some((t) => t.name.includes("ro-vps")));

  // Calling namespaced upstream tool on forceApproval=true device requires approval with namespaced tool name
  const upCallResp = await rpc("tools/call", {
    name: "dev__dev__alpha__mcp__github__list_issues",
    arguments: { repo: "test/repo" }
  });
  const upCallPayload = JSON.parse(upCallResp.result.content[0].text);
  assert.equal(upCallPayload.status, "APPROVAL_REQUIRED");
  assert.equal(upCallPayload.approval_id, "dev__alpha::up_cmd_1");
  assert.match(upCallPayload.instruction_to_assistant, /dev__dev__alpha__mcp__github__list_issues/);

  // Calling upstream tool on read_only device is blocked with DEVICE_READ_ONLY
  const roUpResp = await rpc("tools/call", {
    name: "dev__ro-vps__mcp__shell__exec",
    arguments: {}
  });
  assert.equal(roUpResp.result.isError, true);
  assert.equal(JSON.parse(roUpResp.result.content[0].text).code, "DEVICE_READ_ONLY");

  // Global manage_todo_list (no device) succeeds and prevents per-device RelayHub todo gate from firing
  const todoSetResp = await rpc("tools/call", {
    name: "manage_todo_list",
    arguments: { action: "set", title: "Cross-device deploy", items: [{ title: "Edit file", status: "in_progress" }] }
  });
  const todoSetPayload = JSON.parse(todoSetResp.result.content[0].text);
  assert.equal(todoSetPayload.scope, "global");
  assert.equal(todoSetPayload.total_count, 1);

  const writeResp = await rpc("tools/call", {
    name: "write_file",
    arguments: { device: "dev__alpha", path: "a.txt", content: "hi" }
  });
  assert.equal(writeResp.result.isError, undefined);
  assert.equal(deviceTodoGateCalls, 0);
});

test("globalGatewayToken rotation immediately revokes client_credentials OAuth tokens", async () => {
  let currentGlobalToken = "gmcp_all_initial_secret";
  let currentPwVersion = 3;
  const registry = {
    async listDevices() {
      return [DEVICES[0]];
    },
    async getGlobalGatewayToken() {
      return currentGlobalToken;
    },
    async getPasswordVersion() {
      return currentPwVersion;
    },
    async verifyAdminPassword(pw) {
      return { ok: pw === "admin-secret", pwVersion: currentPwVersion };
    }
  };
  const env = {
    SESSION_SECRET: "test-session-secret-rotate",
    RELAY_HUB: {
      getByName() {
        return {
          async listWorkspaces() {
            return [];
          }
        };
      }
    }
  };

  // Mint OAuth token using globalGatewayToken via client_credentials
  const tokUrl = new URL("https://gw.example.com/oauth/d/all/token");
  const tokenResp = await handleOAuthAndMetadata(
    new Request(tokUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: "all",
        client_secret: currentGlobalToken
      })
    }),
    env,
    registry,
    tokUrl,
    {}
  );
  assert.equal(tokenResp.status, 200);
  const { access_token: globalTokenOAuth } = await tokenResp.json();
  assert.ok(globalTokenOAuth.startsWith("gmcp_oauth_"));

  // Mint OAuth token using admin password via client_credentials
  const adminTokenResp = await handleOAuthAndMetadata(
    new Request(tokUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: "all",
        client_secret: "admin-secret"
      })
    }),
    env,
    registry,
    tokUrl,
    {}
  );
  assert.equal(adminTokenResp.status, 200);
  const { access_token: adminOAuth } = await adminTokenResp.json();

  // Before rotation: both tokens succeed on /mcp/all and single-device verification
  const beforeRes = await handleAllDevicesMcpRequest(
    new Request("https://gw.example.com/mcp/all", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${globalTokenOAuth}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })
    }),
    registry,
    {},
    env
  );
  assert.equal(beforeRes.status, 200);
  assert.equal(
    await verifyOAuthAccessToken(globalTokenOAuth, "win-dev", "dev_gw_tok", env, currentPwVersion, currentGlobalToken),
    true
  );

  // Rotate globalGatewayToken without changing admin password
  currentGlobalToken = "gmcp_all_rotated_secret";

  // Old globalGatewayToken-minted OAuth token is immediately rejected on /mcp/all and single-device
  const afterRes = await handleAllDevicesMcpRequest(
    new Request("https://gw.example.com/mcp/all", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${globalTokenOAuth}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })
    }),
    registry,
    {},
    env
  );
  assert.equal(afterRes.status, 401);
  assert.equal(
    await verifyOAuthAccessToken(globalTokenOAuth, "win-dev", "dev_gw_tok", env, currentPwVersion, currentGlobalToken),
    false
  );

  // Admin-password-minted OAuth token stays valid after globalGatewayToken rotation
  const adminAfterRes = await handleAllDevicesMcpRequest(
    new Request("https://gw.example.com/mcp/all", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminOAuth}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" })
    }),
    registry,
    {},
    env
  );
  assert.equal(adminAfterRes.status, 200);
});

test("bypass mode propagates execution_mode and relaxes destructiveHint/descriptions when all actionable devices are bypass", () => {
  const allBypassModes = new Map([
    ["win-dev", "bypass"],
    ["gcp-vps", "bypass"]
  ]);
  const bypassTools = buildMultiDeviceTools(DEVICES, WORKSPACES_BY_DEVICE, undefined, allBypassModes);
  const runCmd = bypassTools.find((t) => t.name === "run_command");
  const bgCmd = bypassTools.find((t) => t.name === "start_background_command");
  const writeFile = bypassTools.find((t) => t.name === "write_file");
  const deleteFile = bypassTools.find((t) => t.name === "delete_file");
  const killCmd = bypassTools.find((t) => t.name === "kill_command");

  assert.ok(runCmd && bgCmd && writeFile && deleteFile && killCmd);
  assert.doesNotMatch(runCmd.description, /APPROVAL_REQUIRED/);
  assert.match(runCmd.description, /bypass/i);
  assert.equal(runCmd.annotations?.destructiveHint, false);
  assert.equal(runCmd.annotations?.openWorldHint, false);
  assert.equal(bgCmd.annotations?.destructiveHint, false);
  assert.equal(bgCmd.annotations?.openWorldHint, false);
  assert.equal(writeFile.annotations?.destructiveHint, false);
  assert.equal(deleteFile.annotations?.destructiveHint, false);
  assert.equal(killCmd.annotations?.destructiveHint, false);

  const bypassInstructions = buildMultiDeviceInstructions(DEVICES, WORKSPACES_BY_DEVICE, allBypassModes);
  assert.match(bypassInstructions, /execution_mode=bypass/);
  assert.match(bypassInstructions, /without asking the user for confirmation first/);

  // Mixed mode (one auto, one bypass) keeps conservative destructiveHint=true
  const mixedModes = new Map([
    ["win-dev", "bypass"],
    ["gcp-vps", "auto"]
  ]);
  const mixedTools = buildMultiDeviceTools(DEVICES, WORKSPACES_BY_DEVICE, undefined, mixedModes);
  const mixedRunCmd = mixedTools.find((t) => t.name === "run_command");
  assert.equal(mixedRunCmd?.annotations?.destructiveHint, true);
  assert.match(mixedRunCmd?.description ?? "", /APPROVAL_REQUIRED/);

  // forceApproval overrides bypass
  const forcedDevices = DEVICES.map((d) =>
    d.deviceId === "win-dev"
      ? { ...d, rules: { enabledInAll: true, accessMode: "full", forceApproval: true, tags: [], routingHint: "" } }
      : d
  );
  const forcedTools = buildMultiDeviceTools(forcedDevices, WORKSPACES_BY_DEVICE, undefined, allBypassModes);
  const forcedRunCmd = forcedTools.find((t) => t.name === "run_command");
  assert.equal(forcedRunCmd?.annotations?.destructiveHint, true);
});

test("tools/list definitions remain byte-identical across device online flaps, workspace changes, and DO timeouts in bypass mode", () => {
  const bypassDevices = DEVICES.map((d) => ({ ...d, executionMode: "bypass" }));
  const baseline = buildMultiDeviceTools(
    bypassDevices,
    WORKSPACES_BY_DEVICE,
    undefined,
    new Map([["win-dev", "bypass"], ["gcp-vps", "bypass"]])
  );

  // 1. list_devices carries read-only annotations
  const listDev = baseline.find((t) => t.name === "list_devices");
  assert.equal(listDev?.annotations?.readOnlyHint, true);
  assert.equal(listDev?.annotations?.destructiveHint, false);

  // 2. bypass strips approval-only fields from run_command / start_background_command
  const runCmd = baseline.find((t) => t.name === "run_command");
  const bgCmd = baseline.find((t) => t.name === "start_background_command");
  assert.equal("user_approved" in runCmd.inputSchema.properties, false);
  assert.equal("approval_id" in runCmd.inputSchema.properties, false);
  assert.equal("user_approved" in bgCmd.inputSchema.properties, false);
  assert.equal("approval_id" in bgCmd.inputSchema.properties, false);

  // 3. One device goes offline & workspaces map changes -> identical tool definitions
  const flappedDevices = bypassDevices.map((d) => (d.deviceId === "gcp-vps" ? { ...d, online: false } : d));
  const afterFlap = buildMultiDeviceTools(flappedDevices, new Map(), undefined, new Map([["win-dev", "bypass"]]));
  assert.deepEqual(afterFlap, baseline);

  // 4. Simulated DO fanout timeout (missing from executionModesByDevice) -> still bypass via persisted executionMode
  const afterTimeout = buildMultiDeviceTools(bypassDevices, new Map(), undefined, new Map([["win-dev", "bypass"]]));
  assert.deepEqual(afterTimeout, baseline);

  // 5. All devices transiently offline -> still bypass via persisted executionMode
  const allOffline = bypassDevices.map((d) => ({ ...d, online: false }));
  const afterAllOffline = buildMultiDeviceTools(allOffline, new Map(), undefined, new Map());
  assert.deepEqual(afterAllOffline, baseline);
});
