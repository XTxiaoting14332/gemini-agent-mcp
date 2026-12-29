import fs from "node:fs";
import path from "node:path";
import type { Workspace } from "@gemini-mcp/shared";

export interface ResolvedWorkspacePath {
  resolvedPath: string;
  workspace: Workspace;
  relativePath: string;
}

/**
 * Resolves the realpath of an existing file/dir, or for a not-yet-existing path,
 * walks up to the nearest existing ancestor, takes its realpath, and re-attaches
 * the remaining segments. Prevents symlink and '..' traversal escapes.
 */
export function resolveRealPathSafe(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const missingSegments: string[] = [];
  let cursor = abs;

  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    missingSegments.unshift(path.basename(cursor));
    cursor = parent;
  }

  const realBase = fs.existsSync(cursor) ? fs.realpathSync(cursor) : cursor;
  return path.join(realBase, ...missingSegments);
}

export function isInsideRoot(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function formatEnabledWorkspaces(enabled: Workspace[]): string {
  if (enabled.length === 0) {
    return "None";
  }
  const maxEntries = 12;
  const parts = enabled.slice(0, maxEntries).map((ws) => `${ws.name} (${ws.path})`);
  return enabled.length > maxEntries
    ? `${parts.join("; ")} (+${enabled.length - maxEntries} more)`
    : parts.join("; ");
}

function splitFirstSegment(p: string): [string, string] {
  const cleaned = p.replace(/^\.[\\/]/, "");
  for (let i = 0; i < cleaned.length; i += 1) {
    if (cleaned[i] === "/" || cleaned[i] === "\\") {
      return [cleaned.slice(0, i), cleaned.slice(i + 1)];
    }
  }
  return [cleaned, ""];
}

export function resolveSafePath(
  inputPath: unknown,
  workspaceArg: unknown,
  workspaces: Workspace[]
): ResolvedWorkspacePath {
  const enabled = workspaces.filter((w) => w.enabled);
  if (enabled.length === 0) {
    throw new Error("No enabled workspaces are registered. Add and enable a workspace in the WebUI.");
  }
  const wsHint = formatEnabledWorkspaces(enabled);

  let matchedWs: Workspace | undefined;
  if (typeof workspaceArg === "string" && workspaceArg.trim().length > 0) {
    const needle = workspaceArg.trim();
    matchedWs = enabled.find((w) => w.id === needle || w.name === needle || w.path === needle);
    if (!matchedWs) {
      throw new Error(`Enabled workspace '${needle}' not found. Enabled workspaces: ${wsHint}`);
    }
  }

  const rawPath = typeof inputPath === "string" ? inputPath.trim() : "";
  if (!rawPath) {
    if (matchedWs) {
      const realRoot = resolveRealPathSafe(matchedWs.path);
      return { resolvedPath: realRoot, workspace: matchedWs, relativePath: "." };
    }
    if (enabled.length === 1) {
      const only = enabled[0]!;
      return { resolvedPath: resolveRealPathSafe(only.path), workspace: only, relativePath: "." };
    }
    throw new Error(`Missing 'path' argument. Enabled workspaces: ${wsHint}`);
  }

  let candidateAbs = "";
  if (path.isAbsolute(rawPath)) {
    candidateAbs = rawPath;
  } else if (matchedWs) {
    candidateAbs = path.join(matchedWs.path, rawPath);
  } else if (enabled.length === 1) {
    candidateAbs = path.join(enabled[0]!.path, rawPath);
  } else {
    const [firstSeg, rest] = splitFirstSegment(rawPath);
    const prefixMatches = enabled.filter(
      (ws) => ws.name === firstSeg || ws.id === firstSeg || path.basename(ws.path) === firstSeg
    );
    if (prefixMatches.length === 1) {
      matchedWs = prefixMatches[0]!;
      candidateAbs = rest ? path.join(matchedWs.path, rest) : matchedWs.path;
    }

    if (!candidateAbs) {
      const existingMatches: Array<{ ws: Workspace; cand: string }> = [];
      for (const ws of enabled) {
        const cand = path.join(ws.path, rawPath);
        const realCand = resolveRealPathSafe(cand);
        const realRoot = resolveRealPathSafe(ws.path);
        if (isInsideRoot(realCand, realRoot) && fs.existsSync(realCand)) {
          existingMatches.push({ ws, cand });
        }
      }
      if (existingMatches.length === 1) {
        matchedWs = existingMatches[0]!.ws;
        candidateAbs = existingMatches[0]!.cand;
      }
    }

    if (!candidateAbs) {
      throw new Error(
        `Relative path requires 'workspace' argument when multiple workspaces are enabled. Enabled workspaces: ${wsHint}`
      );
    }
  }

  const realCandidate = resolveRealPathSafe(candidateAbs);

  // Check against matched workspace or find matching enabled workspace
  const candidates = matchedWs ? [matchedWs] : enabled;
  for (const ws of candidates) {
    const realRoot = resolveRealPathSafe(ws.path);
    if (isInsideRoot(realCandidate, realRoot)) {
      const rel = path.relative(realRoot, realCandidate) || ".";
      return { resolvedPath: realCandidate, workspace: ws, relativePath: rel };
    }
  }

  throw new Error(
    `Access denied: '${rawPath}' resolves outside enabled workspace boundaries. Enabled workspaces: ${wsHint}`
  );
}
