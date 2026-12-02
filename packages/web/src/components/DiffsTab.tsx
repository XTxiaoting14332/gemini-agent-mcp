import { useEffect, useState } from "react";
import { ArrowLeft, ChevronRight, FileCode2, FileMinus2, FilePlus2 } from "lucide-react";
import type { DiffRecord } from "@gemini-mcp/shared";
import { formatRelativeTime } from "../api.js";

interface DiffsTabProps {
  diffs: DiffRecord[];
}

function renderDiffLines(diffText: string) {
  const lines = diffText.split("\n");
  return lines.map((line, index) => {
    let rowClass = "text-[#a1a1aa]";
    if (line.startsWith("+") && !line.startsWith("+++")) {
      rowClass = "bg-emerald-500/12 text-emerald-300";
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      rowClass = "bg-red-500/12 text-red-300";
    } else if (line.startsWith("@@")) {
      rowClass = "bg-sky-500/10 text-sky-300";
    } else if (
      line.startsWith("+++") ||
      line.startsWith("---") ||
      line.startsWith("Index:") ||
      line.startsWith("===")
    ) {
      rowClass = "text-[#666666]";
    }

    return (
      <div
        key={index}
        className={`flex px-2.5 sm:px-3 py-0.5 font-mono text-[11px] sm:text-[12px] leading-5 min-w-max ${rowClass}`}
      >
        <span className="w-8 sm:w-10 shrink-0 select-none text-[#525252] text-right pr-2 sm:pr-3">
          {index + 1}
        </span>
        <span className="whitespace-pre">{line || " "}</span>
      </div>
    );
  });
}

export function DiffsTab({ diffs }: DiffsTabProps) {
  const [selectedId, setSelectedId] = useState<string | null>(diffs[0]?.id ?? null);
  const [mobilePane, setMobilePane] = useState<"list" | "detail">("list");

  useEffect(() => {
    if (!selectedId && diffs[0]) {
      setSelectedId(diffs[0].id);
    }
  }, [diffs, selectedId]);

  const active = diffs.find((d) => d.id === selectedId) ?? diffs[0] ?? null;

  if (diffs.length === 0) {
    return (
      <div className="rounded-lg border border-[#262626] bg-[#0a0a0a] py-20 px-4 text-center">
        <FileCode2 className="w-8 h-8 text-[#525252] mx-auto mb-3" />
        <h3 className="text-[14px] font-medium text-white">No file diffs yet</h3>
        <p className="text-[12px] text-[#737373] mt-1">
          Changes created by Gemini via write_file, edit_file, or delete_file will appear here in real time.
        </p>
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 min-h-[540px]">
      {/* Left list (hidden on mobile when viewing detail) */}
      <div
        className={`${
          mobilePane === "detail" ? "hidden lg:flex" : "flex"
        } lg:col-span-4 rounded-lg border border-[#262626] bg-[#0a0a0a] overflow-hidden flex-col`}
      >
        <div className="px-4 py-3 border-b border-[#262626] flex items-center justify-between">
          <span className="text-[12px] font-medium text-white">File Changes ({diffs.length})</span>
          <span className="lg:hidden text-[11px] text-[#737373]">Tap to inspect</span>
        </div>
        <div className="divide-y divide-[#1a1a1a] overflow-y-auto max-h-[68vh] lg:max-h-[640px]">
          {diffs.map((diff) => {
            const isSelected = active?.id === diff.id;
            const Icon =
              diff.operation === "create"
                ? FilePlus2
                : diff.operation === "delete"
                  ? FileMinus2
                  : FileCode2;
            return (
              <button
                key={diff.id}
                onClick={() => {
                  setSelectedId(diff.id);
                  setMobilePane("detail");
                }}
                className={`w-full text-left px-4 py-3.5 sm:py-3 transition-colors cursor-pointer ${
                  isSelected ? "bg-[#171717]" : "hover:bg-[#111111]"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <Icon className="w-3.5 h-3.5 text-[#888888] shrink-0" />
                    <span className="text-[13px] sm:text-[12px] font-mono text-white truncate">
                      {diff.filePath.split("/").pop()}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 text-[11px] font-mono shrink-0">
                    <span className="text-emerald-400">+{diff.additions}</span>
                    <span className="text-red-400">-{diff.deletions}</span>
                    <ChevronRight className="w-3.5 h-3.5 text-[#525252] lg:hidden" />
                  </div>
                </div>
                <div className="mt-1 text-[11px] font-mono text-[#666666] truncate">
                  {diff.filePath}
                </div>
                <div className="mt-1.5 flex items-center justify-between text-[11px] text-[#737373]">
                  <span className="uppercase tracking-wide text-[10px] px-1.5 py-0.5 rounded bg-black border border-[#262626]">
                    {diff.operation}
                  </span>
                  <span>{formatRelativeTime(diff.createdAt)}</span>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Right Diff Viewer (hidden on mobile when viewing list) */}
      <div
        className={`${
          mobilePane === "list" ? "hidden lg:flex" : "flex"
        } lg:col-span-8 rounded-lg border border-[#262626] bg-[#0a0a0a] overflow-hidden flex-col`}
      >
        {active && (
          <>
            <div className="lg:hidden px-3 py-2.5 border-b border-[#262626] bg-[#0f0f0f]">
              <button
                type="button"
                onClick={() => setMobilePane("list")}
                className="inline-flex items-center gap-1.5 text-[12px] font-medium text-white cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                Back to file changes ({diffs.length})
              </button>
            </div>
            <div className="px-4 py-3 border-b border-[#262626] flex flex-wrap items-center justify-between gap-2 bg-[#0f0f0f]">
              <div className="min-w-0 flex-1">
                <div className="text-[12px] sm:text-[13px] font-mono text-white break-all sm:truncate">
                  {active.filePath}
                </div>
                <div className="text-[11px] text-[#737373] mt-0.5">
                  {active.workspaceName ? `${active.workspaceName} · ` : ""}
                  {active.summary} · {formatRelativeTime(active.createdAt)}
                </div>
              </div>
              <div className="flex items-center gap-2 text-[12px] font-mono shrink-0">
                <span className="px-2 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/20 text-emerald-400">
                  +{active.additions}
                </span>
                <span className="px-2 py-0.5 rounded bg-red-500/10 border border-red-500/20 text-red-400">
                  -{active.deletions}
                </span>
              </div>
            </div>
            <div className="flex-1 overflow-auto bg-black py-2 max-h-[65vh] lg:max-h-[600px]">
              {renderDiffLines(active.diffText)}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
