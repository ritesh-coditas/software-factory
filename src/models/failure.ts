import type { FailureReason } from "../worker/types.ts";

/**
 * Classify a provider/harness error message into a stable failure reason.
 * Policy (retry / switch model / escalate) is keyed off the reason, not the raw text.
 */
export function classifyError(message: string | undefined): FailureReason {
  if (!message) return "unknown";
  const m = message.toLowerCase();
  // Cloudflare (Workers AI / AI Gateway, https://developers.cloudflare.com/workers-ai/platform/errors/) answers in its v4
  // envelope {"success":false,"errors":[{"code":N,"message":"..."}]} or as "AiGatewayError: <code>: <message>"; the
  // messages are matched below: 10000 "Authentication error", 3036 "Account limited" + 3040 "Capacity temporarily
  // exceeded" (429), 3042 "Invalid model ID" + 5007 "No such model", 5028 deprecated (410), 3007/3008 timeout (408).
  // 402 / out of credits (Unified Billing) is account-level like a bad key: retrying does not help, so it is "auth".
  if (/\b(401|402|403)\b|unauthori[sz]ed|invalid api key|forbidden|authentication|payment required|insufficient (credit|balance|fund)/.test(m)) return "provider_auth";
  if (/\b429\b|rate.?limit|too many requests|quota|account limited|capacity temporarily exceeded|out of capacity/.test(m)) return "provider_rate_limit";
  if (/\b(404|410)\b|model.*(not found|does not exist|unavailable|deprecated)|no such model|invalid model id/.test(m)) return "model_not_found";
  if (/context.*(length|window|overflow)|maximum context|too many tokens|prompt is too long/.test(m)) return "context_overflow";
  if (/\b(500|502|503|504)\b|server error|bad gateway|overloaded|service unavailable/.test(m)) return "provider_server_error";
  if (/econnreset|econnrefused|enotfound|etimedout|fetch failed|network|socket hang up|terminated|\b408\b|request timeout/.test(m)) return "provider_network";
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
    reason === "thinking_loop" ||
    reason === "contract_no_submit"
  );
}
