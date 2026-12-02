import { useState, type FormEvent } from "react";
import { ArrowRight, Lock } from "lucide-react";
import { api } from "../api.js";
import { BrandLogo } from "./BrandLogo.js";

interface LoginScreenProps {
  passwordConfigured: boolean;
  onAuthenticated: () => void;
}

export function LoginScreen({ passwordConfigured, onAuthenticated }: LoginScreenProps) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      await api.login(password);
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Authentication failed");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen bg-black text-[#ededed] flex flex-col items-center justify-center px-4">
      <div className="w-full max-w-[380px]">
        <div className="flex items-center gap-2.5 mb-8 justify-center">
          <BrandLogo className="w-6 h-6 text-white" />
          <span className="text-[15px] font-semibold tracking-tight text-white">
            Gemini MCP Gateway
          </span>
        </div>

        <div className="rounded-xl border border-[#262626] bg-[#0a0a0a] p-6 shadow-2xl">
          <div className="mb-5">
            <h1 className="text-[18px] font-semibold tracking-tight text-white">
              Sign in to Gateway
            </h1>
            <p className="text-[13px] text-[#888888] mt-1">
              Enter your administrator password to manage workspaces, diffs, and command policies.
            </p>
          </div>

          {!passwordConfigured && (
            <div className="mb-4 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-[12px] text-amber-300">
              ADMIN_PASSWORD is not configured on the Worker. Set it via{" "}
              <code className="font-mono">wrangler secret put ADMIN_PASSWORD</code> or{" "}
              <code className="font-mono">.dev.vars</code>.
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label
                htmlFor="admin-password"
                className="block text-[12px] font-medium text-[#a1a1aa] mb-1.5"
              >
                Admin Password
              </label>
              <div className="relative">
                <Lock className="w-4 h-4 text-[#666666] absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  id="admin-password"
                  type="password"
                  autoFocus
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••••••"
                  className="w-full h-10 pl-9 pr-3 rounded-md border border-[#262626] bg-black text-[13px] text-white placeholder-[#525252] focus:outline-none focus:border-white transition-colors"
                />
              </div>
            </div>

            {error && (
              <div className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-[12px] text-red-400">
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={loading || !password}
              className="w-full h-10 rounded-md bg-white text-black text-[13px] font-medium flex items-center justify-center gap-2 hover:bg-[#e5e5e5] disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer"
            >
              {loading ? "Verifying..." : "Continue"}
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </form>
        </div>

        <p className="text-center text-[12px] text-[#666666] mt-6">
          Cloudflare Workers · Durable Objects WebSocket Hibernation
        </p>
      </div>
    </div>
  );
}
