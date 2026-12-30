import {
  MCP_TOOLS,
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
}

export type DeviceResolutionResult =
  | {
      ok: true;
      device: DeviceSummary;
      inferredBy: "device_id" | "name" | "hostname" | "unique_workspace" | "single_online";
    }
  | {
      ok: false;
      code:
        | "DEVICE_REQUIRED"
        | "DEVICE_NOT_FOUND"
        | "AMBIGUOUS_DEVICE"
        | "DEVICE_OFFLINE"
        | "AMBIGUOUS_WORKSPACE"
        | "NO_ONLINE_DEVICES";
      error: string;
      candidates?: DeviceCandidateSummary[];
    };

function toCandidateSummary(d: DeviceSummary): DeviceCandidateSummary {
  return {
    device_id: d.deviceId,
    name: d.name,
    hostname: d.hostname,
    platform: d.platform,
    online: d.online
  };
}

export function formatDevicesHint(
  devices: DeviceSummary[],
  workspacesByDevice?: Map<string, Workspace[]>
): string {
  if (devices.length === 0) {
    return "(no devices registered yet)";
  }
  return devices
    .map((d) => {
      const status = d.online ? "online" : "offline";
      const enabledWs = (workspacesByDevice?.get(d.deviceId) ?? []).filter((w) => w.enabled);
      const wsPart =
        enabledWs.length > 0 ? `, workspaces: ${enabledWs.map((w) => w.name).join(", ")}` : "";
      const namePart = d.name && d.name !== d.deviceId ? ` "${d.name}"` : "";
      const platformPart = d.platform ? `, ${d.platform}` : "";
      return `${d.deviceId}${namePart} (${status}${platformPart}${wsPart})`;
    })
    .join("; ");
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
  const onlineDevices = devices.filter((d) => d.online);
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
        candidates: devices.map(toCandidateSummary)
      };
    }

    if (matchedList.length > 1) {
      return {
        ok: false,
        code: "AMBIGUOUS_DEVICE",
        error: `Device selector '${rawDevice}' matches multiple devices. Specify an exact device_id.`,
        candidates: matchedList.map(toCandidateSummary)
      };
    }

    const target = matchedList[0]!;
    if (!target.online) {
      return {
        ok: false,
        code: "DEVICE_OFFLINE",
        error: `Target device '${target.deviceId}' (${target.name}) is currently offline.`,
        candidates: onlineDevices.map(toCandidateSummary)
      };
    }

    const inferredBy =
      target.deviceId.toLowerCase() === rawDevice.toLowerCase()
        ? "device_id"
        : target.name.toLowerCase() === rawDevice.toLowerCase()
          ? "name"
          : "hostname";
    return { ok: true, device: target, inferredBy };
  }

  // No explicit device argument provided
  if (onlineDevices.length === 0) {
    return {
      ok: false,
      code: "NO_ONLINE_DEVICES",
      error: "No devices are currently online. Connect a local client first.",
      candidates: devices.map(toCandidateSummary)
    };
  }

  // For read-only tools, allow resolving by globally unique enabled workspace name/id
  if (!isMutating && rawWorkspace && workspacesByDevice) {
    const wsLower = rawWorkspace.toLowerCase();
    const matchingDevices = onlineDevices.filter((d) => {
      const wsList = (workspacesByDevice.get(d.deviceId) ?? []).filter((w) => w.enabled);
      return wsList.some(
        (w) => w.id.toLowerCase() === wsLower || w.name.toLowerCase() === wsLower
      );
    });
    if (matchingDevices.length === 1) {
      return { ok: true, device: matchingDevices[0]!, inferredBy: "unique_workspace" };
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
  // - only 1 device is registered in total, OR
  // - it is a read-only / non-mutating tool and only 1 device is online
  if (onlineDevices.length === 1 && (devices.length === 1 || !isMutating)) {
    return { ok: true, device: onlineDevices[0]!, inferredBy: "single_online" };
  }

  return {
    ok: false,
    code: "DEVICE_REQUIRED",
    error: `Missing required 'device' parameter for '${toolName}'. Multiple devices are registered; specify device_id, name, or hostname (call list_devices if unsure).`,
    candidates: devices.map(toCandidateSummary)
  };
}

export const LIST_DEVICES_TOOL: McpToolDefinition = {
  name: "list_devices",
  description:
    "List all devices connected to this unified multi-device gateway, including each device's device_id, name, hostname, platform, online status, and enabled workspaces. Call this first whenever you need to choose which device to operate on.",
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
  const devicesHint = formatDevicesHint(devices, workspacesByDevice);
  const requireDeviceInSchema = devices.length > 1;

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
  const devicesHint = formatDevicesHint(devices, workspacesByDevice);
  return [
    "Unified multi-device local-machine coding harness connected via WebSocket Relay (/mcp/all).",
    "Multi-device routing rules:",
    "1. Call list_devices first whenever you are unsure which machine has the target repository, OS, or tool.",
    "2. Always pass the 'device' parameter (device_id, name, or hostname) for workspace, file, git, skill, and command operations.",
    "3. Never guess or silently switch devices for mutating operations (write_file, edit_file, delete_file, run_command, start_background_command). If the user's target device is ambiguous, ask the user before acting.",
    "4. Keep device-scoped approval_id and job_id values verbatim when following up with run_command, start_background_command, reject_command, get_command_output, or kill_command.",
    "5. Simple 1-2 step tasks need no todo list; for multi-step/long tasks (3+ steps, multi-file changes, refactors), create a checklist with manage_todo_list (action='set') on the target device, update as you progress, and call action='clear' when finished. In 'auto' mode, ask the user to reply '允许' or '拒绝' whenever run_command or start_background_command returns APPROVAL_REQUIRED.",
    "",
    `Registered devices: ${devicesHint}`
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

  if (toolName === "run_command" || toolName === "start_background_command") {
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
