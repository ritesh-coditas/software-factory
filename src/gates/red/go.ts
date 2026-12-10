import type { Det } from "./types.ts";

/** go test signals. */
export const GO_DETECTORS: Det[] = [
  { kind: "import", label: "go package", re: /cannot find package|no required module provides package|is not in (?:std|GOROOT)/ },
  { kind: "assertion", label: "go --- FAIL", re: /^\s*--- FAIL: /m },
];
