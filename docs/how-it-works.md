# How AI Pictionary works

The long version of the README's "Architecture": one match from tap to
gallery, the arena that runs it, what the screen shows, how model output is
made safe, what happens when something fails, and what is stored.

- [A match, step by step](#a-match-step-by-step)
- [The arena](#the-arena)
- [The booth screen](#the-booth-screen)
- [Recorded matches](#recorded-matches)
- [Drawings: the SVG engine](#drawings-the-svg-engine)
- [When something fails](#when-something-fails)
- [Storage](#storage)
- [Security](#security)

The routes are the files under `src/app/api/`. The events and commands are
in `src/shared/protocol.ts`.
Per-model settings and the judge threshold are in
[calibration.md](calibration.md).

## A match, step by step

1. **Draw.** Two different models, dealt from a shuffled roster of 10,
   get the same system prompt and the player's prompt as two streaming
   requests at once. Reasoning text streams in `delta.reasoning` and the
   drawing in `delta.content`. The side runner in
   `src/server/inference/side.ts` feeds the drawing text to the SVG engine,
   sends telemetry four times a second, and stops the request as soon as
   `</svg>` arrives. A side that sends nothing for 8 seconds, or answers
   with nothing at all, counts as no answer. A side that stalls for 12
   seconds, loses its connection, or reaches the 45-second cap ends there,
   and whatever it drew is used.
2. **Judge.** Each finished drawing is rendered to a 512 px PNG and sent to
   the vision model with one question: what does this show, in 5 words or
   fewer? The judge never sees the prompt.
3. **Score.** One embedding call compares each guess with the prompt and
   with the prompt's subject ("a pelican"). The guess has to name what the
   drawing is of: "bird on a bike" is a MATCH for "A pelican riding a
   bicycle", "a red bicycle" is not. The threshold was calibrated on 124
   labeled guesses.
4. **Winner.** The judge's pick is the higher score, then the higher
   confidence, then the faster drawing. A vote overrides it: at a booth
   that is one tap on a drawing. A model that did not finish a drawing
   loses.

`npm run smoke:live` runs these steps once against the live API and prints
what happened.

## The arena

One arena on the server (`src/server/arena/arena.ts`) runs one match at a
time and owns every timer. The booth screen and `npm run watch:arena` are
views of it. Each one opens the same event stream and sends commands.

| Phase | Ends when |
| --- | --- |
| pick | Someone selects a prompt and presses Play. Automatic idle matches require `BOOTH_AUTOPLAY=1`. |
| countdown | Three seconds pass on the server clock. |
| draw | Both drawings are done, or 45 seconds pass. |
| judge | Both guesses are in and at least 3 seconds have passed. |
| vote | The booth taps a drawing, or 10 seconds pass. Skipped when a model did not finish. |
| reveal | 6 seconds. The names flip. A live match is saved and the leaderboard updates. |
| gallery | 4 seconds. Then the next prompt in line, or pick. |

Rules:

- Nothing names a model before the reveal: not the events, not the text in
  a drawing, not the judge's guess. A test plays whole matches, live and
  replay, and checks every event.
- A prompt picked during a match waits in line. The line holds 6 prompts,
  one per device, and 5 from one network address. A pick during an attract match replaces it at once.
- A touch on the booth screen (a `wake` command) stops an attract match and
  opens the picker.
- Attract matches loop with a 5 second rest while nobody plays. They run
  only while a booth screen or `watch:arena` is connected, so an idle
  server makes no API calls.
- A model that sends nothing for 8 seconds, or an empty answer, is
  replaced once by another model. If a second side fails, or the API
  answers 429 or cannot be reached, the match plays from a recording of the
  same prompt and the arena switches to replay mode. It asks `GET /models`
  every minute and goes live again when the API answers.
- Starting live, the arena asks `GET /models` once. If that fails, the
  first match is already a recording.
- When a stream dies halfway on a network error, or a judge call hits a
  rate limit, a bad key, a lost connection, or its 12-second limit, the
  match on screen finishes with what it has and the next one plays from a
  recording.
- The vote picks the winner. The booth's own tap ends the vote, so it is
  usually the only one. In Docker, a browser with no token saved cannot
  prove it is the booth: its vote counts, the vote runs its 10 seconds, and
  the majority wins. A tie or no votes goes to the judge. A model that did
  not finish never wins.

## The booth screen

![The booth screen at the reveal: both names flipped, your pick crowned, and the leaderboard moved](media/hero.jpg)

The booth screen at `/` is a live view of the arena. The server renders the
arena's current state into the page, so the first paint is already right.
Then the page follows the event stream (`src/client/arena-client.ts`). It
applies events once per animation frame, reconnects on its own, and gets a
full snapshot on every reconnect.

- **Pick.** Choose a card, pick a study in Art & landmarks, or combine a subject
  and twist in Mix your own. Press Play to start the countdown. The selected card's
  text lifts off and grows into the headline as the bays slide in. In
  replay mode the picker deals only cards that have a recording and hides
  Mix your own, so a pick always plays what was picked.
- **Draw.** Each drawing renders from the engine's ops as React elements.
  An outline draws itself on as it arrives, its fill fades in behind it,
  and a pen tip follows the newest stroke. Before the first shape, a bay
  shows a pulsing pen tip, or the model's reasoning as a dim ticker. Under
  each bay, the time, token count, and tokens per second run live.
- **Did not finish.** A side with no drawing gets a card that says so. It
  is a race result, not an error.
- **Judge.** A scan band sweeps each drawing and the VS seam turns into an
  eye. Then a speech bubble pops over each drawing and the judge's guess
  types out, and a MATCH or MISS stamp lands with the similarity percent.
- **Vote.** The seam becomes a countdown ring. Each drawing is a button
  with a Vote pill, and a tug-of-war bar takes the place of the telemetry
  strips: A's color pulls from the left, B's from the right. The guess
  bubbles shrink to the top corner so the drawings show. The first tap
  ends the vote. The vote is skipped when a side did not finish.
- **Reveal.** Both badges flip in 3D to the model's real name, maker, and
  size, in the model's own color. The winner gets a plate with its name in
  large type and what decided it ("Your pick" or "Judge's pick"), and a
  confetti burst. The winning drawing glows in the model's color
  until the match leaves the screen. The loser dims. The telemetry strips
  come back with each model's final numbers.
- **Leaderboard.** A moment into the reveal, the two models that played
  light up. After a live match the rows slide to their new places and show
  each rating change. Replay matches are not rated, so the rows say Won
  and Lost instead.
- **Gallery.** A copy of the winning drawing lifts off its bay and flies
  into the first frame of the film strip while the other frames slide over.
- **Attract.** During an attract match, a touch anywhere stops it and
  opens the picker. "Tap anywhere to play" shows at the top, and a finger
  bobs between the drawings. In an attract match's vote, a tap on a drawing
  is a vote, so the call to play steps aside.
- **Status.** The leaderboard displays Live or Replay for the current match.

Entrances play only for things that happen while the page watches. A page
that loads mid-reveal shows the names at once, with no confetti.

### Operator panel

Press Ctrl+K (Cmd+K on a Mac) on the booth screen to open the operator
panel. Esc closes it.

- **Custom prompt.** Up to 120 characters. It runs now, or after the
  current match. Live mode only: in replay mode the booth can only play
  recordings.
- **Mode.** Live or replay. Live needs `AKAMAI_API_KEY`.
- **Skip match.** Ends the match and starts the next one in line.

With `ADMIN_TOKEN` set, a refused command opens a token field. Save keeps
the token in that browser's local storage. Then repeat the command.

## Recorded matches

`replays/` holds real matches recorded with `npm run record`. With no API
key, with `DEMO_MODE=replay`, or when the live API fails, the booth plays
these instead. A player who picks a card with a recording gets that
recording. Other picks play the next recording, and the headline shows its
prompt. Each file keeps what the models sent, with timestamps, and the judge's
guesses. Playback feeds that text through the same SVG engine as a live
match, on the original schedule, so a replay shows the same drawings at
the same pace as the match did.

To record new ones:

```bash
npm run record -- --matches 1
```

Raise `--matches` for more; the script pauses between matches for the
rate limit. It writes replay files and a contact sheet of every drawing to
`data/recordings/`. Copy the files you want into `replays/`, then run
`npm run render:replays` and `npm test` to check them. The tests require at
least 12 files that cover every drawing model.

## Drawings: the SVG engine

Model output is untrusted. It arrives a few characters at a time, often
wrapped in markdown fences or prose, sometimes cut off mid-tag. The SVG
engine in `src/server/svg/` turns it into drawing ops that are safe to
render:

1. It skips everything before the first `<svg`: prose, fences, `<think>`
   blocks. A root that closes empty, such as prose that mentions
   `<svg></svg>`, is skipped too.
2. It parses the rest with `htmlparser2` as the pieces arrive.
3. It keeps only the elements and attributes listed in
   `src/shared/svg-schema.ts`. A dropped element takes its children with it.
   `<script>`, `<style>`, `<image>`, `<foreignObject>`, links, animation,
   filters, event handlers, and `class` never get through. Neither do
   `<mask>` and `<pattern>`: a few hundred characters of either could crash
   resvg or freeze the browser, and none of the 68 model drawings collected
   while building it used one (24 of them ship in `replays/`).
4. It checks every attribute value by kind. `style` declarations become
   plain attributes. A reference may only point back at an element of the
   same drawing that has already closed: `url()` at a gradient or a
   clipPath, `href` at anything. References can never form a loop. A fill
   that points nowhere paints nothing, as it would in a browser.
5. It replaces every `id` with an opaque one per match and side, so two
   drawings can share one page without one model's gradient painting the
   other's shapes.
6. It rewrites `font-family` to one of the two bundled fonts, removes emoji
   the fonts cannot draw, and replaces model and maker names in text with
   `???`, so a drawing cannot sign itself before the reveal. A `<text>`
   element is held until it closes and checked as a whole, so a name split
   across `<tspan>`s or broken up with invisible characters is caught too.

Each kept element becomes an op: `open`, `text`, or `close`. The booth
renders ops as React elements. `serializeOps` builds the same drawing as a
clean SVG string, and `rasterize` turns that into a PNG on the paper color
with resvg. The judge, the gallery, and share pages use the PNG. resvg runs
in a child process with a 2.5-second limit per drawing, so a drawing that
crashes or hangs it costs that one PNG, not the booth.

The limits bound work as well as size, because a small drawing can be
expensive to draw:

- 600 elements, 60,000 characters of model output, 16 levels of nesting.
- Path data is cut to 4,000 characters per shape, and the drawing may
  draw at most 30,000 characters of path data, counting `<use>` copies.
- At most 16 `<use>` elements. One that would push the drawing past 600
  elements, counting every copy and every clip, is dropped.
- Clips cannot nest, and a drawing applies at most 8 of them. A clip path
  in bounding-box units is not applied.
- `stroke-dasharray` is allowed on shapes only. The engine measures each
  outline and drops a dash pattern that would make more than 250 dashes,
  or more than 1,000 in the drawing. The stroke is then solid. Recorded
  drawings use 13 at most.
- No length is over 10,000 units, in any unit. The viewBox and the
  transforms above a shape enlarge it 100 times at most.
- At most 16 see-through groups and 400 characters of text.
- Paint. The engine adds up what each fill, each stroke, and each
  character can cover, in canvases, and drops the shapes past 32
  (`src/server/svg/paint.ts`). 595 rectangles the size of the canvas took
  resvg 1.7 to 2.5 seconds. Cut off at 32 canvases they take 0.1. The
  busiest of 199 real drawings measured comes to 3.6.

The limits live in `config/arena.ts`. The 28 recorded drawings in
`replays/` and the 8 in `tests/fixtures/svg` keep every shape and every
attribute under them. A test checks the paint budget against all of them.

`npm run render:samples` shows the engine at work on the sample outputs in
`tests/fixtures/svg`.

## When something fails

Nothing on the booth screen says "error". Each failure ends in a state the
screen was designed to show. `tests/e2e/failures.spec.ts` plays each case
through the real server against a fake inference API (`tests/fake-api/`)
that fails on command, checks the screen, and saves a screenshot of it to
`test-results/failures/`.

| What fails | What the booth shows |
| --- | --- |
| The API is down, or answers 429, or every model answers empty | The same prompt plays from a recording at once. The status dot turns amber. |
| No model sends a token | Both bays show Starting for 8 seconds, then the recording plays. |
| One model is slow to start | That side starts over with another model. The match stays live. |
| A stream dies halfway | Each side keeps what it drew, and the match finishes. The next match is a recording. |
| A model sends garbage | Did not finish on that side. No vote; the other side wins. |
| Both models think until their budget runs out | The reasoning ticker runs, then two Did not finish cards and No winner. |
| The judge fails | Both bubbles say No guess, with no MATCH or MISS. The vote still runs. |
| The embedding scorer fails | Nothing visible: the guesses are scored by word overlap instead. |
| The internet connection dies | Replay mode, with no failed request on any page. `npm run offline` checks this. |

`npm run soak` plays 300 matches of this kind of day on a fast clock and
checks that memory stays flat. `npm run soak:browser` runs the booth in
Chromium for 15 minutes and checks the same in the page.

## Storage

Finished matches go to SQLite at `$DATA_DIR/arena.db` (default
`./data/arena.db`). The file and folder are created on first run. One row
holds a whole match: prompt, both models, both clean SVGs, the judge's
guesses, votes, winner, and telemetry. Drawing PNGs sit in a second table.

Everything is scoped by `EVENT_NAME`. Change it and the leaderboard and
gallery start fresh. Older events stay in the file.

The first time an event starts with no matches, the app saves the 14
recorded matches into it, so the leaderboard and the gallery are full on
first launch. They are real matches from the live API, so they count for
Elo. Live matches are added on top. Replays of recordings are never saved.

Elo ratings are not stored. They are recomputed from the event's matches in
order: every model starts at 1500 and K is 24. A match where neither model
finished does not count.

A stored live match takes about 155 KB with its two PNGs, so a busy
8-hour day adds about 75 MB.

Replay matches are not saved. A replay that got a vote is kept as a small
row in `replay_plays`: the recording it played, the votes, and the winner.
`GET /api/matches/<id>` shows it as the recording with that result. It
never counts for the leaderboard or shows in the gallery.

The database runs in WAL mode, so recent writes sit in `arena.db-wal` next
to it, even after the app stops. To back it up, stop the app and copy the
whole folder.

## Security

Model output is the main thing the app does not trust, and the SVG engine
above is the main defense: model text never reaches a page as markup, only
as React elements built from an allowlist. The browser checks element
names and reference values a second time. Behind that:

- Nobody reaches the app without passing one of two guards. Under
  `npm run dev` and `npm start` it answers on `127.0.0.1` only: both pass
  `-H 127.0.0.1`, so no other machine can open a page or send a command. In
  Docker, on your machine or on a node, the app publishes no port. The
  gateway in front of it (`deploy/gateway/Caddyfile`) is the only listener,
  and it asks for one access key on every route.
- A Content-Security-Policy on every page and API route
  (`config/security.ts`) lets pages load and connect only to the app
  itself. Scripts from other origins, plugins, and frames are blocked, and
  no page can be framed. Inline scripts are allowed because Next.js streams
  them and cannot put a nonce on the static shell Cache Components serves.
- Drawings are rendered to PNG in a child process with a time limit and
  none of the server's environment, so it never holds the API key. A
  drawing is never rendered in the server process. The engine bounds the
  work a drawing can ask for: elements, path data, dashes, clips, layers,
  text, the size of any number, how far transforms can enlarge, and how
  much canvas the shapes paint between them.
- A drawing is one picture. Colors, keywords, numbers, units, and ids are
  written in forms the browser and the rasterizer read the same way, so
  the judge sees what the crowd sees.
- Commands must be JSON under 4 KB with a valid device id. The body is
  never read past that size.
- Operator commands (custom prompt, skip, mode) need `ADMIN_TOKEN` when it
  is set. Without one they work only on the booth machine itself. Custom
  prompts are cleaned of control and invisible characters, cut to 120
  characters, and shown as text.
- At most 500 event streams at once and 100 from one address, with 8 more
  kept for the booth machine. A stream joins the arena when it is first
  read, and a client that stops reading is dropped after 1 MB of backlog
  and its queue freed, so slow or hostile clients cannot exhaust the
  server's memory.
- Calls to the inference API all end: the judge and embedding calls have a
  deadline that covers the whole response, the drawing stream has a size
  budget as well as its time cap, no response may be larger than 8 MB, and
  no more than 8 live matches start in a minute. An error from the API is
  logged as one line with the key and any bearer token taken out.
- The Docker image runs as an unprivileged user that cannot write its own
  code, and the compose file adds a read-only filesystem, no capabilities,
  and memory, process, and log limits. `.dockerignore` keeps `.env` out of
  the build: Next.js copies `.env` into its standalone output, so the key
  would otherwise end up inside the image.

The server knows a client's address from the socket, not from a header a
client can write (`src/server/peer.ts`). "The booth machine" means a
loopback socket with no proxy in between. Behind the gateway no request is
one: the app sees the gateway's address and its forwarding headers, so
operator commands need the token there.

What this does not do:

- There are no accounts. Anyone at the booth machine can start matches, and
  so can any program on it: loopback is open to every local user and
  process. Behind the gateway, everyone with the access key can. In live
  mode each match makes 5 or 6 requests on the key. The
  only brake is the match rate: one match at a time, and at most 8 live
  starts a minute before the arena plays recordings.
- Voting is anonymous. A device id is whatever a client says it is.
  Whoever is at the booth decides the match, and matches decide Elo.
- The blind hides names, not behavior. Token speed, time to first token,
  and whether a side shows reasoning are on screen, and they differ by
  model. Live pairs come from a shuffled roster that is dealt out before
  it is reshuffled, so someone who writes down every reveal can sometimes
  tell which models are left. A recorded match is the same match every
  time: anyone who has seen it, or the gallery, knows how it ends.
- Hiding names is a word list, not understanding. It catches every catalog
  name, the makers' other names, versions, and sizes, in any spacing, and
  names split across reasoning batches or `<tspan>`s. A model set on
  signing its work still can: one letter per `<text>` element, look-alike
  letters, or a code. It also hides ordinary words that are names ("a
  moonshot rocket" shows as "a ??? rocket"), and a guess changed that way
  can score as a miss. No prompt card and no recorded guess is affected.
- A proxy or tunnel on the booth machine that passes requests on without
  marking them (no `X-Forwarded-For`; nginx with a bare `proxy_pass` is
  one) makes everyone who comes through it look like the booth machine. Do
  not put one in front of the app. If one must stay, set `ADMIN_TOKEN`:
  operator commands then need the token. The gateway is not one: it runs
  in its own container, so its requests do not arrive on loopback, and it
  marks every request it passes on.
- The app itself speaks plain http, with no login. On loopback the traffic
  never leaves the computer. On a node the gateway is the access gate.
  Through `make tunnel` the traffic rides SSH, and a public address, set
  with `DOMAIN`, has TLS.
  It is one shared key: everyone who holds it has the same access.
