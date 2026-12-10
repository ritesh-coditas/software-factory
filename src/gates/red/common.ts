import type { Det } from "./types.ts";

/** Runner-independent signals (shell, timeouts, OOM, syntax errors, generic assertion errors). */
export const COMMON_DETECTORS: Det[] = [
  { kind: "infra", label: "command not found", re: /command not found|is not recognized as an internal or external command|^(?:\/bin\/)?(?:ba|z)?sh(?::\s*\d+)?:.*: not found\s*$/im },
  { kind: "infra", label: "spawn ENOENT", re: /spawn(?:Sync)? \S+ ENOENT/ },
  { kind: "infra", label: "no tests found", re: /No test files found|No tests found|no tests ran|collected 0 items|no tests to run/i },
  { kind: "infra", label: "out of memory", re: /heap out of memory|out of memory|\bENOMEM\b|OOMKilled|^Killed\s*$/im },
  { kind: "infra", label: "timeout", re: /\bETIMEDOUT\b|Test timed out in \d+\s?ms|exceeded timeout of \d+\s?ms|Timeout - Async callback was not invoked/ },
  { kind: "infra", label: "port/permission", re: /\bEADDRINUSE\b|\bEACCES\b|\bEPERM\b/ },
  { kind: "infra", label: "runner config error", re: /Failed to load config|Error loading config|Invalid configuration|INTERNALERROR|unrecognized arguments|Unknown option|unknown option|Unknown argument|ERROR: usage:|ERROR: file or directory not found/ },
  { kind: "syntax", label: "SyntaxError", re: /(?<!raises\()(?<!Raises\()(?<!except )\b(?:SyntaxError|IndentationError|TabError)\b(?!.*(?:does not provide an export|Named export '|is not valid JSON|Unexpected end of JSON input|in JSON at position))/ },
  { kind: "syntax", label: "parse error", re: /Transform failed with \d+ error|\bParseError\b|Expected ";" but found|Failed to parse source|^\S+\.go:\d+:\d+: syntax error|^syntax error:/m },
  { kind: "import", label: "missing export", re: /does not provide an export named|cannot import name/ },
  { kind: "assertion", label: "AssertionError", re: /\bAssertionError\b|ERR_ASSERTION/ },
];
