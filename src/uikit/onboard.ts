import type { UiKitConfig } from "../schemas/index.ts";

/** Honest onboarding findings for a repo that adopts the UI kit (React 19 + peers, install mode, token). Pure. */
export function uiKitOnboardWarnings(pkgJsonText: string | undefined, kit: UiKitConfig, env: { envMode: "install" | "link"; setupEnv: string[] }): string[] {
  const w: string[] = [`UI kit policy: UI is built only from ${kit.package}${kit.version ? `@${kit.version}` : ""} (enforcement: ${kit.enforce}); existing UI is ${kit.existingUiPolicy === "leave" ? "left as it is (only added lines are judged)" : "to be migrated"}`];
  let pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> } | undefined;
  try {
    pkg = pkgJsonText ? JSON.parse(pkgJsonText) : undefined;
  } catch {
    /* handled below */
  }
  if (!pkg) {
    w.push("UI kit: no readable package.json at the repo root: the UI kit needs a React (>=19) project");
    return w;
  }
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const major = (v: string | undefined): number | undefined => (v ? Number(/(\d+)/.exec(v)?.[1]) : undefined);
  const react = major(deps.react);
  if (react === undefined) w.push("UI kit: react is not a dependency; the UI kit's peer dependencies (react and react-dom ^19, recharts ^3.8) must be added by the bootstrap change");
  else if (react < 19) w.push(`UI kit: react ${deps.react} is below the required ^19`);
  if (react !== undefined && major(deps["react-dom"]) !== react) w.push("UI kit: react-dom is missing or its major differs from react");
  if (!deps.recharts) w.push("UI kit: recharts (^3.8) is a required peer dependency even without charts (the package entry imports it)");
  else if ((major(deps.recharts) ?? 0) < 3) w.push(`UI kit: recharts ${deps.recharts} is below the required ^3.8`);
  if (!deps[kit.package]) w.push(`UI kit: ${kit.package} is not a dependency yet: run 'intent ui-bootstrap <repo-id>' and merge its branch first (package.json, registry .npmrc, styles.css/base.css imports, <SunsetProvider>)`);
  if (env.envMode !== "install") w.push(`UI kit: environment mode is "${env.envMode}"; use install mode (a setup command) so ${kit.package} is installed from the private registry and version-checked`);
  if (!env.setupEnv.includes("NPM_TOKEN")) w.push(`UI kit: registry token comes from ~/.npmrc; for CI pass NPM_TOKEN with --setup-env NPM_TOKEN (the registry preflight runs before every new environment build)`);
  return w;
}
