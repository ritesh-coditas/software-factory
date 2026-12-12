/**
 * Can this repository's tests render UI? PharmaFlow's unit tier runs in plain node with no DOM library, so criteria
 * like "the screen lists every bill" or "clicking the button opens X" cannot be tested there. Run 5: the spec accepted
 * two such criteria and the test author spent four sessions (and 8192-token thinking turns) trying to test them.
 */
import fs from "node:fs";
import path from "node:path";

const DOM_PACKAGES = ["jsdom", "happy-dom", "@testing-library/react", "@testing-library/dom", "@testing-library/vue", "@testing-library/svelte", "@testing-library/angular", "react-test-renderer", "enzyme", "@vue/test-utils"];

/** True when package.json declares a DOM/rendering test library. Non-node repos: undefined (unknown, no rule). */
export function hasDomTesting(root: string): boolean | undefined {
  let pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  } catch {
    return undefined;
  }
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  return DOM_PACKAGES.some((p) => p in deps);
}

/** Words that mean "something must be rendered or interacted with on screen". */
const RENDER_RE = /\b(?:render(?:s|ed|ing)?|display(?:s|ed|ing)?|shows?|shown|showing|visible|appears?|appeared|on (?:the )?screen|click(?:s|ed|ing)?|taps?|tapped|press(?:es|ed)?|hover(?:s|ed)?|scroll(?:s|ed)?)\b/i;

/** The word that makes this criterion need a rendered UI, or undefined. */
export function renderWord(ac: { when: string; then: string }): string | undefined {
  return RENDER_RE.exec(`${ac.when} ${ac.then}`)?.[0];
}

/** One line for prompts: what the test environment can and cannot do. */
export function domTestingNote(dom: boolean | undefined): string | undefined {
  if (dom === false)
    return "UI rendering in tests: NOT available (no jsdom / happy-dom / @testing-library). Every criterion must be checkable WITHOUT rendering a screen or clicking: an exported constant (e.g. a link path), a route / menu / table entry, or a pure function's result. Name the export or file it is checked on. It must check what the change ADDS or CHANGES, so it fails today: for a change to what a screen shows, name the value the screen will display as an export of the screen's module or a new helper next to it (for example the screen's column / field definition or a display function the change adds), not an existing function that already returns that today.";
  if (dom === true) return "UI rendering in tests: available (a DOM test library is installed).";
  return undefined;
}
