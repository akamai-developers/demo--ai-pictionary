import { describe, expect, it } from "vitest";
import { DRAW } from "@config/arena";
import { ManualClock } from "@/server/clock";
import { COMPLETE_GRACE_MS, runSide, type DrawEvent, type RecordedDelta, type SideRunOptions } from "@/server/inference/side";
import { compactDeltas, type ReplaySide } from "@/server/replay/format";
import { replayDeltas } from "@/server/replay/playback";
import { blindRedactor } from "@/server/svg/redact";
import { assertCleanSvg } from "../helpers/svg";
import { contentSteps, script, SIMPLE_SVG, type Step } from "../helpers/streams";

async function run(clock: ManualClock, open: SideRunOptions["open"], extra: Partial<SideRunOptions> = {}) {
  const events: DrawEvent[] = [];
  const deltas: RecordedDelta[] = [];
  const promise = runSide({
    side: "a",
    open,
    idPrefix: "t1-a",
    clock,
    firstTokenTimeoutMs: 8_000,
    stallTimeoutMs: 12_000,
    deadline: clock.now() + 45_000,
    onEvent: (event) => events.push(event),
    onDelta: (delta) => deltas.push(delta),
    ...extra,
  });
  await clock.runAll();
  const result = await promise;
  const statuses = events.flatMap((e) => (e.type === "draw.status" ? [e.status] : []));
  const ops = events.flatMap((e) => (e.type === "draw.op" ? [e.op] : []));
  const reasoning = events.flatMap((e) => (e.type === "draw.reasoning" ? [e.text] : []));
  const telemetry = events.flatMap((e) => (e.type === "draw.telemetry" ? [e] : []));
  return { result, events, statuses, ops, reasoning, telemetry, deltas };
}

