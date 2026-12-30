import {
  MCP_TOOLS,
  type DeviceRoutingRule,
  type DeviceSummary,
  type McpToolDefinition,
  type Workspace
} from "@gemini-mcp/shared";
import type { McpToolCallResult } from "./mcp.js";

export const ALL_DEVICES_ID = "all";
export const SCOPED_ID_SEPARATOR = "::";

export const MUTATING_TOOLS = new Set([
  "write_file",
  "edit_file",
  "delete_file",
  "run_command",
  "start_background_command"
]);

export const READ_ONLY_BLOCKED_TOOLS = new Set([
  ...MUTATING_TOOLS,
  "kill_command"
]);

export const AGGREGATABLE_READ_TOOLS = new Set([
  "list_workspaces",
  "list_skills",
  "get_system_info"
]);

export const SCOPED_ID_TOOLS = new Set([
  "reject_command",
  "get_command_output",
  "kill_command"
]);

export const OPTIONAL_DEVICE_TOOLS = new Set([
  ...AGGREGATABLE_READ_TOOLS,
  ...SCOPED_ID_TOOLS,
  "manage_todo_list"
]);

export const DEFAULT_DEVICE_ROUTING_RULE: DeviceRoutingRule = {
  enabledInAll: true,
  accessMode: "full",
  forceApproval: false,
  tags: [],
  routingHint: ""
};

export function getEffectiveDeviceRules(device: DeviceSummary): DeviceRoutingRule {
  if (!device.rules) {
    return { ...DEFAULT_DEVICE_ROUTING_RULE, tags: [] };
  }
  return {
    enabledInAll: device.rules.enabledInAll !== false,
    accessMode:
      device.rules.accessMode === "read_only" || device.rules.accessMode === "disabled"
        ? device.rules.accessMode
        : "full",
    forceApproval: device.rules.forceApproval === true,
    tags: Array.isArray(device.rules.tags) ? device.rules.tags : [],
    routingHint: typeof device.rules.routingHint === "string" ? device.rules.routingHint : ""
  };
}

export function isDeviceExposedInAll(device: DeviceSummary): boolean {
  const rules = getEffectiveDeviceRules(device);
  return rules.enabledInAll && rules.accessMode !== "disabled";
}

export function encodeScopedId(deviceId: string, rawId: string): string {
  const cleanDevice = deviceId.trim();
  const cleanRaw = rawId.trim();
  if (!cleanDevice || !cleanRaw) {
    return cleanRaw;
  }
  const prefix = `${cleanDevice}${SCOPED_ID_SEPARATOR}`;
  if (cleanRaw.startsWith(prefix)) {
    return cleanRaw;
  }
  return `${prefix}${cleanRaw}`;
}

export function decodeScopedId(scopedId: string): { deviceId: string; rawId: string } | null {
  const trimmed = scopedId.trim();
  const idx = trimmed.indexOf(SCOPED_ID_SEPARATOR);
  if (idx <= 0) {
    return null;
  }
  const deviceId = trimmed.slice(0, idx).trim();
  const rawId = trimmed.slice(idx + SCOPED_ID_SEPARATOR.length).trim();
  if (!deviceId || !rawId) {
    return null;
  }
  return { deviceId, rawId };
}

export interface DeviceCandidateSummary {
  device_id: string;
  name: string;
  hostname: string;
  platform: string;
  online: boolean;
  access_mode: DeviceRoutingRule["accessMode"];
  force_approval: boolean;
  tags: string[];
  routing_hint: string;
}

export type DeviceResolutionResult =
  | {
      ok: true;
      device: DeviceSummary;
      rules: DeviceRoutingRule;
      inferredBy: "device_id" | "name" | "hostname" | "unique_workspace" | "single_online";
    }
  | {
      ok: false;
      code:
        | "DEVICE_REQUIRED"
        | "DEVICE_NOT_FOUND"
        | "AMBIGUOUS_DEVICE"
        | "DEVICE_OFFLINE"
        | "DEVICE_DISABLED_IN_ALL"
        | "DEVICE_READ_ONLY"
        | "AMBIGUOUS_WORKSPACE"
        | "NO_ONLINE_DEVICES";
      error: string;
      candidates?: DeviceCandidateSummary[];
    };

function toCandidateSummary(d: DeviceSummary): DeviceCandidateSummary {
  const rules = getEffectiveDeviceRules(d);
  return {
    device_id: d.deviceId,
    name: d.name,
    hostname: d.hostname,
    platform: d.platform,
    online: d.online,
    access_mode: rules.accessMode,
    force_approval: rules.forceApproval,
    tags: rules.tags,
    routing_hint: rules.routingHint
  };
}

