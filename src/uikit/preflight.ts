import type { UiKitConfig } from "../schemas/index.ts";

export interface RegistryProbe {
  ok: boolean;
  /** Version the registry resolved (when ok). */
  version?: string;
  /** Human-actionable message (when not ok). */
  message?: string;
}

/** The command that asks the private registry for the package (no install, no files written). */
export const preflightCmd = (kit: Pick<UiKitConfig, "package" | "version" | "registry">): string =>
  `npm view ${kit.package}${kit.version ? `@${kit.version}` : ""} version --registry ${kit.registry}`;

/**
 * Classify `npm view` output. An expired/missing token is the likely failure (personal tokens last 30 days), and a deep
 * install failure inside setup is a confusing way to learn it, so it is checked first and named plainly.
 */
export function classifyRegistryProbe(code: number | null, out: string, timedOut: boolean, kit: Pick<UiKitConfig, "package" | "version" | "registry">): RegistryProbe {
  if (timedOut) return { ok: false, message: `the registry ${kit.registry} did not answer in time (network or VPN?); retry` };
  if (code === 0) {
    const v = out.trim().split(/\s+/).pop() ?? "";
    return /^\d+\.\d+\.\d+/.test(v) ? { ok: true, version: v } : { ok: false, message: `unexpected answer from ${kit.registry} for ${kit.package}: ${out.trim().slice(0, 200)}` };
  }
  if (/E401|E403|unauthori[sz]ed|authenticate|forbidden|token/i.test(out))
    return { ok: false, message: `Sunset registry token missing or expired (personal tokens last 30 days): sign in at ${kit.registry.replace(/\/$/, "")} with your Coditas account, copy the token into ~/.npmrc as //${new URL(kit.registry).host}/:_authToken=<token> (CI: set NPM_TOKEN and list it in --setup-env)` };
  if (/E404|not found/i.test(out)) return { ok: false, message: `${kit.package}${kit.version ? `@${kit.version}` : ""} not found on ${kit.registry} (wrong version, or this account has no access)` };
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|network/i.test(out)) return { ok: false, message: `cannot reach ${kit.registry} (network or VPN?)` };
  return { ok: false, message: `registry check failed (exit ${code}): ${out.trim().slice(-300)}` };
}