describe("runSide", () => {
  it("draws a complete SVG, then stops the request after a short grace", async () => {
    const clock = new ManualClock();
    const s = script(clock, [...contentSteps(SIMPLE_SVG), { at: 400, delta: { content: "\nThis drawing shows a sun." } }], { hang: true });
    const { result, statuses, ops } = await run(clock, s.open);

    expect(result.status).toBe("done");
    expect(result.end).toBe("complete");
    expect(statuses).toEqual(["connecting", "thinking", "drawing", "done"]);
    expect(result.svg).toContain("<circle");
    assertCleanSvg(result.svg);
    expect(ops.at(-1)).toMatchObject({ kind: "close", node: 0 });
    // The root closed at 250 ms. The trailing prose does not end the stream, so the grace does.
    expect(s.abortedAt).toBe(250 + COMPLETE_GRACE_MS);
    expect(result.telemetry.elapsedMs).toBe(250);
    expect(result.streamEndMs).toBe(250 + COMPLETE_GRACE_MS);
  });

  it("uses the final token count when the stream ends inside the grace", async () => {
    const clock = new ManualClock();
    // A server that reports usage only at the end, with several tokens per chunk.
    const steps: Step[] = [...contentSteps(SIMPLE_SVG, 100, 50, null), { at: 300, delta: { tokens: 97, finishReason: "stop" } }];
    const s = script(clock, steps);
    const { result } = await run(clock, s.open);
    expect(result.end).toBe("complete");
    expect(result.finishReason).toBe("stop");
    expect(result.telemetry.tokens).toBe(97);
    expect(result.telemetry.elapsedMs).toBe(250);
    expect(result.streamEndMs).toBe(300);
  });

  it("estimates tokens from characters until the server reports a count", async () => {
    const clock = new ManualClock();
    const pieces = SIMPLE_SVG.slice(0, 3);
    const s = script(clock, contentSteps(pieces, 100, 50, null), { hang: true });
    const { deltas } = await run(clock, s.open, { stallTimeoutMs: 1_000 });
    const chars = pieces.join("").length;
    expect(deltas.at(-1)!.tokens).toBe(Math.round(chars / 2.4));
  });

  it("measures TTFT, first stroke, elapsed time, and tokens per second", async () => {
    const clock = new ManualClock();
    const steps: Step[] = [
      { at: 600, delta: { reasoning: "Plan: a sun.", tokens: 4 } },
      ...contentSteps(SIMPLE_SVG, 1_100, 100, 10).map((step) => ({ ...step, delta: { ...step.delta!, tokens: step.delta!.tokens! + 4 } })),
    ];
    const s = script(clock, steps);
    const { result, telemetry } = await run(clock, s.open);
    expect(result.telemetry.ttftMs).toBe(600);
    // The rect is the first shape. It arrives with the second content piece.
    expect(result.telemetry.firstStrokeMs).toBe(1_200);
    expect(result.firstContentMs).toBe(1_100);
    expect(result.telemetry.elapsedMs).toBe(1_400);
    expect(result.telemetry.tokens).toBe(44);
    // 43 tokens after the first, over 0.8 s from the first token to the last.
    expect(result.telemetry.tokensPerSec).toBeCloseTo(43 / 0.8, 1);
    // Telemetry ticks while the side runs, then one final update.
    expect(telemetry.length).toBeGreaterThanOrEqual(5);
    expect(telemetry.at(-1)).toMatchObject({ tokens: 44, elapsedMs: 1_400 });
  });

  it("gives up with no-response when no token arrives before the first-token timeout", async () => {
    const clock = new ManualClock();
    const s = script(clock, [{ at: 9_000, delta: { content: SIMPLE_SVG.join("") } }]);
    const { result, statuses } = await run(clock, s.open);
    expect(result.end).toBe("no-response");
    expect(result.status).toBe("dnf");
    expect(result.svg).toBe("");
    // No final status: the caller retries with another model or marks it "dnf".
    expect(statuses).toEqual(["connecting"]);
    expect(s.abortedAt).toBe(8_000);
  });

  it("gives up with no-response when the request never starts", async () => {
    const clock = new ManualClock();
    const s = script(clock, [], { connectMs: 60_000 });
    const { result } = await run(clock, s.open, { firstTokenTimeoutMs: 3_000 });
    expect(result.end).toBe("no-response");
    expect(s.abortedAt).toBe(3_000);
  });

  it("counts reasoning as activity: a thinking model does not time out", async () => {
    const clock = new ManualClock();
    const thinking: Step[] = Array.from({ length: 10 }, (_, i) => ({ at: 500 + i * 1_000, delta: { reasoning: `step ${i} ` } }));
    const s = script(clock, [...thinking, ...contentSteps(SIMPLE_SVG, 11_000)]);
    const { result, statuses } = await run(clock, s.open);
    expect(result.end).toBe("complete");
    expect(result.status).toBe("done");
    expect(statuses).toEqual(["connecting", "thinking", "drawing", "done"]);
  });

  it("uses the drawing so far when tokens stop arriving", async () => {
    const clock = new ManualClock();
    const s = script(clock, contentSteps(SIMPLE_SVG.slice(0, 2)), { hang: true });
    const { result } = await run(clock, s.open, { stallTimeoutMs: 5_000 });
    expect(result.end).toBe("stalled");
    expect(result.status).toBe("done");
    expect(result.svg).toContain("<rect");
    assertCleanSvg(result.svg);
    expect(s.abortedAt).toBe(150 + 5_000);
  });

  it("closes whatever has arrived at the draw cap", async () => {
    const clock = new ManualClock();
    const slow: Step[] = [
      ...contentSteps(SIMPLE_SVG.slice(0, 2), 100, 1_000),
      ...Array.from({ length: 60 }, (_, i) => ({ at: 2_000 + i * 1_000, delta: { content: `<circle cx="${i * 5}" cy="50" r="4"/>` } })),
    ];
    const s = script(clock, slow);
    const { result } = await run(clock, s.open, { deadline: clock.now() + 20_000 });
    expect(result.end).toBe("cap");
    expect(result.status).toBe("done");
    expect(result.telemetry.elapsedMs).toBe(20_000);
    expect(s.abortedAt).toBe(20_000);
    assertCleanSvg(result.svg);
  });

  it("keeps the drawing when the stream fails after it started", async () => {
    const clock = new ManualClock();
    const s = script(clock, [...contentSteps(SIMPLE_SVG.slice(0, 2)), { at: 500, error: new Error("socket hang up") }]);
    const { result } = await run(clock, s.open);
    expect(result.end).toBe("error");
    expect(result.status).toBe("done");
    expect(result.error).toContain("socket hang up");
    assertCleanSvg(result.svg);
  });

  it("reports no-response when the request fails before any token", async () => {
    const clock = new ManualClock();
    const s = script(clock, [], { connectMs: 200, openError: new Error("connect ECONNREFUSED") });
    const { result } = await run(clock, s.open);
    expect(result.end).toBe("no-response");
    expect(result.status).toBe("dnf");
    expect(result.error).toContain("ECONNREFUSED");
  });

  it("reports no-response for a stream that ends with no text at all, and shows nothing", async () => {
    const clock = new ManualClock();
    const s = script(clock, [{ at: 300, delta: { tokens: 0, finishReason: "stop" } }]);
    const { result, statuses } = await run(clock, s.open);
    expect(result).toMatchObject({ end: "no-response", status: "dnf", error: "empty response", finishReason: "stop" });
    expect(statuses).toEqual(["connecting"]);
  });

  it("closes a drawing that ends without </svg>", async () => {
    const clock = new ManualClock();
    const s = script(clock, [...contentSteps(SIMPLE_SVG.slice(0, 3)), { at: 400, delta: { finishReason: "length", tokens: 4096 } }]);
    const { result } = await run(clock, s.open);
    expect(result.end).toBe("finished");
    expect(result.finishReason).toBe("length");
    expect(result.status).toBe("done");
    expect(result.telemetry.tokens).toBe(4096);
    assertCleanSvg(result.svg);
  });

  it("marks a side with no drawing as did-not-finish", async () => {
    const clock = new ManualClock();
    const s = script(clock, [{ at: 300, delta: { content: "I cannot draw that, sorry." } }, { at: 400, delta: { finishReason: "stop" } }]);
    const { result, statuses } = await run(clock, s.open);
    expect(result.end).toBe("finished");
    expect(result.status).toBe("dnf");
    expect(result.svg).toBe("");
    expect(statuses).toEqual(["connecting", "thinking", "dnf"]);
  });

  it("stops at once when the match is cancelled", async () => {
    const clock = new ManualClock();
    const controller = new AbortController();
    const s = script(clock, contentSteps(SIMPLE_SVG, 100, 2_000));
    clock.setTimeout(() => controller.abort(), 2_500);
    const { result } = await run(clock, s.open, { signal: controller.signal });
    expect(result.end).toBe("aborted");
    expect(s.abortedAt).toBe(2_500);
  });

  it("batches reasoning text and redacts model names without splitting them", async () => {
    const clock = new ManualClock();
    const words = "We follow the house policy . I am GPT-OSS and Qwen3 is not here . ".repeat(3).split(/(?<= )/);
    const thinking: Step[] = words.map((word, i) => ({ at: 100 + i * 7, delta: { reasoning: word } }));
    const s = script(clock, [...thinking, ...contentSteps(SIMPLE_SVG, 2_000)]);
    const { reasoning, result } = await run(clock, s.open, { redact: blindRedactor() });
    expect(result.status).toBe("done");
    expect(reasoning.length).toBeGreaterThan(1);
    expect(reasoning.length).toBeLessThan(words.length);
    const shown = reasoning.join("");
    expect(shown).not.toMatch(/gpt|qwen|oss/i);
    expect(shown).toContain("???");
    // Nothing else is lost or reordered on the way.
    expect(shown.replace(/\?\?\?/g, "X")).toBe("We follow the house policy . I am X and X is not here . ".repeat(3));
  });

  it("keeps a name whole when it arrives in pieces, however the pieces fall", async () => {
    const names = ["Kimi K3", "GPT-OSS 120B", "DeepSeek V4 Pro", "Qwen 3.8 27B", "glm-5.3-flash", "deepseek-v4.1-flash-1017", "Nemotron 3.5 Super VL", "Moonshot AI"];
    for (const name of names) {
      // One character at a time at token speed, and in two pieces a batch apart, cut at every position.
      const sentence = `Let me plan this drawing carefully. I am ${name}, and I will draw a large sun now.`;
      const runs: Step[][] = [[...sentence].map((char, i) => ({ at: 100 + i * 38, delta: { reasoning: char } }))];
      const from = sentence.indexOf(name);
      for (let cut = from; cut <= from + name.length; cut++) {
        runs.push([
          { at: 100, delta: { reasoning: sentence.slice(0, cut) } },
          { at: 100 + 130, delta: { reasoning: sentence.slice(cut) } },
        ]);
      }
      for (const steps of runs) {
        const clock = new ManualClock();
        const s = script(clock, [...steps, ...contentSteps(SIMPLE_SVG, 6_000)]);
        const { reasoning } = await run(clock, s.open, { redact: blindRedactor() });
        const shown = reasoning.join("");
        expect(shown, `${name}: ${JSON.stringify(reasoning)}`).toBe("Let me plan this drawing carefully. I am ???, and I will draw a large sun now.");
      }
    }
  });

  it("never cuts a batch at the space inside a name, wherever the batch ends", async () => {
    const redact = blindRedactor();
    // What the whole text reads as, redacted in one piece. The ticker shows folded text.
    const whole = (text: string) => text.normalize("NFKC").replace(redact, "???");
    for (const name of ["Qwen 3.8 9B", "GLM 5.3 Flash", "DeepSeek V4 Pro", "Kimi K3", "GPT-OSS 120B", "Nemotron 3 Ultra"]) {
      for (const after of [". Then I draw", ",first the sky", "'s plan is", "\uFF0C\u4E00\u4E2A\u7531"]) {
        // The padding moves the place where a batch ends across the whole name, one character at a time.
        for (let pad = 0; pad < 56; pad += 2) {
          const sentence = `${"so ".repeat(pad)}I am ${name}${after} and then some plain words follow to move the batches along for a while.`;
          const clock = new ManualClock();
          const steps: Step[] = [...sentence].map((char, i) => ({ at: 100 + i * 15, delta: { reasoning: char } }));
          const s = script(clock, [...steps, ...contentSteps(SIMPLE_SVG, 100 + sentence.length * 15 + 2_000)]);
          const { reasoning } = await run(clock, s.open, { redact });
          expect(reasoning.join(""), `${name}${after} pad ${pad}: ${JSON.stringify(reasoning)}`).toBe(whole(sentence));
        }
      }
    }
  });

  it("holds the last word back when the model pauses, so a pause inside a name does not split it", async () => {
    const redact = blindRedactor();
    const cases: Array<[string, string]> = [
      ["I am Deep", "Seek V4 Pro. I will draw a sun."],
      ["I am Kimi", " K3 and I will draw a sun."],
      ["I am gpt-", "oss-120b and I will draw a sun."],
      ["I am DeepSeek V4 Pr", "o and I will draw a sun."],
      ["I am Qwen 3.8 ", "9B and I will draw a sun."],
      ["My name: GLM", "-5.3-Flash, drawing now."],
      ["I come from Moonshot", " AI and I will draw."],
      ["I am Nemotron 3", " Ultra, so I start with the sky."],
    ];
    for (const [first, second] of cases) {
      for (const gap of [450, 700, 1_500, 4_000]) {
        const clock = new ManualClock();
        const s = script(clock, [{ at: 100, delta: { reasoning: first } }, { at: 100 + gap, delta: { reasoning: second } }, ...contentSteps(SIMPLE_SVG, 9_000)]);
        const { reasoning } = await run(clock, s.open, { redact });
        expect(reasoning.join(""), `${first}|${second} after ${gap} ms: ${JSON.stringify(reasoning)}`).toBe(`${first}${second}`.replace(redact, "???"));
        for (const text of reasoning) expect(text, `${first}|${second} after ${gap} ms`).not.toMatch(/deep|seek|kimi|k3|gpt|oss|120|qwen|9b|glm|flash|moonshot|nemotron|ultra|\bpro?\b|v4/i);
      }
    }
  });

  it("redacts a name with a control character inside it", async () => {
    const clock = new ManualClock();
    const s = script(clock, [{ at: 100, delta: { reasoning: "I am Q\u0001wen and K\u200Bimi, drawing now. " } }, ...contentSteps(SIMPLE_SVG, 2_000)]);
    const { reasoning } = await run(clock, s.open, { redact: blindRedactor() });
    expect(reasoning.join("")).toBe("I am ??? and ???, drawing now. ");
  });

  it("stops a stream that floods pieces with no text in them", async () => {
    // A token count on its own, as fast as the socket takes them: nothing the character limit counts.
    const clock = new ManualClock();
    const flood: Step[] = Array.from({ length: DRAW.maxDeltas + 5_000 }, () => ({ at: 200, delta: { tokens: 7 } }));
    const s = script(clock, [{ at: 100, delta: { reasoning: "Thinking. " } }, ...flood], { hang: true });
    const { result } = await run(clock, s.open);
    expect(result.end).toBe("finished");
    expect(s.abortedAt).toBe(200);
  });

  it("sends what it held back once the model goes quiet, and never more than a screen keeps", async () => {
    const clock = new ManualClock();
    const s = script(clock, [{ at: 100, delta: { reasoning: "Thinking about the composition of this drawing" } }, ...contentSteps(SIMPLE_SVG, 5_000)]);
    const events: Array<{ at: number; text: string }> = [];
    const began = clock.now();
    const done = runSide({
      side: "a",
      idPrefix: "t1-a",
      clock,
      open: s.open,
      firstTokenTimeoutMs: 8_000,
      deadline: clock.now() + 45_000,
      onEvent: (event) => {
        if (event.type === "draw.reasoning") events.push({ at: clock.now() - began, text: event.text });
      },
    });
    await clock.advance(2_000);
    // All but the last word is on screen long before the drawing starts at 5 s. The last word could
    // be the first half of a name, so it waits for what comes next.
    expect(events.map((event) => event.text).join("")).toBe("Thinking about the composition of this ");
    expect(events.at(-1)!.at).toBeLessThan(1_500);
    await clock.advance(60_000);
    await done;
    expect(events.map((event) => event.text).join("")).toBe("Thinking about the composition of this drawing");
    expect(events.at(-1)!.at).toBeGreaterThanOrEqual(5_000);

    const flood = new ManualClock();
    const big = script(flood, [{ at: 100, delta: { reasoning: "word ".repeat(200_000) } }, ...contentSteps(SIMPLE_SVG, 1_000)]);
    const { reasoning, result } = await run(flood, big.open);
    expect(Math.max(...reasoning.map((text) => text.length))).toBeLessThanOrEqual(2_000);
    expect(reasoning.join("").length).toBeLessThanOrEqual(DRAW.maxReasoningChars);
    // The stream is cut at its budget: the drawing never arrived.
    expect(result.reasoningChars).toBe(DRAW.maxStreamChars);
    expect(result.end).toBe("finished");
  });

  it("stops a stream that sends more than any drawing needs", async () => {
    const clock = new ManualClock();
    const piece = "<!-- filler -->".repeat(1_000);
    const steps: Step[] = Array.from({ length: 40 }, (_, i) => ({ at: 100 + i * 10, delta: { content: piece } }));
    const s = script(clock, steps);
    const { result } = await run(clock, s.open);
    expect(result.contentChars + result.reasoningChars).toBeLessThanOrEqual(DRAW.maxStreamChars);
    expect(s.abortedAt).not.toBeNull();
    expect(s.abortedAt!).toBeLessThan(1_000);
  });

  it("never shows a token count that goes down before the reveal", async () => {
    // A server with no running count: an estimate from the text, then a lower real total at the end.
    const clock = new ManualClock();
    const steps: Step[] = [...contentSteps(SIMPLE_SVG, 100, 50, null), { at: 600, delta: { tokens: 20, finishReason: "stop" } }];
    const events: number[] = [];
    const speeds: Array<{ tokens: number; tokensPerSec: number }> = [];
    const result = await (async () => {
      const s = script(clock, steps);
      const done = runSide({
        side: "a",
        idPrefix: "t1-a",
        clock,
        open: s.open,
        firstTokenTimeoutMs: 8_000,
        deadline: clock.now() + 45_000,
        onEvent: (event) => {
          if (event.type === "draw.telemetry") {
            events.push(event.tokens);
            speeds.push({ tokens: event.tokens, tokensPerSec: event.tokensPerSec });
          }
        },
      });
      await clock.advance(60_000);
      return done;
    })();
    expect(events.length).toBeGreaterThan(1);
    for (let i = 1; i < events.length; i++) expect(events[i], `event ${i}`).toBeGreaterThanOrEqual(events[i - 1]);
    // The real total is what gets stored and shown at the reveal.
    expect(result.telemetry.tokens).toBe(20);
    expect(Math.max(...events)).toBeGreaterThan(20);
    // The speed sent with the last count is worked out from that count, not from the lower real
    // one: a step down in tokens per second at the end would name the model as surely.
    const last = speeds.at(-1)!;
    expect(last.tokens).toBe(Math.max(...events));
    expect(last.tokensPerSec).toBeCloseTo((last.tokens - 1) / 0.5, 0);
    expect(result.telemetry.tokensPerSec).toBeCloseTo(19 / 0.5, 0);
  });

  it("says drawing at the first visible shape, not while the model writes definitions", async () => {
    const clock = new ManualClock();
    const pieces = [
      '<svg viewBox="0 0 400 400"><defs><linearGradient id="sky"><stop offset="0" stop-color="#9cf"/></linearGradient></defs>',
      '<rect width="400" height="400" fill="url(#sky)"/>',
      "</svg>",
    ];
    const s = script(clock, contentSteps(pieces, 100, 2_000));
    const { events, result } = await run(clock, s.open);
    const drawingAt = events.findIndex((e) => e.type === "draw.status" && e.status === "drawing");
    const firstOp = events.findIndex((e) => e.type === "draw.op");
    expect(firstOp).toBeLessThan(drawingAt);
    expect(result.telemetry.firstStrokeMs).toBe(2_100);
  });

  it("emits ops that rebuild the same drawing as the result", async () => {
    const clock = new ManualClock();
    const s = script(clock, contentSteps(SIMPLE_SVG));
    const { result, ops } = await run(clock, s.open);
    expect(ops).toEqual(result.ops);
  });
});