export function formatDevicesHint(
  devices: DeviceSummary[],
  workspacesByDevice?: Map<string, Workspace[]>
): string {
  const exposed = devices.filter(isDeviceExposedInAll);
  if (exposed.length === 0) {
    return "(no devices enabled for /mcp/all)";
  }
  return exposed
    .map((d) => {
      const rules = getEffectiveDeviceRules(d);
      const status = d.online ? "online" : "offline";
      const enabledWs = (workspacesByDevice?.get(d.deviceId) ?? []).filter((w) => w.enabled);
      const wsPart =
        enabledWs.length > 0 ? `, workspaces: ${enabledWs.map((w) => w.name).join(", ")}` : "";
      const namePart = d.name && d.name !== d.deviceId ? ` "${d.name}"` : "";
      const platformPart = d.platform ? `, ${d.platform}` : "";
      const modePart =
        rules.accessMode === "read_only"
          ? ", read-only"
          : rules.forceApproval
            ? ", force-approval"
            : "";
      const tagsPart = rules.tags.length > 0 ? `, tags: [${rules.tags.join(", ")}]` : "";
      const hintPart = rules.routingHint ? `, rule: ${rules.routingHint}` : "";
      return `${d.deviceId}${namePart} (${status}${platformPart}${modePart}${tagsPart}${wsPart}${hintPart})`;
    })
    .join("; ");
}

function checkDeviceToolPolicy(
  target: DeviceSummary,
  toolName: string,
  exposedDevices: DeviceSummary[]
): DeviceResolutionResult | null {
  const rules = getEffectiveDeviceRules(target);
  if (!rules.enabledInAll || rules.accessMode === "disabled") {
    return {
      ok: false,
      code: "DEVICE_DISABLED_IN_ALL",
      error: `Device '${target.deviceId}' (${target.name}) is disabled for the unified /mcp/all endpoint by server rules.`,
      candidates: exposedDevices.filter((d) => d.online).map(toCandidateSummary)
    };
  }
  if (!target.online) {
    return {
      ok: false,
      code: "DEVICE_OFFLINE",
      error: `Target device '${target.deviceId}' (${target.name}) is currently offline.`,
      candidates: exposedDevices.filter((d) => d.online).map(toCandidateSummary)
    };
  }
  if (rules.accessMode === "read_only" && READ_ONLY_BLOCKED_TOOLS.has(toolName)) {
    return {
      ok: false,
      code: "DEVICE_READ_ONLY",
      error: `Tool '${toolName}' is blocked on device '${target.deviceId}' (${target.name}) because its /mcp/all access policy is 'read_only'.`,
      candidates: exposedDevices
        .filter((d) => d.online && getEffectiveDeviceRules(d).accessMode === "full")
        .map(toCandidateSummary)
    };
  }
  return null;
}

