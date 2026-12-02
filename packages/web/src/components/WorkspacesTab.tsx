import { useState, type FormEvent } from "react";
import { CheckCircle2, FolderPlus, GitBranch, RefreshCw, Trash2, XCircle } from "lucide-react";
import type { Workspace } from "@gemini-mcp/shared";
import { api } from "../api.js";

interface WorkspacesTabProps {
  deviceId: string;
  workspaces: Workspace[];
  clientOnline: boolean;
  onRefresh: () => Promise<void>;
}

export function WorkspacesTab({ deviceId, workspaces, clientOnline, onRefresh }: WorkspacesTabProps) {
  const [name, setName] = useState("");
  const [wsPath, setWsPath] = useState("");
  const [description, setDescription] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [verifyingId, setVerifyingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function handleAdd(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await api.addWorkspace(deviceId, { name, path: wsPath, description });
      setName("");
      setWsPath("");
      setDescription("");
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to add workspace");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleToggle(ws: Workspace) {
    await api.updateWorkspace(deviceId, ws.id, { enabled: !ws.enabled });
    await onRefresh();
  }

  async function handleVerify(id: string) {
    setVerifyingId(id);
    try {
      await api.verifyWorkspace(deviceId, id);
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to verify path");
    } finally {
      setVerifyingId(null);
    }
  }

  async function handleDelete(id: string) {
    await api.deleteWorkspace(deviceId, id);
    await onRefresh();
  }

  return (
    <div className="space-y-6">
      {/* Add Workspace Form */}
      <div className="rounded-lg border border-[#262626] bg-[#0a0a0a] p-5">
        <div className="flex items-center gap-2 mb-1">
          <FolderPlus className="w-4 h-4 text-white" />
          <h2 className="text-[14px] font-semibold text-white">Add Workspace Directory</h2>
        </div>
        <p className="text-[12px] text-[#888888] mb-4">
          Gemini can only read, edit, and execute commands inside enabled workspace directories on your local client.
        </p>

        <form onSubmit={handleAdd} className="grid grid-cols-1 md:grid-cols-12 gap-3">
          <div className="md:col-span-3">
            <label className="block text-[11px] font-medium text-[#888888] mb-1">Name</label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. my-app"
              className="w-full h-9 px-3 rounded-md border border-[#262626] bg-black text-[13px] text-white placeholder-[#525252] focus:outline-none focus:border-white"
            />
          </div>
          <div className="md:col-span-5">
            <label className="block text-[11px] font-medium text-[#888888] mb-1">
              Absolute Directory Path *
            </label>
            <input
              type="text"
              required
              value={wsPath}
              onChange={(e) => setWsPath(e.target.value)}
              placeholder="/home/user/workspace/my-app"
              className="w-full h-9 px-3 rounded-md border border-[#262626] bg-black text-[13px] font-mono text-white placeholder-[#525252] focus:outline-none focus:border-white"
            />
          </div>
          <div className="md:col-span-2">
            <label className="block text-[11px] font-medium text-[#888888] mb-1">Note</label>
            <input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Frontend repo"
              className="w-full h-9 px-3 rounded-md border border-[#262626] bg-black text-[13px] text-white placeholder-[#525252] focus:outline-none focus:border-white"
            />
          </div>
          <div className="md:col-span-2 flex items-end">
            <button
              type="submit"
              disabled={submitting || !wsPath.trim()}
              className="w-full h-9 rounded-md bg-white text-black text-[13px] font-medium hover:bg-[#e5e5e5] disabled:opacity-40 cursor-pointer"
            >
              {submitting ? "Adding..." : "Add Workspace"}
            </button>
          </div>
        </form>

        {error && (
          <div className="mt-3 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-[12px] text-red-400">
            {error}
          </div>
        )}
      </div>

      {/* Workspace List */}
      <div className="rounded-lg border border-[#262626] bg-[#0a0a0a] overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#262626] flex items-center justify-between">
          <span className="text-[13px] font-medium text-white">
            Registered Workspaces ({workspaces.length})
          </span>
          <span className="text-[11px] text-[#737373]">
            Path traversal outside enabled directories is blocked on the client
          </span>
        </div>

        {workspaces.length === 0 ? (
          <div className="py-16 text-center text-[13px] text-[#666666]">
            No workspaces registered yet. Add a project directory above.
          </div>
        ) : (
          <div className="divide-y divide-[#1a1a1a]">
            {workspaces.map((ws) => (
              <div
                key={ws.id}
                className="px-5 py-4 flex flex-wrap items-center justify-between gap-4 hover:bg-[#0f0f0f] transition-colors"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2.5">
                    <span className="text-[14px] font-medium text-white">{ws.name}</span>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[11px] font-medium border ${
                        ws.enabled
                          ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-400"
                          : "border-[#262626] bg-black text-[#737373]"
                      }`}
                    >
                      {ws.enabled ? "Enabled" : "Disabled"}
                    </span>
                    {ws.existsOnClient === true && (
                      <span className="inline-flex items-center gap-1 text-[11px] text-emerald-400">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        Verified
                      </span>
                    )}
                    {ws.existsOnClient === false && (
                      <span className="inline-flex items-center gap-1 text-[11px] text-red-400">
                        <XCircle className="w-3.5 h-3.5" />
                        Not found on client
                      </span>
                    )}
                    {ws.gitBranch && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-black border border-[#262626] text-[11px] font-mono text-[#a1a1aa]">
                        <GitBranch className="w-3 h-3" />
                        {ws.gitBranch}
                      </span>
                    )}
                  </div>
                  <div className="mt-1 text-[12px] font-mono text-[#888888] truncate">
                    {ws.path}
                  </div>
                  {ws.description && (
                    <div className="mt-0.5 text-[12px] text-[#666666]">{ws.description}</div>
                  )}
                </div>

                <div className="flex items-center justify-end gap-2 w-full sm:w-auto shrink-0">
                  <button
                    disabled={!clientOnline || verifyingId === ws.id}
                    onClick={() => handleVerify(ws.id)}
                    title={clientOnline ? "Verify directory on local client" : "Client offline"}
                    className="h-9 sm:h-8 px-3 rounded-md border border-[#262626] bg-black text-[12px] text-[#d4d4d8] hover:text-white hover:border-[#404040] disabled:opacity-40 inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${verifyingId === ws.id ? "animate-spin" : ""}`} />
                    Verify
                  </button>

                  <button
                    onClick={() => handleToggle(ws)}
                    className="h-9 sm:h-8 px-3 rounded-md border border-[#262626] bg-black text-[12px] text-[#d4d4d8] hover:text-white hover:border-[#404040] cursor-pointer"
                  >
                    {ws.enabled ? "Disable" : "Enable"}
                  </button>

                  <button
                    onClick={() => handleDelete(ws.id)}
                    className="h-9 w-9 sm:h-8 sm:w-8 rounded-md border border-[#262626] bg-black text-[#888888] hover:text-red-400 hover:border-red-500/40 inline-flex items-center justify-center cursor-pointer"
                    title="Remove workspace"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
