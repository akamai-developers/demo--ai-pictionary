/**
 * Environment loader. Server only.
 *
 * Invalid values do not crash the booth. Each bad variable falls back to its
 * default and adds a warning. Warnings name the variable and never include a
 * secret's value.
 */

import { z } from "zod";
import { getModel, VISION_JUDGE_MODEL_ID } from "@config/models";

export const DEFAULT_BASE_URL = "https://api.akamai-inference.com/v1";

const SECRET_KEYS = new Set(["AKAMAI_API_KEY", "ADMIN_TOKEN"]);

const schema = z.object({
  AKAMAI_API_KEY: z.string().min(1).optional(),
  AKAMAI_BASE_URL: z.url({ protocol: /^https?$/ }).default(DEFAULT_BASE_URL),
  VISION_MODEL_ID: z.string().min(1).default(VISION_JUDGE_MODEL_ID),
  DEMO_MODE: z.enum(["live", "replay"]).default("live"),
  EVENT_NAME: z.string().max(80).default("local"),
  ADMIN_TOKEN: z.string().min(1).optional(),
  DATA_DIR: z.string().min(1).default("./data"),
});

/** An operator token shorter than this can be guessed by trying. */
export const ADMIN_TOKEN_MIN_CHARS = 16;

/** True for a URL on this machine: localhost, 127.x.x.x, or [::1]. */
function isLoopbackUrl(url: URL): boolean {
  return /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i.test(url.hostname);
}

type RawEnv = z.infer<typeof schema>;
type EnvKey = keyof RawEnv;

const KEYS = Object.keys(schema.shape) as EnvKey[];

export type ModeReason = "no-key" | "demo-mode" | null;

export interface AppEnv {
  apiKey: string | undefined;
  baseUrl: string;
  visionModelId: string;
  demoMode: "live" | "replay";
  eventName: string;
  adminToken: string | undefined;
  dataDir: string;
  /**
   * A request from this machine's loopback, with no forwarding header,
   * counts as the booth machine. False while .env still sets PUBLIC_URL or
   * TRUST_PROXY=1: see the warning in `loadEnv`.
   */
  trustLoopback: boolean;
  /** The mode the server starts in. A live failure can still switch it to replay later. */
  mode: "live" | "replay";
  modeReason: ModeReason;
  warnings: string[];
}

export function loadEnv(source: Record<string, string | undefined> = process.env): AppEnv {
  const input: Partial<Record<EnvKey, string>> = {};
  for (const key of KEYS) {
    const value = source[key]?.trim();
    if (value) input[key] = value;
  }

  const warnings: string[] = [];
  // Settings from the version that phones could join. Each one said the app could be reached from
  // other machines, maybe through a proxy that makes every visitor look like this one. A booth that
  // still has one keeps the caution it had: no request counts as the booth machine until it is gone.
  const outside = [source.PUBLIC_URL?.trim() ? "PUBLIC_URL" : "", source.TRUST_PROXY?.trim() === "1" ? "TRUST_PROXY" : ""].filter(Boolean);
  for (const key of outside) {
    warnings.push(
      `${key} is no longer used: the booth answers on this machine only. Until you remove it from .env, no request counts as the booth machine, so operator commands need ADMIN_TOKEN.`,
    );
  }
  // A user name or password in the URL would be printed by the scripts and sent nowhere useful:
  // fetch refuses such URLs. Drop it without repeating it.
  if (input.AKAMAI_BASE_URL && /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(input.AKAMAI_BASE_URL)) {
    delete input.AKAMAI_BASE_URL;
    warnings.push("AKAMAI_BASE_URL is invalid (it holds a user name or password). Using the default.");
  }
  let parsed = schema.safeParse(input);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const key = issue.path[0] as EnvKey;
      if (!(key in input)) continue;
      delete input[key];
      warnings.push(
        SECRET_KEYS.has(key)
          ? `${key} is invalid. Ignoring it.`
          : `${key} is invalid (${issue.message}). Using the default.`,
      );
    }
    parsed = schema.safeParse(input);
  }
  if (!parsed.success) {
    // Every field is optional or has a default, so this cannot happen.
    throw new Error("Environment could not be parsed after dropping invalid values.");
  }
  const raw = parsed.data;

  let visionModelId = raw.VISION_MODEL_ID;
  if (!getModel(visionModelId)?.capabilities.includes("vision")) {
    warnings.push(
      `VISION_MODEL_ID "${visionModelId}" is not a vision model in config/models.ts. Using ${VISION_JUDGE_MODEL_ID}.`,
    );
    visionModelId = VISION_JUDGE_MODEL_ID;
  }

  if (raw.ADMIN_TOKEN && (raw.ADMIN_TOKEN.length < ADMIN_TOKEN_MIN_CHARS || /\s/.test(raw.ADMIN_TOKEN))) {
    warnings.push(
      `ADMIN_TOKEN is weak: use at least ${ADMIN_TOKEN_MIN_CHARS} characters and no spaces. Make one with: openssl rand -hex 16`,
    );
  }
  // The parsed scheme, which is lower case whatever was typed: "HTTP://" is plain http too.
  const baseUrl = new URL(raw.AKAMAI_BASE_URL);
  if (raw.AKAMAI_API_KEY && baseUrl.protocol === "http:" && !isLoopbackUrl(baseUrl)) {
    warnings.push("AKAMAI_BASE_URL is plain http. The API key crosses the network unencrypted on every call. Use https.");
  }

  let mode: AppEnv["mode"] = "live";
  let modeReason: ModeReason = null;
  if (raw.DEMO_MODE === "replay") {
    mode = "replay";
    modeReason = "demo-mode";
  } else if (!raw.AKAMAI_API_KEY) {
    mode = "replay";
    modeReason = "no-key";
  }

  return {
    apiKey: raw.AKAMAI_API_KEY,
    baseUrl: raw.AKAMAI_BASE_URL.replace(/\/+$/, ""),
    visionModelId,
    demoMode: raw.DEMO_MODE,
    eventName: raw.EVENT_NAME,
    adminToken: raw.ADMIN_TOKEN,
    dataDir: raw.DATA_DIR,
    trustLoopback: outside.length === 0,
    mode,
    modeReason,
    warnings,
  };
}

let cached: AppEnv | undefined;

/** The process-wide env, parsed once. Warnings print once at first use. */
export function getEnv(): AppEnv {
  if (!cached) {
    cached = loadEnv(process.env);
    for (const warning of cached.warnings) console.warn(`[env] ${warning}`);
  }
  return cached;
}