describe("replay playback", () => {
  it("replays a recorded side with the same drawing and telemetry", async () => {
    const recordClock = new ManualClock();
    const steps: Step[] = [
      { at: 300, delta: { reasoning: "Thinking about the sun. ", tokens: 6 } },
      ...contentSteps(SIMPLE_SVG, 900, 120, 25).map((step) => ({ ...step, delta: { ...step.delta!, tokens: step.delta!.tokens! + 6 } })),
      { at: 1_400, delta: { tokens: 106, finishReason: "stop" } },
    ];
    const live = await run(recordClock, script(recordClock, steps).open);

    const side: ReplaySide = {
      modelId: "gpt-oss-120b",
      endMs: live.result.streamEndMs,
      end: live.result.end,
      finishReason: live.result.finishReason,
      tokens: live.result.telemetry.tokens,
      judge: null,
      deltas: compactDeltas(live.deltas),
    };
    const replayClock = new ManualClock(5_000);
    const replay = await run(replayClock, (signal) => Promise.resolve(replayDeltas(side, replayClock, signal)));

    expect(replay.result.svg.replace(/t1-a/g, "")).toBe(live.result.svg.replace(/t1-a/g, ""));
    expect(replay.result.telemetry).toEqual(live.result.telemetry);
    expect(replay.result.end).toBe(live.result.end);
    expect(replay.statuses).toEqual(live.statuses);
  });

  it("replays the final token count even when it is lower than the live estimate", async () => {
    // A server with no running usage: live shows the estimate from characters, then the real total.
    const recordClock = new ManualClock();
    const steps: Step[] = [...contentSteps(SIMPLE_SVG, 100, 50, null), { at: 300, delta: { tokens: 20, finishReason: "stop" } }];
    const live = await run(recordClock, script(recordClock, steps).open);
    const estimate = Math.round(SIMPLE_SVG.join("").length / 2.4);
    expect(estimate).toBeGreaterThan(20);
    expect(live.result.telemetry.tokens).toBe(20);

    const side: ReplaySide = {
      modelId: "glm-5.3",
      endMs: live.result.streamEndMs,
      end: live.result.end,
      finishReason: live.result.finishReason,
      tokens: live.result.telemetry.tokens,
      judge: null,
      deltas: compactDeltas(live.deltas),
    };
    expect(side.deltas.at(-1)![3]).toBe(estimate);
    const replayClock = new ManualClock();
    const replay = await run(replayClock, (signal) => Promise.resolve(replayDeltas(side, replayClock, signal)));
    expect(replay.result.telemetry).toEqual(live.result.telemetry);
  });

  it("merges pieces that arrive close together", () => {
    const deltas: RecordedDelta[] = [
      { t: 0, kind: "r", text: "a", tokens: 1 },
      { t: 20, kind: "r", text: "b", tokens: 2 },
      { t: 60, kind: "r", text: "c", tokens: 3 },
      { t: 70, kind: "c", text: "<svg", tokens: 4 },
      { t: 90, kind: "c", text: ">", tokens: 5 },
    ];
    expect(compactDeltas(deltas)).toEqual([
      [0, "r", "ab", 2],
      [60, "r", "c", 3],
      [70, "c", "<svg>", 5],
    ]);
  });

  it("plays faster with a speed factor and stops when aborted", async () => {
    const clock = new ManualClock();
    const side: ReplaySide = {
      modelId: "x",
      endMs: 4_000,
      end: "finished",
      finishReason: "stop",
      tokens: 3,
      judge: null,
      deltas: [
        [1_000, "c", "<svg>", 1],
        [2_000, "c", "<rect/>", 2],
        [3_000, "c", "</svg>", 3],
      ],
    };
    const controller = new AbortController();
    const seen: number[] = [];
    const consume = (async () => {
      for await (const delta of replayDeltas(side, clock, controller.signal, 2)) {
        seen.push(clock.now());
        if (delta.content === "<rect/>") controller.abort();
      }
    })();
    await clock.runAll();
    await consume;
    expect(seen.map((t) => t - seen[0])).toEqual([0, 500]);
  });
});
