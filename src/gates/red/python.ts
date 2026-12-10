import type { Det } from "./types.ts";

/** pytest / unittest signals. */
export const PYTHON_DETECTORS: Det[] = [
  { kind: "infra", label: "interpreter/runner missing", re: /(?:python3?|py): can't open file|No module named '?_?pytest'?|Could not find '/ },
  { kind: "import", label: "python module not found", re: /ModuleNotFoundError/ },
  { kind: "import", label: "collection error", re: /ERROR collecting|errors? during collection/i },
  { kind: "assertion", label: "pytest assert", re: /^\s*E\s+assert\b/m },
];
