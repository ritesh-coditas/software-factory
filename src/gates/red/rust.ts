import type { Det } from "./types.ts";

/** cargo signals. */
export const RUST_DETECTORS: Det[] = [
  { kind: "import", label: "rust unresolved", re: /unresolved import|error\[E043[23]\]|can't find crate/ },
  { kind: "assertion", label: "cargo assertion/panic", re: /assertion[^\n]*failed|thread '[^']*' panicked at|^test .* \.\.\. FAILED$/m },
];
