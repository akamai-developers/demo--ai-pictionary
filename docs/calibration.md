# Calibration

The settings that keep each model drawing inside the time budget, and the
judge's MATCH threshold. All numbers come from the live endpoint
(`https://api.akamai-inference.com/v1`, vLLM) on 2026-11-24 and 2026-11-25.
The catalog changed on 2026-12-11: the tables below still show the three
models the endpoint has since removed, and the two added that day have their
own table under Final settings.
Re-run the scripts when the endpoint, the models, or the draw prompt change:

```bash
npm run calibrate                 # every drawing model, 3 prompts
npm run calibrate:judge           # the MATCH threshold
npm run smoke:live                # one real match, pass or fail
```

All three need `AKAMAI_API_KEY` in `.env`.

## The models

`config/models.ts` is the only file that holds model IDs. It lists 11
models: 10 draw, `gemma-4-26b-a4b-it` also judges, and `qwen3-embedding-8b`
scores the judge's guess against the prompt.

To add a model, add an entry with its exact ID from `GET /models` on the
endpoint:

```ts
{ id: "my-model-id", name: "My Model", provider: "Lab", tier: "balanced",
  capabilities: ["draw"], accentColor: "#22C55E", enabled: true },
```

To take a model out of matches, set `enabled: false`. Set `parameterSize`
only when the model name states it.

The `request` field holds per-model request settings: `maxTokens`,
`firstTokenTimeoutMs`, and `extraBody`, which is merged into the request.
Seven of the models reason before they draw, and with default settings four
of them spent the whole token budget on it. The catalog turns reasoning off
for six of them and sets `gpt-oss-120b` to low effort:

```ts
request: { maxTokens: 3000, extraBody: { chat_template_kwargs: { thinking: false } } },
```

The sections below have the measurements behind every setting. After you
add or change a model:

- `npm run smoke:live` checks that the endpoint lists every catalog ID.
- `npm run calibrate -- --models my-model-id` times it on three prompts.
  Look at `data/calibration/<time>/contact.png`.
