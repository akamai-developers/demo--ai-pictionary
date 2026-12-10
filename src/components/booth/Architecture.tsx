import { ArrowLeftRight, ChevronDown, Cpu, Database, Eye, Fingerprint, GitFork, Monitor, ScanLine, Server, Vote } from "lucide-react";
import { Fragment } from "react";
import { JUDGE } from "@config/arena";
import { EMBEDDING_SCORER_MODEL_ID, drawModels, getModel } from "@config/models";
import { DrawingTree } from "@/client/drawing-tree";
import { percent } from "@/lib/payoff";
import { getEnv } from "@/server/env";
import { scoreFromRaw } from "@/server/inference/score";
import { parseReplay } from "@/server/replay/format";
import { sanitizeSvg } from "@/server/svg/engine";
import { SIDES } from "@/shared/protocol";
import recording from "../../../replays/taj-mahal.json";
import { Drawing } from "./Drawing";
import "./Architecture.css";

// A completed recording makes this diagram usable offline, even before an event has a database.
const example = parseReplay(recording);
const lanes = SIDES.map((side) => {
  const take = example.sides[side];
  const raw = take.deltas.filter((delta) => delta[1] === "c").map((delta) => delta[2]).join("");
  const { ops, stats } = sanitizeSvg(raw, { idPrefix: `architecture-${side}` });
  const root = new DrawingTree().update(side, ops, ops.length);
  const score = take.judge && scoreFromRaw(take.judge.raw, take.judge.scorer);
  return { side, root, shapes: stats.shapes, model: getModel(take.modelId)!.name, time: (take.endMs / 1000).toFixed(1), guess: take.judge?.guess, score };
});

export function Architecture() {
  const artists = drawModels();
  const judge = getModel(getEnv().visionModelId)!;
  const scorer = getModel(EMBEDDING_SCORER_MODEL_ID)!;
  return (
    <article className="arch" aria-labelledby="architecture-heading">
      <header className="arch-head">
        <h1 id="architecture-heading" className="display-condensed">How a match works</h1>
        <details className="arch-roster">
          <summary>Drawing models ({artists.length}) <ChevronDown aria-hidden /></summary>
          <div><h2>Live rotation</h2><p>Each enabled model gets a turn before the roster reshuffles. Names appear after voting.</p>
            <ul>{artists.map((m) => <li key={m.id}><i style={{ backgroundColor: m.accentColor }} />{m.name}</li>)}</ul>
          </div>
        </details>
      </header>

      <figure className="arch-trace" aria-label="Recorded match flow from a prompt to two scored drawings">
        <div className="arch-column arch-col-prompt"><GitFork aria-hidden /> Prompt</div>
        <div className="arch-column arch-col-draw"><Cpu aria-hidden /> Draw in parallel</div>
        <div className="arch-column arch-col-judge"><Eye aria-hidden /> Guess the picture</div>
        <div className="arch-column arch-col-score"><ScanLine aria-hidden /> Score the guess</div>

        <div className="arch-input">
          <small>Recorded match</small>
          <h2>“{example.prompt}”</h2>
          <p>Same prompt to A and B</p>
        </div>
        <div className="arch-fork" aria-hidden><i /><i /></div>

        {lanes.map(({ side, root, shapes, model, time, guess, score }) => (
          <Fragment key={side}>
            <div className={`arch-artist arch-lane-${side}`}>
              <div className="arch-paper"><Drawing root={root} label={`Recorded drawing by ${model}`} /></div>
              <div><small>Model {side.toUpperCase()}</small><h3>{model}</h3><p>{shapes} SVG shapes<br />{time} seconds</p></div>
            </div>
            <div className={`arch-guess arch-lane-${side}`}><small>Image only</small><blockquote>“{guess}”</blockquote></div>
            <div className={`arch-score arch-lane-${side}`}>
              {score && <><strong>{percent(score.similarity)}</strong><span className={score.match ? "text-match" : "text-miss"}>{score.match ? "Match" : "Miss"}</span></>}
            </div>
          </Fragment>
        ))}

        <div className="arch-note arch-col-draw">htmlparser2 checks streamed SVG. React paints each shape.</div>
        <div className="arch-note arch-col-judge"><b>{judge.name}</b><br />resvg supplies a {JUDGE.imageSize} px PNG.</div>
        <div className="arch-note arch-col-score"><b>{scorer.name}</b><br />Cosine similarity to the prompt and subject.</div>
      </figure>

      <section className="arch-runtime" aria-labelledby="runtime-heading">
        <h2 id="runtime-heading">System map</h2>
        <div className="arch-network">
          <div className="arch-node"><Monitor /><div><strong>Booth screen</strong><span>Pick, watch and vote</span></div></div>
          <div className="arch-link"><span>JSON commands</span><ArrowLeftRight /><span>SSE updates</span></div>
          <div className="arch-node arch-host"><Server /><div><strong>Next.js on Node.js</strong><span>TypeScript match controller</span></div></div>
          <div className="arch-link"><span>OpenAI SDK</span><ArrowLeftRight /><span>HTTPS</span></div>
          <div className="arch-node"><Cpu /><div><strong>Akamai Inference</strong><span>Drawing, vision and embeddings</span></div></div>
        </div>
        <div className="arch-foot">
          <p><Vote /> <span><b>Your vote</b> The drawing you tap wins. With no tap, the judge decides.</span></p>
          <p><Database /> <span><b>SQLite</b> Matches, ratings and artwork</span></p>
          <details><summary><Fingerprint /> Tools &amp; test harness <ChevronDown /></summary><div>
            <p>The controller calls the models directly. No external agent framework or model tool calls.</p>
            <p>Vitest checks the game rules. Playwright drives a browser against a local inference test server.</p>
          </div></details>
        </div>
      </section>
    </article>
  );
}
