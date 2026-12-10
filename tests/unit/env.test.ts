import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_BASE_URL, loadEnv } from "@/server/env";

const FAKE_KEY = "test-key-not-real-1234567890";
/** Long enough not to be called weak. */
const ADMIN_TOKEN = "op-token-0123456789abcdef";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("loadEnv", () => {
  it("uses defaults and replay mode when nothing is set", () => {
    const env = loadEnv({});
    expect(env.apiKey).toBeUndefined();
    expect(env.baseUrl).toBe(DEFAULT_BASE_URL);
    expect(env.visionModelId).toBe("gemma-4-26b-a4b-it");
    expect(env.demoMode).toBe("live");
    expect(env.eventName).toBe("local");
    expect(env.dataDir).toBe("./data");
    expect(env.mode).toBe("replay");
    expect(env.modeReason).toBe("no-key");
    expect(env.warnings).toEqual([]);
  });

  it("runs live when a key is present", () => {
    const env = loadEnv({ AKAMAI_API_KEY: FAKE_KEY });
    expect(env.mode).toBe("live");
    expect(env.modeReason).toBeNull();
  });

  it("honors DEMO_MODE=replay even with a key", () => {
    const env = loadEnv({ AKAMAI_API_KEY: FAKE_KEY, DEMO_MODE: "replay" });
    expect(env.mode).toBe("replay");
    expect(env.modeReason).toBe("demo-mode");
  });

  it("treats blank values as unset", () => {
    const env = loadEnv({ AKAMAI_API_KEY: "   ", ADMIN_TOKEN: "", EVENT_NAME: " " });
    expect(env.apiKey).toBeUndefined();
    expect(env.adminToken).toBeUndefined();
    expect(env.eventName).toBe("local");
    expect(env.mode).toBe("replay");
  });

  it("strips trailing slashes from URLs", () => {
    const env = loadEnv({ AKAMAI_BASE_URL: "https://example.test/v1/" });
    expect(env.baseUrl).toBe("https://example.test/v1");
  });

  it("falls back to defaults with a warning for invalid values", () => {
    const env = loadEnv({ DEMO_MODE: "sometimes", AKAMAI_BASE_URL: "ftp://nope", DATA_DIR: "/tmp/x" });
    expect(env.demoMode).toBe("live");
    expect(env.baseUrl).toBe(DEFAULT_BASE_URL);
    expect(env.dataDir).toBe("/tmp/x");
    expect(env.warnings.join("\n")).toMatch(/DEMO_MODE/);
    expect(env.warnings.join("\n")).toMatch(/AKAMAI_BASE_URL/);
  });

  it("rejects a vision model that is not in the catalog", () => {
    const env = loadEnv({ VISION_MODEL_ID: "gpt-oss-120b" });
    expect(env.visionModelId).toBe("gemma-4-26b-a4b-it");
    expect(env.warnings.join("\n")).toMatch(/VISION_MODEL_ID/);
  });

  it("warns about an operator token that could be guessed", () => {
    for (const weak of ["booth", "op-token", "fifteen-chars-1", "a token with spaces in it"]) {
      const env = loadEnv({ ADMIN_TOKEN: weak });
      expect(env.adminToken, weak).toBe(weak);
      expect(env.warnings.join("\n"), weak).toMatch(/ADMIN_TOKEN is weak.*openssl rand -hex 16/);
      expect(env.warnings.join("\n")).not.toContain(weak);
    }
    expect(loadEnv({ ADMIN_TOKEN }).warnings).toEqual([]);
  });

  it("keeps the caution of a setting from the version with phones, and says so", () => {
    // Each one meant the app could be reached from other machines. Operator commands were off
    // without a token then, and must not come back on because the setting lost its other uses.
    for (const source of [{ PUBLIC_URL: "http://192.168.1.20:3000" }, { TRUST_PROXY: "1" }, { PUBLIC_URL: "https://booth.example.test", TRUST_PROXY: "1" }]) {
      const env = loadEnv(source);
      expect(env.trustLoopback, JSON.stringify(source)).toBe(false);
      for (const key of Object.keys(source)) {
        expect(env.warnings.join("\n"), key).toMatch(new RegExp(`${key} is no longer used.*no request counts as the booth machine.*ADMIN_TOKEN`));
      }
      expect(env.warnings).toHaveLength(Object.keys(source).length);
    }
    // The old .env.example shipped these two lines as they are here. They change nothing, so they say nothing.
    const untouched = loadEnv({ PUBLIC_URL: "", TRUST_PROXY: "0" });
    expect(untouched.warnings).toEqual([]);
    expect(untouched.trustLoopback).toBe(true);
    expect(loadEnv({}).trustLoopback).toBe(true);
    expect(loadEnv({}).warnings).toEqual([]);
  });

  it("warns when the key would cross the network in clear text", () => {
    const warned = (source: Record<string, string>) => loadEnv(source).warnings.join("\n");
    expect(warned({ AKAMAI_API_KEY: FAKE_KEY, AKAMAI_BASE_URL: "http://203.0.113.9:8000/v1" })).toMatch(/plain http/);
    // The scheme is not case sensitive.
    expect(warned({ AKAMAI_API_KEY: FAKE_KEY, AKAMAI_BASE_URL: "HTTP://203.0.113.9:8000/v1" })).toMatch(/plain http/);
    // No key, https, or this machine: nothing to warn about.
    expect(warned({ AKAMAI_BASE_URL: "http://203.0.113.9:8000/v1" })).toBe("");
    expect(warned({ AKAMAI_API_KEY: FAKE_KEY, AKAMAI_BASE_URL: "https://203.0.113.9:8000/v1" })).toBe("");
    for (const local of ["http://127.0.0.1:3211/v1", "http://localhost:8000/v1", "http://[::1]:8000/v1"]) {
      expect(warned({ AKAMAI_API_KEY: FAKE_KEY, AKAMAI_BASE_URL: local }), local).toBe("");
    }
  });

  it("drops a base URL that holds a user name or password, without repeating it", () => {
    const env = loadEnv({ AKAMAI_API_KEY: FAKE_KEY, AKAMAI_BASE_URL: "https://someone:hunter2secret@api.example.test/v1" });
    expect(env.baseUrl).toBe(DEFAULT_BASE_URL);
    expect(env.warnings.join("\n")).toMatch(/AKAMAI_BASE_URL is invalid/);
    expect(env.warnings.join("\n")).not.toMatch(/hunter2secret|someone/);
    // An "@" later in the URL is not a password.
    expect(loadEnv({ AKAMAI_BASE_URL: "https://api.example.test/v1/@x" }).baseUrl).toBe("https://api.example.test/v1/@x");
  });

  it("never puts a secret value in a warning", () => {
    const longToken = "x".repeat(5000);
    const env = loadEnv({ AKAMAI_API_KEY: FAKE_KEY, ADMIN_TOKEN: longToken, AKAMAI_BASE_URL: "not a url" });
    for (const warning of env.warnings) {
      expect(warning).not.toContain(FAKE_KEY);
      expect(warning).not.toContain(longToken);
    }
  });
});
