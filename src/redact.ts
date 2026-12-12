/**
 * Secret redaction shared by every place that persists or serves text (activity log, receipts, worker transcripts,
 * prompt recordings, dashboard API). Pure apart from reading process.env to mask the values of secret-looking variables.
 */

const MASK = "***";

/** Standalone token shapes (provider prefixes). Git shas / plain hex are deliberately NOT matched. */
const TOKEN_SHAPES: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, // JWT
  /\bsk-[A-Za-z0-9_-]{8,}/g, // OpenAI / Anthropic style
  /\bnvapi-[A-Za-z0-9_-]{8,}/g, // NVIDIA
  /\bgithub_pat_[A-Za-z0-9_]{12,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{12,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{8,}/g,
  /\bAKIA[0-9A-Z]{12,}/g,
  /\bAIza[0-9A-Za-z_-]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{12,}/g,
];

const BEARER = /\b(Bearer|Basic)(\s+)[A-Za-z0-9._~+/=-]{6,}/gi;
const LABELED = /([A-Za-z0-9_.-]*(?:api[_-]?key|apikey|key|token|secret|passw(?:or)?d|passwd|pwd|credential|authorization)[A-Za-z0-9_.-]*)(["']?\s*[:=]\s*["']?)([A-Za-z0-9+/=_.~-]{8,})/gi;

const ENV_SECRET_NAME = /(KEY|TOKEN|SECRET|PASSW(OR)?D|CREDENTIAL|AUTH|COOKIE|SESSION)/i;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Values of secret-looking env vars (>= 8 chars) so an echoed key is masked even without a recognisable shape. */
function envSecretValues(): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(process.env)) {
    if (v && v.length >= 8 && ENV_SECRET_NAME.test(k)) out.push(v);
  }
  return out.sort((a, b) => b.length - a.length);
}

/**
 * Mask anything resembling an API key / bearer token / password. Conservative on purpose: it errs towards
 * masking, but never touches 40-char git shas or plain numbers.
 */
export function redactSecrets(text: string): string {
  let s = text;
  for (const v of envSecretValues()) s = s.replace(new RegExp(escapeRe(v), "g"), MASK);
  for (const re of TOKEN_SHAPES) s = s.replace(re, MASK);
  s = s.replace(BEARER, (_m, scheme: string, ws: string) => `${scheme}${ws}${MASK}`);
  s = s.replace(LABELED, (m: string, label: string, sep: string, value: string) => {
    if (value === MASK) return m;
    // A label whose value is a short plain word ("password: required") is prose, not a secret.
    const looksSecret = value.length >= 12 || /\d/.test(value) || /[+/=_~]/.test(value);
    return looksSecret ? `${label}${sep}${MASK}` : m;
  });
  return s;
}
