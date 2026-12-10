/**
 * `${ENV_VAR}` substitution for provider base URLs (e.g. Cloudflare puts the account id in the path:
 * `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/v1`).
 * Resolved at call time from the environment, so config files hold variable NAMES only.
 * Error messages name the missing variables and never contain any value.
 */

const VAR = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

export class MissingEnvError extends Error {
  constructor(
    public readonly variables: string[],
    context: string,
  ) {
    super(`${context} needs env var${variables.length > 1 ? "s" : ""} ${variables.join(", ")}, which ${variables.length > 1 ? "are" : "is"} not set`);
    this.name = "MissingEnvError";
  }
}

/** Variable names referenced as `${NAME}` (deduplicated, in order of appearance). */
export function templateVars(template: string): string[] {
  return [...new Set([...template.matchAll(VAR)].map((m) => m[1]!))];
}

/** Replace every `${NAME}` with env[NAME]. Unset or empty variables throw MissingEnvError (all of them named at once). */
export function expandEnvTemplate(template: string, env: NodeJS.ProcessEnv, context = "value"): string {
  const missing = templateVars(template).filter((v) => !env[v]);
  if (missing.length) throw new MissingEnvError(missing, context);
  return template.replace(VAR, (_m, name: string) => env[name]!);
}

/** True when the template is an http(s) URL once every `${NAME}` is filled with a placeholder. */
export function isUrlTemplate(template: string): boolean {
  try {
    const u = new URL(template.replace(VAR, "x"));
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Resolve a provider baseUrl. Throws MissingEnvError (naming the variables) when one is unset, and a plain Error
 * when the substituted result is not an http(s) URL (the value is not echoed).
 */
export function resolveBaseUrl(template: string, env: NodeJS.ProcessEnv, provider?: string): string {
  const ctx = provider ? `provider "${provider}" baseUrl` : "baseUrl";
  const out = expandEnvTemplate(template, env, ctx);
  if (out !== template && !isUrlTemplate(out)) throw new Error(`${ctx} is not a valid http(s) URL after substituting ${templateVars(template).join(", ")}`);
  return out;
}
