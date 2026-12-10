/**
 * Guards for rules that live outside the type system:
 * - the public booth name matches its branding;
 * - brand colors in config/brand.ts match the CSS tokens;
 * - the settings a security review asked for stay set.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BRAND, COLORS } from "@config/brand";

const ROOT = path.resolve(__dirname, "../..");
describe("repo guards", () => {
  it("uses the public booth name", () => {
    expect(BRAND.name).toBe("AI Pictionary");
  });

  it("uses one name for the package and the Docker project and image", () => {
    const slug = BRAND.name.toLowerCase().replace(/\s+/g, "-");
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { name: string };
    expect(pkg.name).toBe(slug);
    const compose = fs.readFileSync(path.join(ROOT, "docker-compose.yml"), "utf8");
    expect(compose).toMatch(new RegExp(`^name: ${slug}$`, "m"));
    expect(compose).toMatch(new RegExp(`^\\s+image: ${slug}$`, "m"));
  });

  it("ships the Apache 2.0 license, and package.json and the image agree", () => {
    const license = fs.readFileSync(path.join(ROOT, "LICENSE"), "utf8");
    expect(license).toContain("Apache License");
    expect(license).toContain("Version 2.0, January 2004");
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { license?: string };
    expect(pkg.license).toBe("Apache-2.0");
    expect(fs.readFileSync(path.join(ROOT, "Dockerfile"), "utf8")).toMatch(/^COPY --from=build \/app\/LICENSE /m);
  });

  it("keeps .env out of the Docker build, since next build copies it into the standalone output", () => {
    const ignored = fs.readFileSync(path.join(ROOT, ".dockerignore"), "utf8").split("\n").map((line) => line.trim());
    expect(ignored).toContain(".env");
    expect(ignored).toContain(".env.*");
    const dockerfile = fs.readFileSync(path.join(ROOT, "Dockerfile"), "utf8");
    expect(dockerfile).not.toMatch(/COPY[^\n]*\.env/);
  });

  it("installs without dependency scripts, in the image too (see .npmrc)", () => {
    expect(fs.readFileSync(path.join(ROOT, ".npmrc"), "utf8")).toMatch(/^ignore-scripts=true$/m);
    const dockerfile = fs.readFileSync(path.join(ROOT, "Dockerfile"), "utf8");
    const copy = dockerfile.indexOf(".npmrc ./");
    expect(copy).toBeGreaterThan(-1);
    expect(copy).toBeLessThan(dockerfile.indexOf("RUN npm ci"));
  });

  it("keeps the image optimizer off: nothing uses it, and it fetches any path of the app for whoever asks", () => {
    const config = fs.readFileSync(path.join(ROOT, "next.config.ts"), "utf8");
    expect(config).toMatch(/images:\s*\{[^}]*unoptimized:\s*true/);
    const sources = ["src/app", "src/components"].flatMap((dir) => fs.readdirSync(path.join(ROOT, dir), { recursive: true, encoding: "utf8" }).map((file) => path.join(ROOT, dir, file)));
    for (const file of sources.filter((name) => /\.tsx?$/.test(name))) {
      expect(fs.readFileSync(file, "utf8"), file).not.toMatch(/from\s+["']next\/image["']/);
    }
  });

  it("keeps Turbopack's file cache off: it stores the environment, the API key included, in the build folder", () => {
    const config = fs.readFileSync(path.join(ROOT, "next.config.ts"), "utf8");
    expect(config).toMatch(/turbopackFileSystemCacheForDev:\s*false/);
    expect(config).toMatch(/turbopackFileSystemCacheForBuild:\s*false/);
  });

  it("starts the app itself on this machine only: under npm start no gateway guards it", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
    for (const name of ["dev", "start"]) expect(pkg.scripts[name], `npm run ${name}`).toMatch(/\s-H 127\.0\.0\.1(\s|$)/);
    // Every port the compose file publishes is on loopback. A bare "3000:3000" would be every interface.
    const lines = fs.readFileSync(path.join(ROOT, "docker-compose.yml"), "utf8").split("\n");
    const published: string[] = [];
    lines.forEach((line, at) => {
      if (!/^\s*ports:\s*$/.test(line)) return;
      const indent = line.search(/\S/);
      for (const next of lines.slice(at + 1)) {
        if (!next.trim() || next.trim().startsWith("#")) continue;
        if (next.search(/\S/) <= indent) break;
        published.push(next.trim().replace(/^-\s*/, "").replace(/^["']|["']$/g, ""));
      }
    });
    expect(published.length).toBeGreaterThan(0);
    for (const port of published) expect(port, port).toMatch(/^127\.0\.0\.1:/);
  });

  it("keeps the app behind the gateway in Docker: only the gateway publishes a port, and the app never holds the access key", () => {
    const lines = fs.readFileSync(path.join(ROOT, "docker-compose.yml"), "utf8").split("\n");
    // The lines of one service: everything under "  name:" that is indented deeper.
    const service = (name: string): string => {
      const start = lines.indexOf(`  ${name}:`);
      expect(start, `service ${name}`).toBeGreaterThan(-1);
      const rest = lines.slice(start + 1);
      const end = rest.findIndex((line) => /^ {0,2}\S/.test(line));
      return rest.slice(0, end === -1 ? rest.length : end).join("\n");
    };
    const app = service("app");
    expect(app).not.toMatch(/^\s*ports:/m);
    // env_file would pass the whole .env, the gateway's key included.
    expect(app).not.toMatch(/^\s*env_file:/m);
    expect(app).not.toMatch(/DEMO_API_KEY/);
    const gateway = service("gateway");
    expect(gateway).toMatch(/^\s*- "127\.0\.0\.1:\$\{GATEWAY_PORT:-8443\}:8443"$/m);
    // No key, no start.
    expect(gateway).toMatch(/DEMO_API_KEY: \$\{DEMO_API_KEY:\?/);
    expect(gateway).toMatch(/APP_UPSTREAM: app:3000/);
  });

  it("starts every test and check server on this machine only", () => {
    for (const file of ["playwright.config.ts", "scripts/shots.ts", "scripts/lib/server.ts"]) {
      expect(fs.readFileSync(path.join(ROOT, file), "utf8"), file).toMatch(/-H["',\s]+127\.0\.0\.1/);
    }
    // The screenshot server can be switched to live by a scene. It must never have the real key.
    expect(fs.readFileSync(path.join(ROOT, "scripts/shots.ts"), "utf8")).toMatch(/AKAMAI_API_KEY:\s*"shots-fake-key"/);
  });

  it("runs the container without privileges it does not need", () => {
    const compose = fs.readFileSync(path.join(ROOT, "docker-compose.yml"), "utf8");
    expect(compose).toMatch(/read_only:\s*true/);
    expect(compose).toMatch(/cap_drop:\s*\n\s*-\s*ALL/);
    expect(compose).toMatch(/no-new-privileges:true/);
    const dockerfile = fs.readFileSync(path.join(ROOT, "Dockerfile"), "utf8");
    expect(dockerfile).toMatch(/^USER node$/m);
    // The server can read its code and not rewrite it.
    expect(dockerfile).not.toMatch(/--chown=node:node \/app\/\.next/);
  });

  it("gives the renderer's child process an environment of its own, without the server's secrets", () => {
    const raster = fs.readFileSync(path.join(ROOT, "src/server/svg/raster.ts"), "utf8");
    expect(raster).toMatch(/env:\s*childEnv\(\)/);
    expect(raster).not.toMatch(/new Resvg\(svg, options\)\.render\(\)\.asPng\(\)\)\)/);
  });

  it("keeps CSS color tokens in sync with config/brand.ts", () => {
    const css = fs.readFileSync(path.join(ROOT, "src/app/globals.css"), "utf8");
    const tokens: Record<keyof typeof COLORS, string> = {
      bg: "--color-bg",
      akamaiBlue: "--color-akamai-blue",
      cyan: "--color-cyan",
      navy: "--color-navy",
      orange: "--color-orange",
      sideA: "--color-side-a",
      sideB: "--color-side-b",
      paper: "--color-paper",
      ink: "--color-ink",
      live: "--color-live",
      replay: "--color-replay",
      match: "--color-match",
      miss: "--color-miss",
      gold: "--color-gold",
    };
    for (const [key, token] of Object.entries(tokens) as [keyof typeof COLORS, string][]) {
      const match = css.match(new RegExp(`${token}:\\s*(#[0-9A-Fa-f]{6})\\s*;`));
      expect(match, `${token} missing from globals.css`).not.toBeNull();
      expect(match![1].toUpperCase(), token).toBe(COLORS[key].toUpperCase());
    }
  });

  it("uses Akamai's 2025 brand colors", () => {
    expect(COLORS.akamaiBlue).toBe("#00A4EB");
    expect(COLORS.navy).toBe("#002F6C");
    expect(COLORS.orange).toBe("#FF8B00");
    expect(COLORS.bg).toBe("#070B14");
    expect(COLORS.cyan).toBe("#00D1FF");
  });
});
