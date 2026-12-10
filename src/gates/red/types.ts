import type { RedClass } from "./index.ts";

/** One recogniser: a regex over the (ANSI-stripped) command output that is evidence for `kind`. */
export interface Det {
  kind: Exclude<RedClass, "not_red" | "unknown">;
  label: string;
  re: RegExp;
}
