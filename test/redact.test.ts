import { describe, expect, it } from "vitest";
import { redactSecrets } from "../src/redact.ts";

describe("redactSecrets", () => {
  it("masks provider key shapes, bearer tokens and labelled values", () => {
    const out = redactSecrets('key nvapi-abcdefghijklmnop and Authorization: Bearer abcdef1234567890 and "api_key": "abcd1234efgh5678"');
    expect(out).not.toMatch(/nvapi-abcdef|abcdef1234567890|abcd1234efgh5678/);
  });
  it("masks the value of a secret-looking env var even without a recognisable shape", () => {
    process.env.MY_TEST_TOKEN = "plainvalue-without-shape";
    try {
      expect(redactSecrets("echo plainvalue-without-shape done")).toBe("echo *** done");
    } finally {
      delete process.env.MY_TEST_TOKEN;
    }
  });
  it("leaves git shas and ordinary prose alone", () => {
    const s = "commit 0123456789abcdef0123456789abcdef01234567 fixes the build";
    expect(redactSecrets(s)).toBe(s);
  });
});
