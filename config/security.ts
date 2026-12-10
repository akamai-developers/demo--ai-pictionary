/**
 * Response headers for every page and API route, set in next.config.ts.
 *
 * The Content-Security-Policy is a second layer. The first is the SVG
 * engine: model output never reaches the page as markup, only as React
 * elements built from an allowlist. If a bug ever let something through,
 * this policy still stops it from loading anything from outside the app or
 * sending anything out. That matches the booth's rule: no runtime CDN, and
 * the only outbound calls are the server's to the inference API.
 *
 * Choices:
 * - `script-src 'unsafe-inline'`: Next.js streams inline scripts with the
 *   page. A nonce would fix that, but Next.js cannot add one to the static
 *   shell that Cache Components serves (node_modules/next/dist/docs, CSP
 *   guide: "Partial Prerendering is incompatible with nonce-based CSP").
 *   Scripts from other origins are still blocked.
 * - `'unsafe-eval'` in development only: React uses eval for its dev tools.
 * - No `upgrade-insecure-requests`: the booth is plain http on localhost.
 * - `frame-ancestors 'none'`: nobody can frame the booth and catch taps
 *   meant for it.
 */

export function contentSecurityPolicy(dev: boolean): string {
  const directives: Record<string, string[]> = {
    "default-src": ["'self'"],
    "script-src": ["'self'", "'unsafe-inline'", ...(dev ? ["'unsafe-eval'"] : [])],
    "style-src": ["'self'", "'unsafe-inline'"],
    // data: for nothing today, but SVG and CSS often use it.
    "img-src": ["'self'", "data:"],
    "font-src": ["'self'"],
    // The event stream, commands, and the dev server's reload socket.
    "connect-src": ["'self'"],
    "media-src": ["'none'"],
    "object-src": ["'none'"],
    "frame-src": ["'none'"],
    "worker-src": ["'self'"],
    "manifest-src": ["'self'"],
    "base-uri": ["'none'"],
    "form-action": ["'self'"],
    "frame-ancestors": ["'none'"],
  };
  return Object.entries(directives)
    .map(([name, values]) => `${name} ${values.join(" ")}`)
    .join("; ");
}

export function securityHeaders(dev: boolean): { key: string; value: string }[] {
  return [
    { key: "Content-Security-Policy", value: contentSecurityPolicy(dev) },
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "X-Frame-Options", value: "DENY" },
    { key: "Referrer-Policy", value: "same-origin" },
    { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()" },
  ];
}