- `npm test` fails until a file in `replays/` uses the new model. Record one
  with `npm run record` (see [how-it-works.md](how-it-works.md#recorded-matches)).

## The problem

A match gives each model 45 seconds. Seven of the eleven drawing models
reason before they answer. With default settings, a 4,000-token budget, and
"A pelican riding a bicycle", four of them used the whole budget and two of
those drew nothing:

| Model | First token | First drawing text | Total | Tokens | Result |
| --- | --- | --- | --- | --- | --- |
| deepseek-v4-flash-0731 | 1.2s | 14.4s | 18.8s | 4,000 | cut off at the token limit |
| deepseek-v4.1-flash | 0.5s | 12.9s | 16.7s | 4,000 | cut off at the token limit |
| deepseek-v4-pro-0813 | 1.6s | none | 32.7s | 4,000 | no drawing |
| kimi-k3 | 0.9s | none | 53.9s | 4,000 | no drawing |
| glm-5.3 | 1.3s | 18.0s | 28.8s | 3,077 | drew after 4,391 characters of reasoning |
| glm-5.3-flash | 0.5s | 1.0s | 15.8s | 1,995 | drew (it failed with 1,500 tokens in an earlier probe) |
| gpt-oss-120b | 0.7s | 3.5s | 6.3s | 1,134 | drew after a short reasoning pass |
| gemma-4-26b-a4b-it | 0.7s | 0.7s | 9.0s | 1,086 | drew, no reasoning |
| qwen3-5-9b | 0.4s | 0.4s | 13.5s | 1,077 | drew, no reasoning |
| nvidia-nemotron-3-ultra | 0.9s | 0.9s | 13.0s | 3,818 | drew, no reasoning |
| qwen3-8-27b | 0.7s | 0.7s | 50.8s | 1,322 | drew, but at 26 tokens per second it ran past the cap |

## Turning thinking off

vLLM passes `chat_template_kwargs` to each model's chat template. Both common
switches were tried on every thinking model, 4,000-token budget:

| Model | `{"thinking": false}` | `{"enable_thinking": false}` |
| --- | --- | --- |
| deepseek-v4-flash-0731 | 6.3s, 1,504 tokens, no reasoning | 5.8s, 1,403 tokens, no reasoning |
| deepseek-v4.1-flash | 6.4s, 1,609 tokens, no reasoning | 7.1s, 1,772 tokens, no reasoning |
| deepseek-v4-pro-0813 | 10.5s, 1,219 tokens, no reasoning | 12.0s, 1,433 tokens, no reasoning |
| kimi-k3 | 12.8s, 1,185 tokens, no reasoning | 14.3s, 1,401 tokens, no reasoning |
| glm-5.3 | 13.0s, 43 characters of reasoning | 11.1s, no reasoning |
| glm-5.3-flash | 32.4s, no reasoning (slow run) | 17.0s, no reasoning |

Both switches work on this deployment. The catalog uses each family's own
switch: `thinking` for DeepSeek and Kimi, `enable_thinking` for GLM and Qwen.
The Qwen models did not reason by default, and the switch is set anyway so a
change in the server's default cannot slow them down. `gpt-oss-120b` takes
`reasoning_effort` instead. At `low` it finished in 3.4s with 753 tokens,
against 6.3s at the default, and the drawings looked the same. It still
reasons for 100 to 350 characters, and the two GLM models write a 40 to 70
character plan first. That is all the reasoning text the booth's "thinking"
ticker gets with these settings.

The drawings were no worse without thinking. Rendered side by side, the
non-thinking DeepSeek and Kimi pelicans matched or beat the thinking ones,
which ran out of tokens halfway through the bicycle.

## Token budgets

With thinking off, the remaining limit is speed. Measured decode speeds:

| Model | Tokens per second |
| --- | --- |
| nvidia-nemotron-3-ultra | 300 to 480 (several tokens per chunk) |
| glm-5.3-flash | 250 to 360 |
| deepseek-v4.1-flash | 260 to 310 |
| gpt-oss-120b | 215 to 270 |
| deepseek-v4-flash-0731 | 140 to 200 |
| deepseek-v4-pro-0813 | 130 to 140 |
| glm-5.3 | about 125 |
| gemma-4-26b-a4b-it | 62 to 130 |
| kimi-k3 | 74 to 84 |
| qwen3-5-9b | 82 |
| qwen3-8-27b | 26 |

Each model's `maxTokens` is set so a drawing at that speed ends well inside
the cap. A drawing cut off by the budget is still closed and shown: the
engine closes every open element, and the prompt asks for background first
and details last, so a cut drawing loses details, not its subject.

`qwen3-8-27b` is the slow one. At 26 tokens per second it needs about 45
seconds for a full drawing, so its budget is 900 tokens and it finishes in
about 34 seconds with the main shapes drawn. It also sometimes sent nothing
for over a minute in early probes, which the 8-second first-token timeout
handles. It stays enabled: it never failed to produce a drawing in
calibration. If its matches feel too long at the booth, lower its budget or
set `enabled: false`.

`glm-5.3` sends its token count only at the end of a stream and packs several
tokens into each chunk, so counting chunks undercounts by about 3.5x. The side
runner estimates tokens from characters (2.4 characters per token, the median
across the catalog's tokenizers for SVG) until the real count arrives, and
waits up to 400 ms after `</svg>` for it.

## Final settings

`npm run calibrate` with the settings in `config/models.ts`, on
2026-11-25: 11 models, 3 prompts each ("A T-Rex eating ramen", "An octopus
playing the drums", "A lighthouse in a thunderstorm"), run through the same
side runner as a match (45 s cap, 8 s first-token timeout, stop at `</svg>`).
Every model drew all three. "Finished" means the drawing reached the token
budget and the engine closed it.

| Model | Request settings | Drawn | Median total | Max total | Median TTFT | Median first stroke | Median tokens | Median tok/s | How it ended |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| gpt-oss-120b | `reasoning_effort: "low"`, 4096 | 3/3 | 3.4s | 3.5s | 0.2s | 0.6s | 782 | 243 | complete 3 |
| glm-5.3-flash | `enable_thinking: false`, 4096 | 3/3 | 4.4s | 5.3s | 0.2s | 0.5s | 1,207 | 315 | complete 3 |
| deepseek-v4.1-flash | `thinking: false`, 4096 | 3/3 | 5.8s | 8.4s | 0.2s | 1.0s | 1,622 | 313 | complete 3 |
| nvidia-nemotron-3-ultra | default, 5000 | 3/3 | 8.0s | 9.8s | 0.6s | 1.2s | 3,658 | 526 | complete 2, finished 1 |
| gemma-4-26b-a4b-it | default, 1600 | 3/3 | 9.9s | 9.9s | 0.1s | 0.6s | 1,276 | 130 | complete 3 |
| glm-5.3 | `enable_thinking: false`, 3000 | 3/3 | 12.8s | 18.1s | 1.5s | 2.0s | 1,365 | 113 | complete 3 |
| deepseek-v4-flash-0731 | `thinking: false`, 3000 | 3/3 | 13.1s | 14.5s | 0.4s | 0.9s | 2,060 | 145 | complete 3 |
| deepseek-v4-pro-0813 | `thinking: false`, 2600 | 3/3 | 14.1s | 14.6s | 1.3s | 2.0s | 1,716 | 131 | complete 3 |
| kimi-k3 | `thinking: false`, 2000 | 3/3 | 15.5s | 16.7s | 0.4s | 0.9s | 1,490 | 99 | complete 3 |
| qwen3-5-9b | `enable_thinking: false`, 1550 | 3/3 | 19.1s | 19.4s | 0.3s | 3.5s | 1,550 | 83 | finished 3 |
| qwen3-8-27b | `enable_thinking: false`, 900 | 3/3 | 34.3s | 34.6s | 0.2s | 8.7s | 900 | 26 | finished 3 |

The `thinking` and `enable_thinking` settings go in `chat_template_kwargs`.
Ten of eleven models have a median under 20 seconds. All eleven are always
under the 45-second cap. `qwen3-5-9b` was first measured at a 1,800-token
budget (median 22.1s) and lowered to 1,550 to get under 20 seconds; its
drawings were the weakest in the catalog at either budget.

`npm run smoke:live` passed after these settings: `qwen3-5-9b` against
`glm-5.3` on "A bear fishing from a canoe", both drawings done, both judged,
draw phase 18.8 s, judge and score 1.0 s.

### Models added on 2026-12-11

The endpoint's model list gained two models and no longer has
`deepseek-v4-flash-0731`, `deepseek-v4-pro-0813` or
`nvidia-nemotron-3-ultra`. The two new ones, same three prompts, draw
prompt version 2:

| Model | Request settings | Drawn | Median total | Max total | Median TTFT | Median first stroke | Median tokens | Median tok/s | How it ended |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| nvidia-nemotron-3.5-super-vl | default, 4096 | 3/3 | 6.4s | 6.7s | 0.4s | 0.9s | 3,834 | 677 | complete 2, finished 1 |
| deepseek-v4.1-flash-1017 | `thinking: false`, 4096 | 3/3 | 15.2s | 16.2s | 3.5s | 5.0s | 2,157 | 183 | complete 3 |

The seven recordings in `replays/` that showed a removed model were
recorded again the same day with `npm run record`, and the pelican match
once more for a better pair of drawings.

## The draw prompt

One system prompt for every model (`src/server/inference/prompt.ts`). It asks
for one SVG with `viewBox="0 0 400 400"`, light paper, the subject big and
centered, bold outlines, 15 to 50 shapes, background first and details last,
presentation attributes only, and no text. It was checked by rendering
drawings from all 11 models and looking at them.

That is version 1, the prompt these measurements used. Version 2
(`DRAW_PROMPT_VERSION` in the same file) swaps the lines about size,
outlines, and shape count for directions on viewpoint, paintings, and real
places. The tables above are from version 1.

The lines that changed the drawings:

- "Draw a simple background that sets the scene first" made almost every
  model fill the canvas with a sky, a room, or a stage. The drawings read
  from across a room, and the live drawing starts with a big color change.
- "No text" stops the judge from reading the answer. One model still wrote a
  word on a drum once. The engine replaces model and maker names in text with
  `???`, and other words are allowed through.
- Comments are about 7% of the output. Asking for none would save time, but
  models use them to plan, so they stay.

## The judge

`gemma-4-26b-a4b-it` gets a 512 px PNG of the drawing on the paper color and
the fixed prompt from the build plan. It never sees the target prompt. The
image costs about 260 prompt tokens at any size, so 512 px is enough.

- Without structured output, the judge wraps its JSON in a markdown fence.
  With `response_format: json_schema` it returns bare JSON and is a little
  faster (0.2s to 0.4s against 0.3s to 0.7s). The parser accepts both, and
  the call falls back to plain output on HTTP 400.
- `temperature: 0`, so the same drawing gets the same guess.

## The MATCH threshold

The judge guesses in five words. The scorer decides whether the guess
matches the prompt. A guess is a MATCH when it names the prompt's main
subject or a fair stand-in for it (dinosaur for T-Rex, bird for pelican), and
names no other main subject. "Red octopus" for "An octopus playing the drums"
is a MATCH. "Spider playing drums" is not.

`tests/fixtures/judge-pairs.json` holds the labeled pairs: 124 pairs, 60
MATCH and 64 MISS. 76 of them are real guesses, from the judge looking at
real drawings during calibration and recording. The rest are hand-written to
cover the other prompt cards and failure types.

Plain cosine between the guess and the prompt gets the hard cases backwards.
It rewards the action more than the subject: "dog with headphones" scored
0.809 against "A fox wearing headphones", and "orange fox" scored 0.658.
Comparing the guess to the subject alone ("a fox") helped, and mixing both
did best:

| Scorer | Best threshold | Agrees with labels | Real judge guesses | Hand-written |
| --- | --- | --- | --- | --- |
| cos(guess, prompt) only | 0.737 | 99/124 (79.8%) | 59/76 | 40/48 |
| cos(guess, subject) only | 0.715 | 107/124 (86.3%) | 62/76 | 45/48 |
| mix, prompt weight 0.6 | 0.692 | 113/124 (91.1%) | 68/76 | 45/48 |
| mix, prompt weight 0.5 | 0.700 | 115/124 (92.7%) | 69/76 | 46/48 |
| **mix, prompt weight 0.4** | **0.690** | **116/124 (93.5%)** | **70/76** | **46/48** |
| mix, prompt weight 0.3 | 0.695 | 116/124 (93.5%) | 69/76 | 47/48 |

Two other ideas lost. Qwen3-Embedding's instruction format with a
subject-focused task scored 79.7% on the first 74 pairs. Stripping articles
("a fox wearing headphones" to "fox wearing headphones") seemed promising,
because the judge drops articles and the prompts keep them, and one guess
scored only 0.84 against its own prompt. It dropped agreement to 105/124.

The scorer uses `0.4 x cos(guess, prompt) + 0.6 x cos(guess, "a " + subject)`.
The subject is the prompt's first noun phrase: the words after the article, up
to the first preposition or -ing verb. That rule finds the subject of every
card and every remix, and a unit test checks all of them. The scorer lowercases text
before embedding: it scored a little better than the raw text.

`JUDGE.matchThreshold` is 0.69, the best fit. The 8 pairs it gets wrong:

| Score | Label | Prompt | Guess |
| --- | --- | --- | --- |
| 0.737 | MISS | A lighthouse in a thunderstorm | lightning striking the ocean |
| 0.732 | MISS | A lighthouse in a thunderstorm | lightning bolt in storm |
| 0.717 | MISS | An octopus playing the drums | orange monster playing drums |
| 0.715 | MISS | A dragon roasting marshmallows | green creature |
| 0.701 | MISS | An octopus playing the drums | purple jellyfish |
| 0.695 | MISS | A llama typing on a laptop | sheep at a computer |
| 0.648 | MATCH | A pelican riding a bicycle | bird eating bread |
| 0.629 | MATCH | A cloud architect juggling planets | person juggling planets |

Most are close calls a person could argue either way. The margins are thin
(the nearest pair is 0.001 from the threshold), and repeat runs of the same
embedding call differ by about 0.001. `tests/unit/score.test.ts` checks the
stored scores against the configured threshold and fails below 90%
agreement. To improve the threshold, add real judge guesses to the fixture,
label them by the rule above, and run `npm run calibrate:judge -- --write`.

The display score maps the raw score so the threshold shows as 50%, the 10th
percentile of misses as 0%, and a little above the 90th percentile of matches
as 100%. A MATCH stamp never shows under 50%.

If the embedding call fails, a word-overlap score takes over: 0.6 for the
share of the subject's words found in the guess plus 0.4 for the share of all
the prompt's words, with a threshold of 0.5. A guess that names the subject
passes; one that only names the rest of the scene does not.

## Rate limit

The key is rate-limited per minute. About 100 requests in a minute or two
returned HTTP 429 "Rate limit reached for requests", with no rate-limit
headers on any response. The limit reset within a few minutes. A booth match
makes five requests (two draws, two judge calls, one embedding call), so the
booth stays far below it. The scripts run with low concurrency and pause
between matches. A 429 on a draw request ends that side as `no-response`,
the same as any request that fails before its first token.
