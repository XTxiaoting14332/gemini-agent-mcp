import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { isInsideRoot, resolveSafePath } from "../src/security.ts";

test("Node client security: allows ..-prefixed filenames and blocks traversal", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-mcp-sec-"));
  const wsDir = path.join(tmp, "alpha");
  fs.mkdirSync(wsDir, { recursive: true });
  const workspaces = [{ id: "id-a", name: "alpha", path: wsDir, enabled: true }];

  try {
    const ok = resolveSafePath("..config", "alpha", workspaces);
    assert.equal(ok.relativePath, "..config");

    assert.throws(
      () => resolveSafePath("../outside.txt", "alpha", workspaces),
      /Access denied/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Node client security: blocks Windows live and dangling NTFS junctions", { skip: process.platform !== "win32" }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-mcp-junc-"));
  const wsDir = path.join(tmp, "alpha");
  const outsideDir = path.join(tmp, "outside");
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const workspaces = [{ id: "id-a", name: "alpha", path: wsDir, enabled: true }];
  const juncPath = path.join(wsDir, "junc-escape");

  try {
    execFileSync("cmd", ["/C", "mklink", "/J", juncPath, outsideDir], { stdio: "pipe" });

    // Live junction pointing outside workspace must be denied
    assert.throws(
      () => resolveSafePath("junc-escape\\secret.txt", "alpha", workspaces),
      /Access denied/
    );

    // Dangling junction pointing outside workspace must also be denied
    fs.rmSync(outsideDir, { recursive: true, force: true });
    assert.throws(
      () => resolveSafePath("junc-escape\\newfile.txt", "alpha", workspaces),
      /Access denied/
    );

    // Case-insensitive Windows root check
    assert.equal(isInsideRoot("D:\\Work\\Repo\\Sub\\File.txt", "d:\\work\\repo"), true);
    assert.equal(isInsideRoot("D:\\Work\\Repo2\\File.txt", "D:\\Work\\Repo"), false);
  } finally {
    try {
      fs.rmdirSync(juncPath);
    } catch {
      // ignore
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