export function resolveTargetDevice(params: {
  devices: DeviceSummary[];
  deviceArg?: unknown;
  workspaceArg?: unknown;
  workspacesByDevice?: Map<string, Workspace[]>;
  toolName: string;
}): DeviceResolutionResult {
  const { devices, deviceArg, workspaceArg, workspacesByDevice, toolName } = params;
  const rawDevice = typeof deviceArg === "string" ? deviceArg.trim() : "";
  const rawWorkspace = typeof workspaceArg === "string" ? workspaceArg.trim() : "";
  const exposedDevices = devices.filter(isDeviceExposedInAll);
  const onlineExposed = exposedDevices.filter((d) => d.online);
  const isMutating = MUTATING_TOOLS.has(toolName);

  if (rawDevice) {
    const exactId = devices.find((d) => d.deviceId === rawDevice);
    const matchedList = exactId
      ? [exactId]
      : (() => {
          const lower = rawDevice.toLowerCase();
          const ciId = devices.filter((d) => d.deviceId.toLowerCase() === lower);
          if (ciId.length > 0) return ciId;
          const byName = devices.filter((d) => d.name.toLowerCase() === lower);
          if (byName.length > 0) return byName;
          return devices.filter((d) => d.hostname && d.hostname.toLowerCase() === lower);
        })();

    if (matchedList.length === 0) {
      return {
        ok: false,
        code: "DEVICE_NOT_FOUND",
        error: `Device '${rawDevice}' was not found. Call list_devices to see available devices.`,
        candidates: exposedDevices.map(toCandidateSummary)
      };
    }

    if (matchedList.length > 1) {
      return {
        ok: false,
        code: "AMBIGUOUS_DEVICE",
        error: `Device selector '${rawDevice}' matches multiple devices. Specify an exact device_id.`,
        candidates: matchedList.filter(isDeviceExposedInAll).map(toCandidateSummary)
      };
    }

    const target = matchedList[0]!;
    const policyErr = checkDeviceToolPolicy(target, toolName, exposedDevices);
    if (policyErr) {
      return policyErr;
    }

    const inferredBy =
      target.deviceId.toLowerCase() === rawDevice.toLowerCase()
        ? "device_id"
        : target.name.toLowerCase() === rawDevice.toLowerCase()
          ? "name"
          : "hostname";
    return {
      ok: true,
      device: target,
      rules: getEffectiveDeviceRules(target),
      inferredBy
    };
  }

  // No explicit device argument provided
  if (onlineExposed.length === 0) {
    return {
      ok: false,
      code: "NO_ONLINE_DEVICES",
      error: "No devices enabled for /mcp/all are currently online. Connect a local client or enable a device in WebUI.",
      candidates: exposedDevices.map(toCandidateSummary)
    };
  }

  // For read-only tools, allow resolving by globally unique enabled workspace name/id
  if (!isMutating && rawWorkspace && workspacesByDevice) {
    const wsLower = rawWorkspace.toLowerCase();
    const matchingDevices = onlineExposed.filter((d) => {
      const wsList = (workspacesByDevice.get(d.deviceId) ?? []).filter((w) => w.enabled);
      return wsList.some(
        (w) => w.id.toLowerCase() === wsLower || w.name.toLowerCase() === wsLower
      );
    });
    if (matchingDevices.length === 1) {
      const target = matchingDevices[0]!;
      const policyErr = checkDeviceToolPolicy(target, toolName, exposedDevices);
      if (policyErr) return policyErr;
      return {
        ok: true,
        device: target,
        rules: getEffectiveDeviceRules(target),
        inferredBy: "unique_workspace"
      };
    }
    if (matchingDevices.length > 1) {
      return {
        ok: false,
        code: "AMBIGUOUS_WORKSPACE",
        error: `Workspace '${rawWorkspace}' exists on multiple online devices. Specify the 'device' parameter explicitly.`,
        candidates: matchingDevices.map(toCandidateSummary)
      };
    }
  }

  // Only allow implicit fallback to a single online device when:
  // - only 1 exposed device exists in total, OR
  // - it is a read-only / non-mutating tool and only 1 exposed device is online
  if (onlineExposed.length === 1 && (exposedDevices.length === 1 || !isMutating)) {
    const target = onlineExposed[0]!;
    const policyErr = checkDeviceToolPolicy(target, toolName, exposedDevices);
    if (policyErr) return policyErr;
    return {
      ok: true,
      device: target,
      rules: getEffectiveDeviceRules(target),
      inferredBy: "single_online"
    };
  }

  return {
    ok: false,
    code: "DEVICE_REQUIRED",
    error: `Missing required 'device' parameter for '${toolName}'. Multiple devices are enabled; specify device_id, name, or hostname (call list_devices if unsure).`,
    candidates: exposedDevices.map(toCandidateSummary)
  };
}

export const LIST_DEVICES_TOOL: McpToolDefinition = {
  name: "list_devices",
  description:
    "List all devices enabled on this unified multi-device gateway (/mcp/all), including each device's device_id, name, hostname, platform, online status, access_mode, force_approval, tags, routing_hint, and enabled workspaces. Call this first whenever you need to choose which device to operate on.",
  inputSchema: {
    type: "object",
    properties: {
      include_offline: {
        type: "boolean",
        description: "Include offline devices in the result (default true)."
      }
    }
  }
};

export function buildMultiDeviceTools(
  devices: DeviceSummary[],
  workspacesByDevice: Map<string, Workspace[]>
): McpToolDefinition[] {
  const exposed = devices.filter(isDeviceExposedInAll);
  const devicesHint = formatDevicesHint(exposed, workspacesByDevice);
  const requireDeviceInSchema = exposed.length > 1;

  const builtIns = MCP_TOOLS.map((tool) => {
    const existingProps =
      tool.inputSchema.properties && typeof tool.inputSchema.properties === "object"
        ? (tool.inputSchema.properties as Record<string, unknown>)
        : {};
    const existingRequired = Array.isArray(tool.inputSchema.required)
      ? [...tool.inputSchema.required]
      : [];

    const isOptionalDevice = OPTIONAL_DEVICE_TOOLS.has(tool.name);
    const shouldRequireDevice = !isOptionalDevice && (requireDeviceInSchema || MUTATING_TOOLS.has(tool.name));
    if (shouldRequireDevice && !existingRequired.includes("device")) {
      existingRequired.unshift("device");
    }

    const deviceParamDesc = isOptionalDevice
      ? `Optional target device (device_id, name, or hostname). Omit on read-only aggregate tools to query all online devices, or omit when passing a device-scoped approval_id/job_id. Devices: ${devicesHint}`
      : `Target device identifier (device_id, name, or hostname). Call list_devices first if unsure. Devices: ${devicesHint}`;

    const suffix = `\n[Multi-Device Gateway] Devices: ${devicesHint}`;

    return {
      ...tool,
      description: `${tool.description}${suffix}`,
      inputSchema: {
        ...tool.inputSchema,
        properties: {
          device: {
            type: "string",
            description: deviceParamDesc
          },
          ...existingProps
        },
        ...(existingRequired.length > 0 ? { required: existingRequired } : {})
      }
    };
  });

  return [LIST_DEVICES_TOOL, ...builtIns];
}

