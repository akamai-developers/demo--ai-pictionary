/**
 * The response headers in config/security.ts: what the CSP allows, and
 * what it must never allow.
 */
import { describe, expect, it } from "vitest";
import { contentSecurityPolicy, securityHeaders } from "@config/security";

function directives(policy: string): Map<string, string[]> {
  return new Map(policy.split(";").map((part) => {
    const [name, ...values] = part.trim().split(/\s+/);
    return [name, values] as [string, string[]];
  }));
}

describe("Content-Security-Policy", () => {
  const production = directives(contentSecurityPolicy(false));
  const development = directives(contentSecurityPolicy(true));

  it("loads and connects only to the app itself", () => {
    for (const name of ["default-src", "connect-src", "font-src"]) expect(production.get(name)).toEqual(["'self'"]);
    expect(production.get("img-src")).toEqual(["'self'", "data:"]);
    expect(production.get("script-src")).toEqual(["'self'", "'unsafe-inline'"]);
    for (const values of production.values()) for (const value of values) expect(value).not.toMatch(/^https?:|\*/);
  });

  it("allows eval only in development", () => {
    expect(production.get("script-src")).not.toContain("'unsafe-eval'");
    expect(development.get("script-src")).toContain("'unsafe-eval'");
  });

  it("blocks plugins, frames, base tags, and being framed", () => {
    expect(production.get("object-src")).toEqual(["'none'"]);
    expect(production.get("frame-src")).toEqual(["'none'"]);
    expect(production.get("frame-ancestors")).toEqual(["'none'"]);
    expect(production.get("base-uri")).toEqual(["'none'"]);
  });

  it("never upgrades to https: the booth is plain http on localhost", () => {
    expect(production.has("upgrade-insecure-requests")).toBe(false);
    expect(production.has("block-all-mixed-content")).toBe(false);
  });

  it("comes with the other headers", () => {
    const names = securityHeaders(false).map((header) => header.key);
    expect(names).toEqual(["Content-Security-Policy", "X-Content-Type-Options", "X-Frame-Options", "Referrer-Policy", "Permissions-Policy"]);
  });
});
