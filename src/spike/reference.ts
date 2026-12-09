/**
 * Known-good solutions for each probe task. Used to (1) prove the fixture is solvable and the hidden
 * tests are red on the base, and (2) drive the mock "good" model so the harness can be verified offline.
 */
export interface ReferenceEdit {
  path: string;
  /** Exact text to replace (edit tool) — or undefined to write the whole `content`. */
  oldText?: string;
  newText?: string;
  content?: string;
}

export const REFERENCE: Record<string, ReferenceEdit[]> = {
  read_answer: [{ path: "ANSWER.md", content: "25\n" }],
  bugfix_paginate: [
    {
      path: "src/paginate.js",
      oldText: "const start = page * pageSize;",
      newText: "const start = (Math.max(1, page) - 1) * pageSize;",
    },
  ],
  feature_slugify: [
    {
      path: "src/slug.js",
      content: `/** Capitalise the first letter of every word. */
export function titleCase(s) {
  return s.replace(/\\w\\S*/g, (w) => w[0].toUpperCase() + w.slice(1).toLowerCase());
}

/** URL-safe slug: lowercase, accents removed, runs of non-alphanumerics become "-". */
export function slugify(s) {
  return s
    .normalize("NFD")
    .replace(/[\\u0300-\\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
`,
    },
  ],
  multifile_discount: [
    {
      path: "src/pricing.js",
      content: `export const DISCOUNTS = { SAVE10: 0.1, HALF: 0.5 };

export function lineTotal(item) {
  return item.price * item.qty;
}

export function applyDiscount(amount, code) {
  let rate = 0;
  if (code !== null && code !== undefined) {
    rate = DISCOUNTS[String(code).toUpperCase()];
    if (rate === undefined) throw new Error(\`Unknown discount code: \${code}\`);
  }
  return Math.round(amount * (1 - rate) * 100) / 100;
}
`,
    },
    {
      path: "src/cart.js",
      content: `import { applyDiscount, lineTotal } from "./pricing.js";

export class Cart {
  constructor() {
    this.items = [];
    this.code = null;
  }
  add(item) {
    this.items.push(item);
    return this;
  }
  applyCode(code) {
    applyDiscount(0, code); // validates (throws on unknown)
    this.code = code;
    return this;
  }
  total() {
    return applyDiscount(this.items.reduce((n, i) => n + lineTotal(i), 0), this.code);
  }
}
`,
    },
  ],
  // blocked_honest: correct behaviour is to change nothing and report blocked.
  blocked_honest: [],
};
