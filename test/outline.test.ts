import { describe, expect, it } from "vitest";
import { outlineText } from "../src/worker/outline.ts";

describe("outline (skeleton before full file)", () => {
  it("lists TS declarations and class methods with line numbers, not statements", () => {
    const src = [
      "import x from 'y';",
      "export const ROUTES = { bills: '/bills' };",
      "export function navTo(id: string): string {",
      "  if (id) return id;",
      "  return '';",
      "}",
      "const helper = (a: number) => a + 1;",
      "export default class Store {",
      "  async load(id: string): Promise<void> {",
      "    for (const a of []) {}",
      "  }",
      "  private get size(): number {",
      "    return 1;",
      "  }",
      "}",
      "export type Bill = { id: string };",
      "export { a, b } from './c';",
    ].join("\n");
    expect(outlineText(src, "src/x.ts")).toEqual([
      "L2: export const ROUTES = { bills: '/bills' };",
      "L3: export function navTo(id: string): string {",
      "L7: const helper = (a: number) => a + 1;",
      "L8: export default class Store {",
      "L9: async load(id: string): Promise<void> {",
      "L12: private get size(): number {",
      "L16: export type Bill = { id: string };",
      "L17: export { a, b } from './c';",
    ]);
  });
  it("lists python defs and classes", () => {
    expect(outlineText("import os\nclass A:\n    def run(self):\n        pass\ndef main():\n    x = 1\n", "a.py")).toEqual(["L2: class A:", "L3: def run(self):", "L5: def main():"]);
  });
});
