/**
 * npm run smoke:live
 *
 * One real match from the command line, pass or fail. Checks that:
 * - the endpoint lists every model id in config/models.ts,
 * - two random drawing models (or --models) both finish a drawing inside the draw cap,
 * - the judge guesses both drawings and the embedding scorer scores both guesses,
 * - the match turns into a valid replay file.
 *
 *   npm run smoke:live
 *   npm run smoke:live -- --models glm-5.3-flash,gpt-oss-120b --prompt "A fox wearing headphones"
 *
 * Exits 0 on pass, 1 on fail, 2 when there is no API key.
 */

import { parseArgs } from "node:util";
import { ARENA_TIMINGS } from "@config/arena";
import { AKAMAI_MODELS, drawModels, getModel, type AkamaiModel } from "@config/models";
import { PROMPT_CARDS } from "@config/prompts";
import { listModelIds } from "@/server/inference/client";
import { NO_GUESS } from "@/server/inference/judge";
import { runLiveMatch, toReplayFile } from "@/server/inference/match";
import { parseReplay } from "@/server/replay/format";
import type { ArenaEvent, Side } from "@/shared/protocol";
import { requireLiveClient, seconds } from "./lib/cli";

const { values } = parseArgs({ options: { models: { type: "string" }, prompt: { type: "string" } } });

function pickModels(): [AkamaiModel, AkamaiModel] {
  if (values.models) {
    const ids = values.models.split(",").map((id) => id.trim());
    const models = ids.map((id) => getModel(id));
    if (models.length !== 2 || models.some((m) => !m?.capabilities.includes("draw")) || ids[0] === ids[1]) {
      console.error("--models needs two different drawing model ids from config/models.ts.");
      process.exit(2);
    }
    return [models[0]!, models[1]!];
  }
  const pool = [...drawModels()];
  const a = pool.splice(Math.floor(Math.random() * pool.length), 1)[0];
  const b = pool[Math.floor(Math.random() * pool.length)];
  return [a, b];
}

async function main(): Promise<void> {
  const { client, judgeModelId } = requireLiveClient("smoke:live");
  const failures: string[] = [];

  const listed = await listModelIds(client, AbortSignal.timeout(15_000));
  const missing = AKAMAI_MODELS.filter((m) => !listed.includes(m.id)).map((m) => m.id);
  console.log(`GET /models: ${listed.length} models.${missing.length ? ` Missing from the endpoint: ${missing.join(", ")}` : " Every catalog id is there."}`);
  if (missing.length) failures.push(`catalog ids missing from the endpoint: ${missing.join(", ")}`);

  const [a, b] = pickModels();
  const prompt = values.prompt ?? PROMPT_CARDS[Math.floor(Math.random() * PROMPT_CARDS.length)].text;
  console.log(`Match: "${prompt}"\n  A: ${a.id}\n  B: ${b.id}\n`);

  const started = Date.now();
  const at = () => seconds(Date.now() - started).padStart(6);
  const onEvent = (event: ArenaEvent) => {
    if (event.type === "draw.status") console.log(`${at()}  ${event.side.toUpperCase()} ${event.status}`);
    if (event.type === "judge.result") {
      console.log(`${at()}  ${event.side.toUpperCase()} judge: "${event.guess}" ${event.match ? "MATCH" : "MISS"} ${Math.round(event.similarity * 100)}%`);
    }
  };
  const result = await runLiveMatch({ client, matchId: "smoke", prompt, promptKind: "custom", models: { a, b }, judgeModelId, onEvent });

  console.log("");
  for (const side of ["a", "b"] as Side[]) {
    const s = result.sides[side];
    const r = s.drawn.result;
    const t = r.telemetry;
    console.log(
      `${side.toUpperCase()} ${s.model.id}: ${r.status} (${r.end}), TTFT ${seconds(t.ttftMs)}, first stroke ${seconds(t.firstStrokeMs)}, ` +
        `total ${seconds(t.elapsedMs)}, ${t.tokens} tokens, ${t.tokensPerSec} tok/s, ${r.stats.shapes} shapes`,
    );
    if (r.status !== "done") failures.push(`${side.toUpperCase()} ${s.model.id} did not finish a drawing (${r.end}${r.error ? `: ${r.error}` : ""})`);
    else if (!["complete", "finished"].includes(r.end)) failures.push(`${side.toUpperCase()} ${s.model.id} was cut off (${r.end})`);
    if (t.elapsedMs >= ARENA_TIMINGS.drawCapMs) failures.push(`${side.toUpperCase()} ${s.model.id} hit the ${ARENA_TIMINGS.drawCapMs / 1000}s draw cap`);
    if (r.status === "done") {
      if (!s.judge || s.judge.error || s.judge.guess === NO_GUESS) failures.push(`${side.toUpperCase()} judge failed${s.judge?.error ? `: ${s.judge.error}` : ""}`);
      else if (s.judge.score?.scorer !== "embedding") failures.push(`${side.toUpperCase()} scored by word overlap: the embedding call failed`);
    }
  }
  try {
    parseReplay(JSON.parse(JSON.stringify(toReplayFile(result, "smoke"))));
  } catch (error) {
    failures.push(`replay file invalid: ${error instanceof Error ? error.message.slice(0, 200) : error}`);
  }
  console.log(`Judge winner: ${result.judgeWinner.toUpperCase()}. Draw ${seconds(result.drawMs)}, judge and score ${seconds(result.judgeMs)}.`);

  if (failures.length) {
    console.log(`\nFAIL\n- ${failures.join("\n- ")}`);
    process.exit(1);
  }
  console.log("\nPASS");
}

main().catch((error: unknown) => {
  console.error(`FAIL: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
});
