import type { UiKitConfig } from "../schemas/index.ts";

/** Fixed rule block appended to coder / explorer / test-author prompts of repos with a UI kit. Short on purpose (weak models). */
export function uiKitRules(cfg: Pick<UiKitConfig, "package">, role: "code" | "explore" | "author" = "code"): string[] {
  const pkg = cfg.package;
  const common = [
    `- UI is built ONLY from "${pkg}". Call the \`sunset\` tool (search/describe) before writing or planning any UI.`,
    "- Never pass className, style, asChild or render to a Sunset component. For spacing/layout wrap it in your own <div>. For another look use a variant or prop.",
    "- No native <button> <input> <select> <textarea> <dialog> <table> where Sunset has one; no other UI library (shadcn/radix/MUI/antd/...); toasts: `toast` from the package, never sonner.",
    "- Everything that portals (Dialog, Sheet, Popover, DropdownMenu, Select...) must render under <SunsetProvider>.",
    `- If Sunset has no component for a need, do NOT build one: submit_result with status 'blocked' and start the summary with "uiGap:" and the missing component.`,
  ];
  if (role === "explore") return [...common.slice(0, 1), "- In `reuse`, name the Sunset component for each UI element (path \"" + pkg + "\", symbol = component). Needs with no Sunset component go in `missing`."];
  if (role === "author") return [...common, "- Tests render inside <SunsetProvider> (use the repo's renderWithSunset helper if present) and query by role, label or text, never by Sunset class names or [data-slot]."];
  return common;
}

export const UI_GAP_PREFIX = /^\s*uiGap:\s*/i;

/** The missing component named by a blocked worker summary ("uiGap: DateRangePicker ..."), if any. */
export function uiGapOf(summary: string | undefined): string | undefined {
  if (!summary || !UI_GAP_PREFIX.test(summary)) return undefined;
  return summary.replace(UI_GAP_PREFIX, "").trim().slice(0, 300) || undefined;
}

/** Extra system-prompt lines for the planning stages of a repo with a UI kit. Empty string when it has none (no cost for other repos). */
export function uiKitStageAddendum(kit: Pick<UiKitConfig, "package" | "enforce"> | undefined, stage: "spec" | "plan" | "test_author"): string {
  if (!kit || kit.enforce === "off") return "";
  const pkg = kit.package;
  const lines: Record<typeof stage, string[]> = {
    spec: [
      `- UI work: every UI element an acceptance criterion needs must map to a component of "${pkg}" (the repository context lists them). Write the mapping in "problem" ("<element> -> <Component>").`,
      `- If an element has NO matching Sunset component, put it in "openQuestions" ("needs <element>: not in ${pkg}") instead of assuming a custom component.`,
    ],
    plan: [
      `- UI uses ONLY "${pkg}": never plan a task that creates a Button/Input/Dialog/Select/Card/Modal or any component the kit already has. Whitelist the consumer files (screens, pages, hooks), not new primitives.`,
      `- Wiring that touches the app entry (importing "${pkg}/styles.css" and "${pkg}/base.css", <SunsetProvider>) is its own small task or is already in place.`,
    ],
    test_author: [
      `- UI tests render inside <SunsetProvider> (use the repo's renderWithSunset helper if it exists). Query by role, label or visible text. Never select by Sunset class names or [data-slot]; never assert className/style of a Sunset component.`,
    ],
  };
  return `\n${lines[stage].join("\n")}`;
}
