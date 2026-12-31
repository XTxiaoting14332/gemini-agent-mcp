import type { RiskLevel } from "./protocol.js";

const HIGH_RISK_PATTERNS: Array<{ regex: RegExp; reason: string }> = [
  { regex: /(^|\s|;|&|\|)rm\s+(-[a-zA-Z]*[rf][a-zA-Z]*|--recursive|--force)/i, reason: "Recursive or forced file deletion (rm -r / -f)" },
  { regex: /(^|\s|;|&|\|)(del|erase)\s+[^\n|&;]*\/[fqsa]/i, reason: "Forced or recursive Windows file deletion (del /f /s)" },
  { regex: /(^|\s|;|&|\|)(rd|rmdir)\s+[^\n|&;]*\/s/i, reason: "Recursive Windows directory deletion (rd /s)" },
  { regex: /Remove-Item\s+[^\n|&;]*-(Recurse|Force)/i, reason: "Recursive or forced PowerShell deletion (Remove-Item)" },
  { regex: /(^|\s|;|&|\|)sudo(\s|$)/i, reason: "Elevated privilege execution (sudo)" },
  { regex: /(^|\s|;|&|\|)(mkfs|fdisk|parted|wipefs|dd|diskpart|bcdedit)(\s|$)/i, reason: "Low-level disk or filesystem modification" },
  { regex: /(?:(^|;|&|\|)\s*format(\.com)?(\s|$)|\bformat(\.com)?\s+[a-zA-Z]:)/i, reason: "Low-level disk formatting (format)" },
  { regex: /(^|\s|;|&|\|)(shutdown|reboot|poweroff|halt|init\s+[06])(\s|$)/i, reason: "System power state change" },
  { regex: /(curl|wget)\s+[^\n|]*\|\s*(sh|bash|zsh|dash|python|node)/i, reason: "Remote script download piped directly to interpreter" },
  { regex: /(powershell|pwsh)(\.exe)?\s+[^\n|&;]*(iex\b|Invoke-Expression|DownloadString|-enc\b|-EncodedCommand)/i, reason: "Encoded or remote PowerShell script execution" },
  { regex: /(^|\s|;|&|\|)(certutil\s+[^\n|&;]*-urlcache|mshta|bitsadmin)(\s|$)/i, reason: "Windows remote download or script host execution" },
  { regex: /(^|\s|;|&|\|)(reg\s+delete|net\s+user|takeown|schtasks\s+\/create|sc\s+delete)(\s|$)/i, reason: "Windows registry, account, or system service modification" },
  { regex: /icacls\s+[^\n|&;]*\/(grant|remove|deny|setowner)/i, reason: "Windows ACL permission modification (icacls)" },
  { regex: /git\s+push\s+[^\n]*(--force|-f(\s|$)|--force-with-lease)/i, reason: "Force push to Git remote" },
  { regex: /git\s+reset\s+--hard/i, reason: "Destructive git reset --hard" },
  { regex: /git\s+clean\s+-[a-zA-Z]*f/i, reason: "Destructive git clean -f" },
  { regex: /chmod\s+(-R\s+)?(777|a\+rwx|0777)/i, reason: "World-writable permission change (chmod 777)" },
  { regex: /(^|\s|;|&|\|)(chown|chgrp)\s+-R\s+/i, reason: "Recursive ownership change" },
  { regex: /(^|\s|;|&|\|)(kill\s+-9|killall|pkill\s+-9|taskkill\s+[^\n|&;]*\/f)/i, reason: "Forceful process termination" },
  { regex: />\s*\/(etc|usr|bin|sbin|boot|dev|sys|proc)\//i, reason: "Redirecting output to protected system path" },
  { regex: />\s*([a-zA-Z]:\\(Windows|Program Files|Users|System32)|\\\\)/i, reason: "Redirecting output to Windows system, user, or UNC path" },
  { regex: /(DROP\s+TABLE|DROP\s+DATABASE|TRUNCATE\s+TABLE)/i, reason: "Destructive SQL operation" },
  { regex: /(npm\s+publish|wrangler\s+delete|docker\s+system\s+prune)/i, reason: "Irreversible publish or infrastructure deletion" }
];

const MODERATE_RISK_PATTERNS: Array<{ regex: RegExp; reason: string }> = [
  { regex: /(npm|pnpm|yarn|bun)\s+(install|add|remove|uninstall|update|ci)(\s|$)/i, reason: "Package manager dependency mutation" },
  { regex: /(pip|pip3|uv|cargo|go)\s+(install|add|uninstall|get)(\s|$)/i, reason: "Language package mutation" },
  { regex: /git\s+(commit|merge|rebase|cherry-pick|checkout|switch|pull|push)(\s|$)/i, reason: "Git state or remote mutation" },
  { regex: /(^|\s|;|&|\|)(mv|cp|rm|mkdir|touch|chmod|ln)(\s|$)/i, reason: "Filesystem mutation command" },
  { regex: /(^|\s|;|&|\|)(del|erase|rd|rmdir|copy|xcopy|robocopy|move|ren|rename|mklink|icacls|attrib|reg)(\s|$)/i, reason: "Windows filesystem or registry mutation command" },
  { regex: /(^|\s|;|&|\|)(powershell|pwsh|wscript|cscript)(\.exe)?(\s|$)/i, reason: "Windows scripting shell execution" },
  { regex: /(^|\s|;|&|\|)cmd(\.exe)?\s+\/c(\s|$)/i, reason: "Nested Windows command shell execution" },
  { regex: /\b(Set-Content|Add-Content|Out-File|Copy-Item|Move-Item|Remove-Item|New-Item|Clear-Content)\b/i, reason: "PowerShell filesystem mutation cmdlet" },
  { regex: /(wrangler\s+deploy|docker\s+build|docker\s+run|docker\s+compose)/i, reason: "Deployment or container execution" }
];

const RISK_ORDER: Record<RiskLevel, number> = {
  safe: 0,
  moderate: 1,
  high: 2
};

export interface RiskAssessment {
  modelRisk: RiskLevel;
  effectiveRisk: RiskLevel;
  escalated: boolean;
  reason: string;
}

export function normalizeRiskLevel(input: unknown): RiskLevel {
  if (input === "high" || input === "moderate" || input === "safe") {
    return input;
  }
  return "moderate";
}

/**
 * Combines the model's declared risk with a deterministic server-side safety net.
 * The effective risk is never lower than what pattern matching detects.
 */
export function assessCommandRisk(
  command: string,
  modelRiskInput: unknown,
  modelReasonInput?: unknown
): RiskAssessment {
  const modelRisk = normalizeRiskLevel(modelRiskInput);
  const modelReason =
    typeof modelReasonInput === "string" && modelReasonInput.trim().length > 0
      ? modelReasonInput.trim()
      : "No reason provided by model";

  let ruleRisk: RiskLevel = "safe";
  let ruleReason = "";

  for (const pattern of HIGH_RISK_PATTERNS) {
    if (pattern.regex.test(command)) {
      ruleRisk = "high";
      ruleReason = pattern.reason;
      break;
    }
  }

  if (ruleRisk === "safe") {
    for (const pattern of MODERATE_RISK_PATTERNS) {
      if (pattern.regex.test(command)) {
        ruleRisk = "moderate";
        ruleReason = pattern.reason;
        break;
      }
    }
  }

  if (RISK_ORDER[ruleRisk] > RISK_ORDER[modelRisk]) {
    return {
      modelRisk,
      effectiveRisk: ruleRisk,
      escalated: true,
      reason: `${ruleReason} (escalated from model assessment '${modelRisk}': ${modelReason})`
    };
  }

  return {
    modelRisk,
    effectiveRisk: modelRisk,
    escalated: false,
    reason: modelReason
  };
}
