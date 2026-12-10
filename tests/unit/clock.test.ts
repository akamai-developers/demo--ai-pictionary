import { describe, expect, it } from "vitest";
import { ManualClock, sleep, systemClock } from "@/server/clock";

describe("ManualClock", () => {
  it("fires timers in time order, then in the order they were set", async () => {
    const clock = new ManualClock(0);
    const fired: string[] = [];
    clock.setTimeout(() => fired.push("b"), 200);
    clock.setTimeout(() => fired.push("a"), 100);
    clock.setTimeout(() => fired.push("c"), 200);
    await clock.advance(150);
    expect(fired).toEqual(["a"]);
    expect(clock.now()).toBe(150);
    await clock.advance(100);
    expect(fired).toEqual(["a", "b", "c"]);
    expect(clock.now()).toBe(250);
  });

  it("does not fire a cleared timer", async () => {
    const clock = new ManualClock(0);
    let fired = false;
    const handle = clock.setTimeout(() => (fired = true), 10);
    clock.clearTimeout(handle);
    expect(await clock.runAll()).toBe(0);
    expect(fired).toBe(false);
  });

  it("lets promise chains settle between timers", async () => {
    const clock = new ManualClock(0);
    const seen: number[] = [];
    const run = async () => {
      for (let i = 0; i < 3; i++) {
        await sleep(clock, 1_000);
        seen.push(clock.now());
      }
    };
    const done = run();
    await clock.runAll();
    await done;
    expect(seen).toEqual([1_000, 2_000, 3_000]);
  });
});

describe("sleep", () => {
  it("resolves at once when the signal aborts", async () => {
    const clock = new ManualClock(0);
    const controller = new AbortController();
    const waiting = sleep(clock, 60_000, controller.signal);
    controller.abort();
    await waiting;
    expect(clock.pending).toBe(0);
  });

  it("resolves at once for an aborted signal and works on the system clock", async () => {
    const controller = new AbortController();
    controller.abort();
    await sleep(systemClock, 60_000, controller.signal);
    const started = Date.now();
    await sleep(systemClock, 5);
    expect(Date.now() - started).toBeGreaterThanOrEqual(4);
  });
});
