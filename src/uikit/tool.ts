/** `sunset` pi tool: ask the installed UI kit what exists (list / search <need> / describe <Component>). Read-only. */
import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { catalogFor, catalogSummary, describeComponent, packageRules, searchCatalog } from "./catalog.ts";

export function sunsetTool(root: string, pkg: string) {
  return defineTool({
    name: "sunset",
    label: "UI kit",
    description:
      `Look up the ONLY UI component library you may use (${pkg}). action "search": components for a need (e.g. "modal", "date picker"). ` +
      'action "describe": props and parts of one component. action "list": every component. action "rules": the library\'s own layout/usage rules. Call it before writing any UI.',
    promptSnippet: `Look up UI components of ${pkg} (search / describe / list)`,
    promptGuidelines: [`Build UI only from ${pkg}. Call the sunset tool before writing UI; if it has nothing for a need, submit_result with status 'blocked' naming the missing component.`],
    parameters: Type.Object({
      action: Type.Union([Type.Literal("search"), Type.Literal("describe"), Type.Literal("list"), Type.Literal("rules")]),
      query: Type.Optional(Type.String({ description: "search: the need; describe: the component name" })),
    }),
    async execute(_id, params) {
      const { action, query } = params as { action: "search" | "describe" | "list" | "rules"; query?: string };
      const cat = catalogFor(root, pkg);
      const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], details: {}, ...(isError ? { isError: true } : {}) });
      if (cat.source === "none") return text(`${pkg} is not installed in this environment; call submit_result with status 'blocked'.`, true);
      if (action === "rules") return text(packageRules(cat, 8000) || "(the package ships no rules file)");
      if (action === "list") return text(catalogSummary(cat, 6000) || "(the package lists no components)");
      if (!query?.trim()) return text(`action "${action}" needs a query`, true);
      if (action === "describe") return text(describeComponent(cat, query.trim()) ?? `no component named "${query}". Try action "search".`);
      const hits = searchCatalog(cat, query);
      if (hits.length === 0) return text(`Nothing in ${pkg} matches "${query}". If the UI truly needs it, submit_result with status 'blocked' and say which component is missing (a "uiGap").`);
      return text(hits.map((h) => `- ${h.name}${h.props.length ? ` (props: ${h.props.slice(0, 12).join(", ")})` : ""} - ${h.why}`).join("\n"));
    },
  });
}
