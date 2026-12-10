import { describe, expect, it } from "vitest";
import { formatCount, formatSeconds } from "@/lib/format";
import { healthPayload } from "@/server/health";
import pkg from "../../package.json";

describe("format", () => {
  it("formats seconds for timers", () => {
    expect(formatSeconds(null)).toBe("--");
    expect(formatSeconds(230)).toBe("0.23s");
    expect(formatSeconds(6420)).toBe("6.42s");
    expect(formatSeconds(12_400)).toBe("12.4s");
    expect(formatSeconds(-5)).toBe("0.00s");
  });

  it("keeps counts to five characters", () => {
    expect(formatCount(161)).toBe("161");
    expect(formatCount(1029)).toBe("1,029");
    expect(formatCount(12_345)).toBe("12.3k");
    expect(formatCount(123_456)).toBe("123k");
    expect(formatCount(Number.NaN)).toBe("--");
    expect(formatCount(99_949)).toBe("99.9k");
    expect(formatCount(99_999)).toBe("100k");
    expect(formatCount(999_999)).toBe("1.00M");
    for (const n of [0, 9, 99, 999, 9999, 10_000, 99_949, 99_950, 99_999, 999_499, 999_500, 999_999, 9_999_999, 99_999_999]) {
      expect(formatCount(n).length).toBeLessThanOrEqual(5);
    }
  });
});

describe("healthPayload", () => {
  it("reports status, name, version, and mode", () => {
    const memory = { rss: 150 * 1024 * 1024, heapUsed: 42.4 * 1024 * 1024 } as NodeJS.MemoryUsage;
    expect(healthPayload({ mode: "replay" }, true, 12.6, memory)).toEqual({
      status: "ok",
      name: "AI Pictionary",
      version: pkg.version,
      mode: "replay",
      phase: null,
      clients: { screens: 0 },
      uptimeSec: 13,
      memory: { rssMb: 150, heapMb: 42 },
    });
    expect(healthPayload({ mode: "live", phase: "vote", clients: { screens: 2 } }, true, 1)).toMatchObject({
      mode: "live",
      phase: "vote",
      clients: { screens: 2 },
    });
  });

  it("tells only the operator how full and how loaded the server is", () => {
    const anyone = healthPayload({ mode: "live", phase: "vote", clients: { screens: 37 } }, false);
    expect(anyone).toEqual({ status: "ok", name: "AI Pictionary", version: pkg.version, mode: "live" });
  });
});
