import { expect, test, type Page } from "@playwright/test";
import { AKAMAI_MODELS, getModel } from "@config/models";
import { openBooth, overflowing, scene, showing, tooSmallText } from "./scenes";

/**
 * The end of a match on the booth screen: the judge's verdict, the vote,
 * the reveal, the leaderboard, and the gallery. Recordings play in replay
 * mode; the dev scene freezer stops them at the moment a test needs.
 */

test.afterAll(async ({ request }) => {
  await scene(request, { action: "pick" });
  await scene(request, { action: "resume" });
});

/** Every model name, id, and maker, for the blind check. */
const IDENTITIES = AKAMAI_MODELS.flatMap((model) => [model.name, model.id, model.provider]);

async function stageText(page: Page): Promise<string> {
  return (await page.getByTestId("stage").innerText()).toLowerCase();
}

async function boardOrder(page: Page): Promise<string[]> {
  return page.getByTestId("leaderboard-row").evaluateAll((rows) => rows.map((row) => row.getAttribute("data-model") ?? ""));
}

test("the judge's guesses type out and get a MATCH or MISS stamp, with no model named on the stage", async ({ page, request }) => {
  await openBooth(page);
  const judge = await scene(request, { action: "freeze", replayId: "trex-ramen", phase: "judge", atMs: 2_500 });
  await showing(page, judge);
  await expect(page.getByTestId("judge-a")).toContainText("Brown bird eating noodles");
  await expect(page.getByTestId("judge-b")).toContainText("Green dinosaur eating noodles");
  await expect(page.getByTestId("stamp-a")).toHaveAttribute("data-match", "0");
  await expect(page.getByTestId("stamp-a")).toContainText(/Miss\s*\d+%/i);
  await expect(page.getByTestId("stamp-b")).toHaveAttribute("data-match", "1");
  await expect(page.getByTestId("stamp-b")).toContainText(/Match\s*\d+%/i);
  // The blind holds on screen: badges still say Mystery model, and no name is anywhere on the stage.
  await expect(page.getByTestId("badge-a")).toHaveAttribute("data-flipped", "0");
  const text = await stageText(page);
  for (const identity of IDENTITIES) expect(text, identity).not.toContain(identity.toLowerCase());
});

test("a tap on a drawing votes, and it ends the vote for the crowd", async ({ page, request }) => {
  await openBooth(page);
  const vote = await scene(request, { action: "freeze", replayId: "lighthouse-storm", phase: "vote", atMs: 1_000 });
  await showing(page, vote);
  await expect(page.getByTestId("vote-ring")).toBeVisible();
  await expect(page.getByTestId("vote-bar")).toBeVisible();
  await expect(page.getByTestId("vote-caption")).toContainText("Tap the drawing you like best");
  await page.getByTestId("vote-a").click();
  await expect(page.getByTestId("booth")).toHaveAttribute("data-phase", "reveal");
  await expect(page.getByTestId("winner-a")).toHaveAttribute("data-decided", "crowd");
  await expect(page.getByTestId("decided-a")).toHaveText("Your pick");
  await expect(page.getByTestId("loser-b")).toBeVisible();
});

test("votes that are not the booth's own move the tug-of-war bar and leave the vote open", async ({ page, request }) => {
  await openBooth(page);
  const vote = await scene(request, { action: "freeze", replayId: "giraffe-balloon", phase: "vote", atMs: 1_000 });
  await showing(page, vote);
  const bar = page.getByTestId("vote-bar");
  await expect(bar).toHaveAttribute("data-a", "0");
  await expect(page.getByTestId("vote-caption")).toHaveText("Tap the drawing you like best");
  // A request with a forwarding header did not come straight from this machine's browser, so the
  // server does not take it for the booth's tap: the vote counts and stays open.
  for (const [deviceId, side] of [
    ["e2e-voter-1", "a"],
    ["e2e-voter-2", "a"],
    ["e2e-voter-3", "b"],
  ] as const) {
    const res = await request.post("/api/arena/command", {
      data: { type: "vote", deviceId, matchId: vote.matchId, side },
      headers: { "x-forwarded-for": "203.0.113.7" },
    });
    expect((await res.json()).ok).toBe(true);
  }
  await expect(bar).toHaveAttribute("data-a", "2");
  await expect(bar).toHaveAttribute("data-b", "1");
  await expect(page.getByTestId("votes-a")).toContainText("2");
  await expect(page.getByTestId("vote-caption")).toHaveText("3 votes");
  await expect(page.getByTestId("booth")).toHaveAttribute("data-phase", "vote");
});

test("a booth the server cannot tell from another machine shows its own vote and waits out the clock", async ({ page, request }) => {
  // In Docker every request comes from Docker's address, never from this machine. A forwarding
  // header on this page's own commands has the same effect: the server does not take them for the booth's.
  await page.route("**/api/arena/command", (route) => route.continue({ headers: { ...route.request().headers(), "x-forwarded-for": "203.0.113.7" } }));
  await openBooth(page);
  const vote = await scene(request, { action: "freeze", replayId: "giraffe-balloon", phase: "vote", atMs: 1_000 });
  await showing(page, vote);
  await page.getByTestId("vote-b").click();
  await expect(page.getByTestId("vote-bar")).toHaveAttribute("data-b", "1");
  await expect(page.getByTestId("vote-b")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("vote-caption")).toHaveText("You voted B. 1 vote");
  await expect(page.getByTestId("booth")).toHaveAttribute("data-phase", "vote");
});

