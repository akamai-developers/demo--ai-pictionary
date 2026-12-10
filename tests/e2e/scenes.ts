import { expect, type APIRequestContext, type Page } from "@playwright/test";

/**
 * The dev scene freezer (POST /api/dev/scene). The e2e server runs with
 * DEV_SCENES=1, so tests can put the arena in any phase of a recording.
 */

export type SceneRequest =
  | { action: "pick"; mode?: "live" | "replay" }
  | { action: "resume" }
  | { action: "play"; replayId?: string; attract?: boolean }
  | {
      action: "freeze";
      replayId?: string;
      phase: string;
      atMs?: number;
      attract?: boolean;
      dnf?: "a" | "b";
      queue?: string[];
      /** Votes cast as soon as the vote opens, as if from other machines: they do not end the vote. */
      votes?: { a: number; b: number };
      /** At the reveal, update the leaderboard as a live match would. */
      board?: "shift";
    };

export interface SceneState {
  matchId: string | null;
  phase: string;
  mode: string;
}

export async function scene(request: APIRequestContext, body: SceneRequest): Promise<SceneState> {
  const res = await request.post("/api/dev/scene", { data: body });
  expect(res.status(), JSON.stringify(body)).toBe(200);
  return (await res.json()) as SceneState;
}

/** Opens the booth and waits for its event stream. */
export async function openBooth(page: Page, url = "/"): Promise<void> {
  await page.goto(url, { waitUntil: "load" });
  await page.locator('[data-testid="booth"][data-connection="open"]').waitFor();
  await page.evaluate(() => document.fonts.ready);
}

/** Waits until the booth shows this phase and match. */
export async function showing(page: Page, state: SceneState): Promise<void> {
  await page.locator(`[data-testid="booth"][data-phase="${state.phase}"][data-match="${state.matchId ?? ""}"]`).waitFor();
}

/**
 * Visible text smaller than 1.125rem on screen, outside drawings and icons.
 * The size on screen is the computed font size times any CSS scale on the
 * way up (a judge bubble steps back to 72% during the vote).
 */
export async function tooSmallText(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const rootPx = parseFloat(getComputedStyle(document.documentElement).fontSize);
    const min = 1.125 * rootPx - 0.01;
    const found: string[] = [];
    const scaleOf = (el: HTMLElement) => {
      // Width on screen over layout width of the nearest block box: the product of every scale above it.
      // Rotation only makes it larger.
      let box: HTMLElement | null = el;
      while (box && getComputedStyle(box).display === "inline") box = box.parentElement;
      const width = box?.offsetWidth ?? 0;
      const ratio = box && width > 0 ? box.getBoundingClientRect().width / width : 1;
      // offsetWidth is rounded to whole pixels: ignore the last few percent.
      return ratio > 0.97 ? 1 : ratio;
    };
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const text = node.textContent?.trim();
      const el = node.parentElement;
      if (!text || !el) continue;
      if (el.closest("svg")) continue; // drawings and icons scale with their box
      const style = getComputedStyle(el);
      if (style.visibility === "hidden" || style.display === "none" || el.getClientRects().length === 0) continue;
      if (parseFloat(style.opacity) === 0 || el.closest('[style*="opacity: 0"], .opacity-0')) continue;
      const size = parseFloat(style.fontSize) * scaleOf(el);
      if (size < min) found.push(`${text.slice(0, 30)} (${size.toFixed(1)}px)`);
    }
    return found;
  });
}

/** Elements that stick out of the panel they belong to. Parts clipped by an ancestor inside the panel do not count. */
export async function overflowing(page: Page, ids: string[]): Promise<string[]> {
  return page.evaluate((list) => {
    const out: string[] = [];
    for (const id of list) {
      const el = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
      if (!el) continue;
      const box = el.getBoundingClientRect();
      for (const child of Array.from(el.querySelectorAll<HTMLElement | SVGElement>("*"))) {
        // Film strip frames slide in from outside. The confetti canvas reaches above the stage on purpose; it is empty and click-through.
        if (child.closest("[data-testid=gallery] img, [data-testid=confetti]")) continue;
        const r = child.getBoundingClientRect();
        let [left, top, right, bottom] = [r.left, r.top, r.right, r.bottom];
        for (let up = child.parentElement; up && up !== el; up = up.parentElement) {
          if (getComputedStyle(up).overflow === "visible") continue;
          const clip = up.getBoundingClientRect();
          [left, top, right, bottom] = [Math.max(left, clip.left), Math.max(top, clip.top), Math.min(right, clip.right), Math.min(bottom, clip.bottom)];
        }
        if (right - left <= 0 || bottom - top <= 0) continue;
        if (right > box.right + 1 || left < box.left - 1 || bottom > box.bottom + 1 || top < box.top - 1) {
          out.push(`${id}: <${child.tagName.toLowerCase()} class="${(child.getAttribute("class") ?? "").slice(0, 40)}">`);
        }
      }
    }
    return out;
  }, ids);
}