export function buildMultiDeviceInstructions(
  devices: DeviceSummary[],
  workspacesByDevice: Map<string, Workspace[]>
): string {
  const exposed = devices.filter(isDeviceExposedInAll);
  const devicesHint = formatDevicesHint(exposed, workspacesByDevice);
  const ruleLines = exposed
    .map((d) => {
      const r = getEffectiveDeviceRules(d);
      const parts: string[] = [`access=${r.accessMode}`];
      if (r.forceApproval) parts.push("force_approval=true");
      if (r.tags.length > 0) parts.push(`tags=[${r.tags.join(", ")}]`);
      if (r.routingHint) parts.push(`hint="${r.routingHint}"`);
      return `- ${d.deviceId} (${d.name}, ${d.platform || "unknown"}, ${d.online ? "online" : "offline"}): ${parts.join(", ")}`;
    })
    .join("\n");

  return [
    "Unified multi-device local-machine coding harness connected via WebSocket Relay (/mcp/all).",
    "Multi-device routing rules:",
    "1. Call list_devices first whenever you are unsure which machine has the target repository, OS, or tool.",
    "2. Always pass the 'device' parameter (device_id, name, or hostname) for workspace, file, git, skill, and command operations.",
    "3. Strictly respect each device's access_mode ('read_only' devices forbid writes/commands), force_approval policy, tags, and routing_hint.",
    "4. Never guess or silently switch devices for mutating operations (write_file, edit_file, delete_file, run_command, start_background_command). If the user's target device is ambiguous, ask the user before acting.",
    "5. Keep device-scoped approval_id and job_id values verbatim when following up with run_command, start_background_command, reject_command, get_command_output, or kill_command.",
    "6. Simple 1-2 step tasks need no todo list; for multi-step/long tasks (3+ steps, multi-file changes, refactors), create a checklist with manage_todo_list (action='set') on the target device, update as you progress, and call action='clear' when finished. Whenever run_command or start_background_command returns APPROVAL_REQUIRED, ask the user to reply '允许' or '拒绝'.",
    "",
    `Active devices summary: ${devicesHint}`,
    ...(ruleLines ? ["", "Per-device rules:", ruleLines] : [])
  ].join("\n");
}

export function rewriteResultWithScopedIds(
  toolName: string,
  deviceId: string,
  result: McpToolCallResult
): McpToolCallResult {
  if (!result.content || result.content.length === 0) {
    return result;
  }
  const first = result.content[0];
  if (!first || first.type !== "text") {
    return result;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(first.text);
  } catch {
    return result;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return result;
  }

  const obj = { ...(parsed as Record<string, unknown>) };
  let mutated = false;

  if (!("device_id" in obj)) {
    obj.device_id = deviceId;
    mutated = true;
  }

  if (typeof obj.approval_id === "string" && obj.approval_id.trim()) {
    const rawApprovalId = obj.approval_id.trim();
    const scopedApprovalId = encodeScopedId(deviceId, rawApprovalId);
    obj.approval_id = scopedApprovalId;
    mutated = true;

    if (typeof obj.instruction_to_assistant === "string") {
      let updatedInstruction = obj.instruction_to_assistant.split(rawApprovalId).join(scopedApprovalId);
      if (!updatedInstruction.includes(`device="${deviceId}"`)) {
        updatedInstruction += ` Target device: device="${deviceId}".`;
      }
      obj.instruction_to_assistant = updatedInstruction;
    }
  }

  if (typeof obj.job_id === "string" && obj.job_id.trim()) {
    obj.job_id = encodeScopedId(deviceId, obj.job_id.trim());
    mutated = true;
  }

  if (MUTATING_TOOLS.has(toolName)) {
    if (obj.status === "TODO_LIST_REQUIRED" && typeof obj.instruction_to_assistant === "string") {
      if (!obj.instruction_to_assistant.includes(`device="${deviceId}"`)) {
        obj.instruction_to_assistant += ` Pass device="${deviceId}" when calling manage_todo_list.`;
        mutated = true;
      }
    }
  }

  if (!mutated) {
    return result;
  }

  return {
    ...result,
    content: [{ type: "text", text: JSON.stringify(obj, null, 2) }, ...result.content.slice(1)]
  };
}