test("the reveal flips both badges to the real names, crowns the winner with confetti, and dims the loser", async ({ page, request }) => {
  await openBooth(page);
  const reveal = await scene(request, { action: "freeze", replayId: "lighthouse-storm", phase: "reveal", atMs: 500 });
  await showing(page, reveal);
  const replay = { a: getModel("glm-5.3")!, b: getModel("gemma-4-26b-a4b-it")! };
  await expect(page.getByTestId("badge-a")).toHaveAttribute("data-flipped", "1");
  await expect(page.getByTestId("name-a")).toContainText(replay.a.name);
  await expect(page.getByTestId("name-b")).toContainText(replay.b.name);
  const winner = (await page.getByTestId("winner-a").count()) > 0 ? "a" : "b";
  const loser = winner === "a" ? "b" : "a";
  await expect(page.getByTestId(`winner-${winner}`)).toContainText("Winner");
  await expect(page.getByTestId(`decided-${winner}`)).toHaveText("Judge's pick");
  // The plate names the winner, large enough to read across the aisle, and the winning paper glows.
  await expect(page.getByTestId(`winner-name-${winner}`)).toHaveText(replay[winner].name);
  await expect(page.getByTestId(`winner-glow-${winner}`)).toBeVisible();
  await expect(page.getByTestId(`winner-glow-${loser}`)).toHaveCount(0);
  // A player's match: no call to play in the header.
  await expect(page.getByTestId("attract-call")).toHaveCount(0);
  await expect(page.getByTestId(`loser-${loser}`)).toBeVisible();
  await expect(page.getByTestId(`status-${winner}`)).toHaveAttribute("data-status", "winner");
  await expect(page.getByTestId("vs")).toHaveAttribute("data-mode", "result");
  await expect(page.getByTestId("seam-result")).toHaveText(`${winner.toUpperCase()} wins`);
  // Confetti fires for a reveal this page saw happen.
  await expect(page.getByTestId("confetti")).toHaveAttribute("data-fired", reveal.matchId!);
  // The two models that played light up on the board.
  await expect(page.locator(`[data-testid="leaderboard-row"][data-model="${replay[winner].id}"]`)).toHaveAttribute("data-mark", "won");
  await expect(page.locator(`[data-testid="leaderboard-row"][data-model="${replay[loser].id}"]`)).toHaveAttribute("data-mark", "lost");
});

test("a page loaded during a reveal shows it at once, without confetti", async ({ page, request }) => {
  const reveal = await scene(request, { action: "freeze", replayId: "fox-headphones", phase: "reveal", atMs: 1_000 });
  await openBooth(page);
  await showing(page, reveal);
  await expect(page.getByTestId("badge-a")).toHaveAttribute("data-flipped", "1");
  await expect(page.getByTestId("confetti")).toHaveAttribute("data-fired", "");
});

test("after a rated result the leaderboard rows move and show the rating change", async ({ page, request }) => {
  await scene(request, { action: "pick" });
  await openBooth(page);
  const order = await boardOrder(page);
  const reveal = await scene(request, { action: "freeze", replayId: "giraffe-balloon", phase: "reveal", atMs: 500, votes: { a: 0, b: 3 }, board: "shift" });
  await showing(page, reveal);
  const winnerId = "gemma-4-26b-a4b-it";
  const row = page.locator(`[data-testid="leaderboard-row"][data-model="${winnerId}"]`);
  await expect(row).toHaveAttribute("data-mark", "won");
  await expect(row.getByTestId("rating-delta")).toHaveText(/^\+\d/);
  await expect(row.getByTestId("rank-move")).toBeVisible();
  const moved = await boardOrder(page);
  expect(moved.indexOf(winnerId)).toBeLessThan(order.indexOf(winnerId));
  // The next scene puts the stored board back.
  await scene(request, { action: "pick" });
  await expect.poll(() => boardOrder(page)).toEqual(order);
});

test("the winning drawing flies from its bay into the first frame of the film strip", async ({ page, request }) => {
  await openBooth(page);
  const flight = page.getByTestId("gallery-flight");
  const flew = page.waitForFunction(() => document.querySelector('[data-testid="gallery-flight"]')?.getAttribute("data-flying") === "1", null, {
    timeout: 15_000,
    polling: "raf",
  });
  const gallery = await scene(request, { action: "freeze", replayId: "lighthouse-storm", phase: "gallery", atMs: 200 });
  await showing(page, gallery);
  await flew;
  const first = page.getByTestId("gallery-item").first();
  const src = await flight.getAttribute("src");
  expect(src).toMatch(/\/api\/matches\/[^/]+\/[ab]\.png$/);
  await expect(first).toHaveAttribute("src", src!);
  await expect(first).toHaveCSS("opacity", "1");
  await expect(flight).not.toHaveAttribute("data-flying", "1");
});

