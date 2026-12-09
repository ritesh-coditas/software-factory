import type { FailureReason } from "../worker/types.ts";

/**
 * Classify a provider/harness error message into a stable failure reason.
 * Policy (retry / switch model / escalate) is keyed off the reason, not the raw text.
 */
export function classifyError(message: string | undefined): FailureReason {
  if (!message) return "unknown";
  const m = message.toLowerCase();
  if (/\b(401|403)\b|unauthori[sz]ed|invalid api key|forbidden|authentication/.test(m)) return "provider_auth";
  if (/\b429\b|rate.?limit|too many requests|quota/.test(m)) return "provider_rate_limit";
  if (/\b404\b|model.*(not found|does not exist|unavailable)|no such model/.test(m)) return "model_not_found";
  if (/context.*(length|window|overflow)|maximum context|too many tokens|prompt is too long/.test(m)) return "context_overflow";
  if (/\b(500|502|503|504)\b|server error|bad gateway|overloaded|service unavailable/.test(m)) return "provider_server_error";
  if (/econnreset|econnrefused|enotfound|etimedout|fetch failed|network|socket hang up|terminated/.test(m)) return "provider_network";
  if (/empty|no content|unparseable/.test(m)) return "empty_output";
  return "unknown";
}

/** Whether a failure is worth retrying with the same model. */
export function isRetryable(reason: FailureReason): boolean {
  return reason === "provider_rate_limit" || reason === "provider_server_error" || reason === "provider_network";
}

/** Whether switching to a different model might help. */
export function suggestsModelSwitch(reason: FailureReason): boolean {
  return (
    reason === "model_not_found" ||
    reason === "context_overflow" ||
    reason === "empty_output" ||
    reason === "stalled_repeat" ||
    reason === "stalled_no_tools" ||
    reason === "contract_no_submit"
  );
}
