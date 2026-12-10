import type { NextConfig } from "next";
import { securityHeaders } from "./config/security";

// The booth makes no outbound calls except to the inference API. That
// includes Next.js telemetry. Set NEXT_TELEMETRY_DISABLED=0 to opt back in.
process.env.NEXT_TELEMETRY_DISABLED ??= "1";

const nextConfig: NextConfig = {
  // The browser tests and `npm run shots` start their own dev server with their own build folder
  // (NEXT_DIST_DIR), cleared each run. A second `next dev` cannot share `.next` with yours (Next
  // locks it), and a dev cache left by another server can send the page into an endless reload.
  distDir: process.env.NEXT_DIST_DIR || ".next",
  // The Docker image builds with NEXT_OUTPUT=standalone: `.next/standalone` gets a server.js and
  // only the node_modules files the server loads. `npm start` needs the default output.
  output: process.env.NEXT_OUTPUT === "standalone" ? "standalone" : undefined,
  cacheComponents: true,
  partialPrefetching: true,
  poweredByHeader: false,
  // resvg is a native module: load it from node_modules at runtime instead of
  // bundling it. better-sqlite3 is already on Next's built-in list.
  serverExternalPackages: ["@resvg/resvg-js"],
  // The dev badge would sit on the booth screen. Keep it off.
  devIndicators: false,
  // Nothing here uses next/image, and its endpoint is on by default. Left on, /_next/image fetches
  // any path of this app for whoever asks: pointed at the event stream it holds a stream place with
  // nobody watching, and pointed at a drawing with a new "#n" each time it fills the disk with
  // cached copies. `unoptimized` makes it a 404. The cache size keeps Next.js from making the folder.
  images: { unoptimized: true, maximumDiskCacheSize: 0 },
  experimental: {
    // Next 16.4 asks the npm registry for security advisories during `next build` and `next dev`
    // (seen with `npm run offline`). The booth calls nothing but the inference API. Run `npm audit` instead.
    agentUpgrade: false,
    // Turbopack's file cache keeps a copy of the environment of the process that ran `next dev` or
    // `next build`: the API key and ADMIN_TOKEN from .env, and every token exported in that shell,
    // compressed inside .next*/cache where no search finds them. They outlive .env and travel with
    // any copy of the folder. This app compiles in seconds, so it does without the cache.
    turbopackFileSystemCacheForDev: false,
    turbopackFileSystemCacheForBuild: false,
  },
  // The booth can open on a numeric loopback address, including through a forwarded port. Next's
  // dev connection needs the hostname the browser actually opened, and allows only localhost itself.
  allowedDevOrigins: ["127.0.0.1", "[::1]"],
  // CSP and friends on every page and API route (config/security.ts).
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders(process.env.NODE_ENV !== "production") }];
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