test("the bays keep showing the finished match while they fade out to the picker", async ({ page, request }) => {
  await openBooth(page);
  const gallery = await scene(request, { action: "freeze", replayId: "lighthouse-storm", phase: "gallery", atMs: 3_500 });
  await showing(page, gallery);
  // In pick the arena drops the match. Read the leaving bays in the commit where the phase turns, before they are gone.
  await page.evaluate(() => {
    const w = window as unknown as { __leaving: Record<string, string | null>[] };
    w.__leaving = [];
    const booth = document.querySelector('[data-testid="booth"]')!;
    new MutationObserver(() => {
      if (booth.getAttribute("data-phase") !== "pick" || w.__leaving.length > 0) return;
      w.__leaving.push({
        seam: document.querySelector('[data-testid="vs"]')?.getAttribute("data-mode") ?? null,
        flipped: document.querySelector('[data-testid="badge-b"]')?.getAttribute("data-flipped") ?? null,
      });
    }).observe(booth, { attributes: true, attributeFilter: ["data-phase"] });
  });
  await scene(request, { action: "resume" });
  await expect(page.getByTestId("booth")).toHaveAttribute("data-phase", "pick");
  const leaving = await page.evaluate(() => (window as unknown as { __leaving: Record<string, string | null>[] }).__leaving);
  // Names stay flipped and the seam keeps the result: no flash of "Mystery model" or VS as the bays leave.
  expect(leaving).toEqual([{ seam: "result", flipped: "1" }]);
  await expect(page.getByTestId("picker")).toBeVisible();
  await expect(page.getByTestId("bay-b")).toHaveCount(0);
});

test("attract matches call for a tap, and a tap on a drawing in their vote is a vote", async ({ page, request }) => {
  await openBooth(page);
  const draw = await scene(request, { action: "freeze", replayId: "whale-city", phase: "draw", atMs: 6_000, attract: true });
  await showing(page, draw);
  await expect(page.getByTestId("tap-to-play")).toBeVisible();
  await expect(page.getByTestId("attract-call")).toHaveText("Tap anywhere to play");

  const vote = await scene(request, { action: "freeze", replayId: "whale-city", phase: "vote", atMs: 1_000, attract: true });
  await showing(page, vote);
  await page.getByTestId("vote-b").click();
  // A vote, not a wake: the match goes on to its reveal instead of the picker.
  await expect(page.getByTestId("booth")).toHaveAttribute("data-phase", "reveal");
  await expect(page.getByTestId("winner-b")).toBeVisible();
});

test("the operator panel opens on Ctrl+K, skips a match, and closes on Escape", async ({ page, request }) => {
  await openBooth(page);
  const draw = await scene(request, { action: "freeze", replayId: "astronaut-dog", phase: "draw", atMs: 6_000 });
  await showing(page, draw);
  await page.keyboard.press("Control+k");
  const panel = page.getByTestId("operator");
  await expect(panel).toBeVisible();
  await expect(page.getByTestId("operator-status")).toContainText("replay · draw");
  // Replay mode plays recordings only: no custom prompt.
  await expect(page.getByTestId("operator-prompt")).toBeDisabled();
  await page.getByTestId("operator-mode-replay").click();
  await expect(page.getByTestId("operator-message")).toHaveText("Replay mode is on.");
  await page.getByTestId("operator-skip").click();
  await expect(page.getByTestId("booth")).toHaveAttribute("data-phase", "pick");
  await expect(page.getByTestId("operator-message")).toHaveText("Skipped.");
  await expect(page.getByTestId("picker")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await page.keyboard.press("Control+k");
  await expect(panel).toBeVisible();
  await page.keyboard.press("Control+k");
  await expect(panel).toHaveCount(0);
});

test("no text is too small and nothing overflows in the payoff phases", async ({ page, request }) => {
  await openBooth(page);
  for (const [name, body] of [
    ["judge", { action: "freeze", replayId: "trex-ramen", phase: "judge", atMs: 2_500 }],
    ["vote", { action: "freeze", replayId: "giraffe-balloon", phase: "vote", atMs: 2_000, votes: { a: 3, b: 5 } }],
    ["reveal", { action: "freeze", replayId: "fox-headphones", phase: "reveal", atMs: 1_000 }],
    ["reveal-dnf", { action: "freeze", replayId: "giraffe-balloon", phase: "reveal", atMs: 1_000, dnf: "b" }],
    ["gallery", { action: "freeze", replayId: "lighthouse-storm", phase: "gallery", atMs: 1_000 }],
  ] as const) {
    const state = await scene(request, body);
    await showing(page, state);
    await page.waitForTimeout(2_600);
    expect(await tooSmallText(page), name).toEqual([]);
    expect(await overflowing(page, ["badge-a", "badge-b", "telemetry-a", "telemetry-b", "vote-bar", "leaderboard", "gallery", "prompt"]), name).toEqual([]);
  }
  await page.keyboard.press("Control+k");
  await page.getByTestId("operator").waitFor();
  expect(await tooSmallText(page), "operator").toEqual([]);
  await page.keyboard.press("Escape");
});
