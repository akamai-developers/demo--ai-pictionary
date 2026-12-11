# Changelog

All notable changes to this project are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

A Play button with a countdown, art and landmark prompts, an architecture
view, and a security review of the whole app with its fixes. Phones are
gone: the booth is one screen in one browser. The app now runs two ways, on
your own machine and on one Akamai Cloud instance, both behind a gateway
that checks one access key. The app is licensed under the Apache License
2.0.

### Security

- Nobody reaches the app without passing a guard. `npm run dev` and
  `npm start` pass `-H 127.0.0.1`. In Docker the app publishes no port, and
  the gateway in front of it asks for an access key on every route. It used
  to answer on every interface with no login, so anyone on the network
  could start matches, and live ones spend the key.
- In Docker the app gets its settings from `.env` by name. It is no longer
  handed the whole file, so it never holds the gateway's access key.
- The gateway's key page is always dark and says nothing about what it
  guards: a label, a field, and a Sign in button.
- The gateway's key page can no longer send the key in an address. Its form
  posts, its field has no name, and its button stays off until the page's
  script is running.
- Operator commands (custom prompt, skip, mode) no longer work for everyone
  when `ADMIN_TOKEN` is unset. With a token they need it, from anywhere.
  Without one they work only for a request made on the booth machine
  itself. A refused command without a token configured answers 403
  `forbidden`.
- The server knows a client's real address. Next.js gives route handlers
  no socket and fills in `X-Forwarded-For` only when the client sent none.
  `src/instrumentation.ts` now stamps every request with its socket's
  address (`src/server/peer.ts`), in a header no client can forge.
- The event stream: a HEAD request left a subscriber behind with nobody
  listening, so 500 one-line requests took every place. A stream now joins
  when it is first read. A client dropped for falling behind kept its
  megabyte of queued events; the queue is now freed. One address holds at
  most 100 streams, and 8 are kept for the booth machine.
- The image optimizer is off (`/_next/image` answers 404). Nothing used it,
  and it would fetch any path of the app for anyone: pointed at the event
  stream it held a place with nobody watching, and with a new `#n` on each
  request it filled the disk.
- Turbopack's file cache is off. It kept a copy of the build's whole
  environment, the API key and every token exported in the shell included,
  compressed inside `.next/cache`. Delete any `.next*` folder made before
  this change.
- The command endpoint read the whole body before checking its size when
  the request gave no length. It now stops at 4 KB.
- Votes and the line: one address adds at most 100 voters to a match and
  holds 2 of the 5 places in line. A vote ends the vote early only from
  the booth machine or with the token. With a token set, only those two
  stop an attract match.
- Wrong operator tokens are counted: ten from one address in a minute lock
  it out for the rest of the minute. `loadEnv` warns about a token under 16
  characters.
- Drawings: an id now belongs to the first element that claims it, and an
  element has one id (a second one sent the rasterizer into an endless
  loop). The dash limit could be passed five ways (a pattern on the root,
  `em` and `%` units, a non-scaling stroke, many dashes in one repeat).
  Numbers are bounded at 10,000 user units whatever unit they are written
  in, transforms at a total scale of 100, see-through groups at 16, text at
  400 characters, and the other limits are a fifth to a tenth of what they
  were, still several times what any recorded drawing uses.
- Drawings: a paint budget (`maxPaint`, `src/server/svg/paint.ts`). The
  engine adds up what each fill, stroke, and character can cover and drops
  the shapes past 32 canvases. 595 rectangles the size of the canvas took
  the rasterizer 1.7 to 2.5 seconds, all the time a render gets. Cut off,
  they take 0.1. The busiest of 199 real drawings comes to 3.6.
- Drawings: colors, keywords, numbers, and lengths are written only in
  forms the browser and the rasterizer read the same way, so a drawing
  cannot show the crowd one picture and the judge another. `title`, `desc`,
  and `display` are no longer kept, `stroke-miterlimit` stops at 4, a
  `url()` paint has no second color after it, and a clip path in
  bounding-box units is not applied.
- The renderer's child process gets none of the server's environment, so
  neither it nor a core dump of it holds the API key. When it cannot start,
  renders fail and it is tried again. Drawings are never rendered in the
  server process. A child that never becomes ready no longer hangs the
  judge phase.
- Inference: a judge or embedding call whose error response never ended
  hung the match for good. Both now have a deadline for the whole call. The
  judge's reply is read up to 2,000 characters. A drawing stream is cut at
  200,000 characters or 20,000 pieces, and reasoning text at 2,000 an
  event. No response may be larger than 8 MB: the SDK has no limit of its
  own, and held 500 MB within seconds of a response with no line break. No
  more than 8 live matches start in a minute.
- Inference: an error message never repeats the API key or a bearer token,
  whatever the server wrote. `OPENAI_CUSTOM_HEADERS`, `OPENAI_ORG_ID`,
  `OPENAI_PROJECT_ID`, and `OPENAI_ADMIN_KEY` from the shell are not sent
  to the endpoint.
- Names: the redactor knows what else the makers are called, any spacing
  or dash inside a name, the version after it, and a catalog size on its
  own. It holds text back so a name split across two reasoning batches, a
  pause, or two tspans is still caught. The speed shown before the reveal
  is worked out from the token count shown, so neither steps down when a
  model reports its real total.
- The dev scene route always answers 404 in a production build (a
  `NODE_ENV=test npm start` used to open it). Under `npm run dev` it
  answers only this machine, and only JSON. The test, check, and screenshot servers listen on
  127.0.0.1, and the screenshot server no longer loads the real key.
- `/api/health` tells only the booth machine, or a request with the token,
  how many clients are connected and how much memory the server uses.
- A match served by id no longer says which event it is from.
- Docker: read-only filesystem, no capabilities, memory, process, and log
  limits, and the server cannot rewrite its own code.
- The README has a Security section: this machine only, no accounts, what
  a live match costs on the key (5 or 6 requests, at most 8 live starts a
  minute), plain http.
- Two development dependencies with open advisories were updated in the
  lockfile: `cross-spawn` 7.0.6 to 7.1.2 and `minimatch` 11.0.9 to 11.0.12.
  `npm audit` reports nothing.

### Added

- Two paths, with the same targets as every Akamai Cloud demo. `make up`,
  `make check`, and `make down` run the app in Docker on your own machine,
  behind a gateway on `http://localhost:8443` that checks one access key.
  `make key` prints the key. `make deploy`, `make tunnel`, `make check`, and
  `make destroy` run the same stack on one Akamai Cloud instance behind a
  Cloud Firewall. `make deploy` shows the hourly price and asks before it
  creates anything. `deploy/` holds the gateway, the Terraform, and the
  scripts, all from the akamai-cloud-demo standard. The gateway is Caddy
  2.11.9, compiled from `deploy/caddy-build/` with Go 1.27.5, and its log is
  capped at 30 MB. `make deploy` has not run on Akamai Cloud from this repo
  yet.
- The README and `.env.example` lead with Akamai Inference. The API key is
  a prerequisite and the first step, and the diagram shows the three kinds
  of model call a match makes. `.env.example` puts the four settings a
  person sets first. The provider lock file works on macOS as well as on
  Linux.
- A public address for a deployed demo. Set `DOMAIN` in `.env`, and anyone
  with the address and the access key can open it over HTTPS, with no repo
  and no tunnel.
  `DOMAIN=auto` is the node's own IP address, with a six-day certificate
  that renews itself. A hostname needs its domain in DNS Manager in your own
  account: `make deploy` writes the record, and `make destroy` deletes it
  before the node. A new node gets a new access key. `make tunnel`, `make ssh`, and `make logs-node` now say what to do
  when the firewall drops SSH from a new network.
- `make test` runs the type check, the linter, and the unit tests.
- `LICENSE`: the Apache License 2.0. `package.json` and the README say so,
  and the Docker image carries the file.
- A Play button. A tap selects a prompt, and Play starts the match after a
  three-second countdown on the booth screen (a new `countdown` phase).
- Art & landmarks: six prompts for paintings and real places, from the
  Mona Lisa to Machu Picchu, each with a line of direction for the model.
  `replays/mona-lisa.json` and `replays/taj-mahal.json` are recordings of
  two of them, so 14 matches are bundled.
- An Architecture tab on the booth screen: a recorded Taj Mahal match laid
  out as it moves through the system.
- `BOOTH_AUTOPLAY`. Set it to `1` for unattended matches after 30 seconds
  of inactivity.
- `tests/unit/peer.test.ts`, `http.test.ts`, `redact.test.ts`,
  `inference-hardening.test.ts`, and about 170 more tests across the
  existing files (694 in all, after the phone and match page tests went).
  `tests/e2e/security.spec.ts` checks the new rules through the real
  server.

### Changed

- The model catalog matches the endpoint's list of 2026-12-11: 10 drawing
  models. Added `deepseek-v4.1-flash-1017` and
  `nvidia-nemotron-3.5-super-vl`. Removed `deepseek-v4-flash-0731`,
  `deepseek-v4-pro-0813` and `nvidia-nemotron-3-ultra`, which the endpoint
  no longer lists.
- The seven recorded matches that showed a removed model were recorded
  again with current models, and the README's video, GIF and hero image
  were made again from one of them.
- The word "super" alone is no longer hidden as part of a model name.
- Five visitors can wait in line behind the gateway, up from two. The line
  holds 6 prompts, up from 5.
- The README's first paragraph says what the demo is: a blind evaluation of
  open-weight models.
- The README follows the Akamai Cloud demo standard: under 1,000 words, in
  the order Architecture, Prerequisites, Run it locally, Deploy to Akamai
  Cloud, Use it, Tear down, Security and limits, Resources. The credit line
  is under the first sentence and again in Prerequisites, where the deploy
  path is marked optional. Troubleshooting moved to
  `docs/troubleshooting.md`.
- `AGENTS.md` has the four sections every demo has, after the block that
  `next dev` manages.
- One name everywhere. The Docker project, image, and volume
  (`ai-pictionary_data`), the kiosk profile folder, and the browser's
  storage keys still used the working name `blind-draw`. A token saved by
  an earlier build is not read.
- The booth waits for Play. Unattended matches used to start after 30
  seconds on their own, and now need `BOOTH_AUTOPLAY=1`.
- The draw prompt is at version 2. It asks for a viewpoint that makes the
  subject unmistakable and gives direction for paintings and real places,
  in place of the lines about size, outlines, and 15 to 50 shapes.
- New demo video, GIF, and hero image, recorded from a Taj Mahal match.
- The operator panel never shows a saved token again, and saves one only
  on https or on the booth machine. A saved token goes with every command
  from that browser.
- Replay files have tighter limits (60 seconds, 5,000 pieces, 1 MB a file,
  plain-text prompts). The 14 bundled ones are far inside them.
- The booth page survives an event it cannot apply: it skips it and asks
  for a fresh snapshot.
- The booth's own tap always ends the vote. It used to wait out the 10
  seconds whenever a phone was connected.
- The phase rail is a little wider during a match, so no label runs past
  its bar at the edge of the screen.
- The screen talks to the person at the booth. The picker says "You pick
  the winner" where it said the crowd votes, and the winner's plate says
  "Your pick" where it said "Crowd pick, 1 to 0". With more than one vote
  in, it says "Voted 5 to 2".

### Removed

- `npm start` as a third way to run the demo, with `make booth-check` and
  `scripts/check.sh`. The demo runs two ways, `make up` and `make deploy`.
  The `start` script stays for the repo's own checks, bound to `127.0.0.1`.
- Five pages of `docs/`. `configuration.md` repeated `.env.example`, and
  `development.md` repeated `AGENTS.md`. `api.md` was for clients nobody
  writes any more. The booth runbook is not public material. `models.md` is
  now a section of `calibration.md`. Three pages are left: `how-it-works.md`,
  `calibration.md`, and `troubleshooting.md`.
- Phones. The `/play` page, the join QR code, and the "Keep this match" QR
  code are gone. The person at the booth picks the prompt and taps the
  drawing they like best. Phones had to reach the laptop over the venue's
  Wi-Fi, which took an open port with no login. The last commit with
  phones is `8a458e5`.
- `PUBLIC_URL`. Nothing links to the booth from outside any more. While
  `.env` still sets it, the server warns and counts no request as the
  booth machine, so operator commands stay off without a token, as they
  were.
- The `phones` event, `phones` in the arena state and in `/api/health`,
  and the `phone` stream role. `?role=phone` counts as a booth screen.
- The `phones` field of dev scenes. A scene's `votes` are cast as if from
  other machines, so they leave the vote open.
- A setting for running behind a reverse proxy, added earlier in this
  cycle and never released. Nothing goes in front of the app now. A
  leftover `TRUST_PROXY=1` is treated like a leftover `PUBLIC_URL`.
- The `--role` option of `watch:arena`. It always connects as a watcher.
- The `qrcode` dependency.
- The match page at `/m/<id>` and the share card at
  `/api/matches/<id>/card.png`, with `npm run render:cards`. Nothing linked
  to them once the QR codes went. `GET /api/matches/<id>` and the two
  drawing PNGs still answer. The page policy no longer allows `blob:`
  images, which only the card's Save button used.
- `PORT` in the app's own settings. It was read to build links. Next.js and
  Docker Compose still take it from the shell or `.env` as before.

## [1.0.0] - 2026-11-25

Phase 10: packaging and the final audit. Docker, a fresh-clone check, the
booth runbook, and a README rewritten as a front door.

### Added

- `Dockerfile` and `docker-compose.yml`. `docker compose up --build` serves
  the booth on port 3000 and plays recorded matches when there is no `.env`.
  The image has two stages: one installs and builds, the other runs Next.js's
  standalone server as an unprivileged user (457 MB). Matches live in the
  `blind-draw_data` volume. `.env` is read when it exists, and `PORT` picks
  the port on the host. A health check reports the container healthy.
- `.dockerignore`. It keeps `.env` out of the image build: Next.js copies
  `.env` into its standalone output, so the API key would end up in the
  image. A test checks the rule.
- A startup warning inside a container when `PUBLIC_URL` is not set. There
  the QR code shows the container's own address, which phones cannot reach.
- The booth screen hides the mouse pointer after 3 seconds without mouse
  movement. A pointer parked on a drawing looked like a glitch in kiosk
  mode. Touches never show it.
- README: a booth runbook (the machine and its frame check, the steps before
  the doors open, a kiosk command tested with Chrome on Linux, saving the
  operator token, phones, what live mode spends, restarts, what to do when
  the Wi-Fi dies, backups), troubleshooting, a Mermaid diagram, the Docker
  quickstart with its teardown, and the output you should see.
- `docs/how-it-works.md` (the match, the arena, the screens, the SVG
  engine, failures, storage, security), `docs/api.md` (routes, events,
  commands, dev scenes), and `docs/development.md` (every script), moved out
  of the README.

### Changed

- The README is a front door now: what it is, the quickstart, how it
  works, configuration, models, the runbook, troubleshooting, and the main
  commands. The quickstart uses `npm ci`.
- `ADMIN_TOKEN`: the docs say to set it at every booth. Without it, anyone
  on the booth network can put their own prompt on the big screen.
- `next.config.ts` builds Next.js's standalone output when
  `NEXT_OUTPUT=standalone`, which only the Docker build sets.

### Fixed

- The booth's first page load could fail to hydrate (React error 418) when
  a phone joined in the moment before the QR block hydrated. That block sits
  in its own Suspense boundary and can hydrate a little later than the rest,
  and it hydrated from the current state instead of the state the server
  rendered. Hydration now reads the server's snapshot. It showed up on
  about one in four cold starts with a phone joining; none in 15 after the
  fix, and the browser soak passes again.
- `npm ci` failed on machines without Python and make, including the
  `node:22-slim` image. npm installs from the lockfile, which does not keep
  better-sqlite3's `"gypfile": false`, so npm ran node-gyp for it even
  though the package ships prebuilt binaries. The new `.npmrc` turns off
  dependency install scripts; nothing here needs one.

## [0.9.0] - 2026-11-25

Phase 9: polish. Two rounds of capturing every state of the booth, the
phone, and the match page, writing down the weakest things a stranger
would see, and fixing them. Before and after screenshots are in
`screenshots/review/` (not committed).

### Added

- The winner plate names the winning model in large type, under
  "WINNER" and what decided it. Before, the name was only in the small
  badge above the drawing.
- The winning drawing glows in the model's own color, slowly, until the
  match leaves the screen, so the result keeps moving after the confetti.
  The "Keep this match" code gets a pulsing gold ring.
- "Tap anywhere to play" at the top of the screen during attract matches.
  It steps aside during an attract match's vote, where a tap on a drawing
  is a vote.
- The tapped card's text lifts off the card and grows into the headline as
  the match starts.
- The phone's watch view shows each side's running time and token count.
- `npm run media`: records one full match on a production build and writes
  `docs/media/demo.mp4`, `demo.gif` (the payoff, for the README), and
  `hero.jpg`. Needs ffmpeg.
- A `pick-after` scene in `npm run shots`: the picker after a player's
  match, with the match's code still up.

### Changed

- The "Keep this match" code now stays up through the picker that follows
  ("Keep your match") and flips back when the next match starts. It used to
  leave after the gallery beat, about 8 seconds after it appeared.
- The status dot stands alone on the booth and the phone. The word "replay"
  next to it told passersby the show was a recording.
- Prompt cards: no "01" to "06" numbers, the card's icon repeated large and
  faint in the empty space, bigger text. "One tap starts the match."
- The leaderboard subtitle says "11 open models, Elo rating".
- The seam's tap button keeps its bobbing finger and drops its words; the
  header says them.
- `gallery-flight` and `gallery` in `npm run shots` play into the gallery
  from the end of a reveal instead of freezing in it, so the captures show
  what a viewer sees.

### Fixed

- Leaderboard rows sliding to new places at a live reveal showed text on
  top of text. Rows are opaque now, the two that played slide on top, and
  the slide is quicker.
- When a match ended, the leaving drawings flipped back to "Mystery model"
  and the seam back to VS while they faded out. The bays now keep the
  finished match until they are gone. A browser test reads them in the
  moment the picker returns.
- Confetti covered the winner's name for the first seconds of the plate.
  The plate sits above the confetti now.
- The seam's circle was empty for about 0.3 seconds at every change (VS,
  eye, countdown, trophy). The old icon and the new one now cross.
- The QR block faded to nothing halfway through its flip. It turns like a
  card now, with no fade.

## [0.8.0] - 2026-11-25

Phase 8: hardening.

### Added

- Failure injection through the real stack. `tests/fake-api/` is an
  OpenAI-compatible stand-in for the inference API that fails on command:
  down, rate limited, never answering, slow to start, dying mid-stream,
  empty, garbage, thinking until the budget runs out, a failing judge or
  embedding call. The browser tests switch the booth to live against it,
  play each case, check that the screen shows no error text, no broken
  image, no spinner, and no console error, and save a screenshot of each to
  `test-results/failures/`. The e2e server now uses a fake key, so no test
  can reach the real API whatever is in `.env`.
- `npm run offline`: builds and serves the app with every outbound
  connection blocked, plays a whole match, opens a phone and a match page,
  and fails on any failed request, console error, CSP violation, or attempt
  to reach out. Once in replay mode with no key (zero attempts), once with
  a key whose API is unreachable (only the inference API is tried). Also
  passes inside a real network namespace with only loopback.
- `npm run soak`: 300 matches on a fast clock through the real arena,
  store, and renderer: 150 live against a fake API with injected failures,
  then 150 in replay mode, with phones, players, and a second screen
  throughout. Samples memory after forced garbage collection, timers,
  listeners, rate-limit entries, the snapshot, and the database. Heap 24.3
  MB after 50 matches, 24.7 MB after 300.
- `npm run soak:browser`: the booth and a phone in Chromium for 15 minutes
  on a production build, sampling the JS heap, DOM nodes, and listeners at
  the same moment of every match.
- `npm run frames`: frame times on the booth at 1080p and 4K while a match
  draws, reveals, and flies to the gallery. On the build machine, which has
  no GPU, 1080p holds 54 to 56 fps and 4K about 12 fps; a trace shows the
  time goes to Chromium blending layers on the CPU, while the booth's own
  work per frame at 4K stays at 6 ms (p95) while drawing and 12 ms in the
  reveal.
- Content-Security-Policy and other security headers on every page and
  API route (`config/security.ts`). Pages may load and connect only to the
  app itself, and cannot be framed.
- `/api/health` reports the server's memory.

### Changed

- The SVG engine bounds the work a drawing costs, not only its size. An
  adversarial review found drawings of a few hundred characters that
  crashed resvg (reference cycles of three masks or patterns), asked it for
  40 GB (a huge pattern tile), or took tens of seconds in resvg and the
  browser (nested clips and masks, dense dash patterns). Now:
  - `<mask>` and `<pattern>` are not allowed. No recorded drawing used one.
  - `url()` references, like `href`, may only point back at an element
    that has closed, and only at a gradient (paint) or a clipPath. Loops
    are impossible. A paint that points nowhere becomes `none`.
  - Clips cannot nest, and a drawing applies at most 32. Clips count toward
    the render weight like `<use>` copies.
  - `stroke-dasharray` is allowed on shapes only. The engine measures each
    outline and drops a pattern that would make over 1,000 dashes, or over
    10,000 in the drawing.
  - A drawing may draw at most 200,000 characters of path data, copies
    counted.
  - A `<text>` element is held until it closes and redacted as a whole, and
    invisible characters are stripped, so a model name split across tspans
    or with a zero-width space is caught.
  All 68 recorded drawings come out byte for byte the same.
- resvg runs in a child process with a 5-second limit per render. A drawing
  that crashes or hangs it now costs that PNG; the next render gets a new
  process. If the child cannot start, rendering falls back to the server
  process.
- An empty answer from a model counts as no answer: the side is retried
  with another model, or the match falls back to a recording.
- A stream that dies on a network error, both streams going silent at
  once, or a judge call that hits a rate limit, a bad key, a lost
  connection, or its time limit now switches the next match to a recording.
  The match on screen finishes with what it has.
- Starting in live mode, the arena asks `GET /models` once; if the API does
  not answer, the first match is already a recording.
- A socket that closes mid-stream (undici's `terminated`) is reported as a
  connection error, like the SDK's own connection errors.
- A judge that never answered shows No guess with no MATCH or MISS stamp,
  on the booth, the phone, the match page, and the share card.
- When neither side finished, the seam shows a flag and "No winner" in
  grey, not a gold trophy, and the label fits the seam.
- Event streams: at most 500 at once (503 past that), and a client that
  stops reading is dropped after 1 MB of backlog instead of 4 MB.
- The per-device rate limit forgets old device ids early when a flood of
  new ones arrives, so the map cannot grow without bound.
- `next build` and `next dev` no longer ask the npm registry for security
  advisories (`experimental.agentUpgrade: false`). The booth calls only the
  inference API.

### Fixed

- A match whose timestamp fell between two milliseconds was refused by the
  database and silently not saved. Timestamps are rounded when stored.
  Found by the soak.
- The rasterizer's child process no longer keeps a finished script from
  exiting.

## [0.7.0] - 2026-11-25

Phase 7: phones and sharing.

### Added

- Phone controller at `/play`, for one thumb. Pick a card or mix a Subject
  and a Twist: the match starts on the big screen at once, or the prompt
  joins the line ("You're next", with Change). Both drawings stream in on
  the phone with each side's status and the judge's verdicts. During the
  vote every phone is a ballot: tap a drawing, change it until the
  countdown ends, and watch the tally move. After the reveal: the names,
  the winner, what decided it, and the match to keep. The phone connects as
  a phone (so the vote waits for it), says plainly why a pick was refused,
  and drops off after 20 seconds hidden.
- Match page at `/m/<id>`: the prompt, both drawings, the real names, the
  judge's guesses, each model's numbers, and the winner. Open Graph and
  Twitter tags with absolute URLs, so a posted link previews with the card.
  Link preview bots get the tags in the page head.
- Share card at `/api/matches/<id>/card.png`: 1200 x 630, our own SVG drawn
  with resvg and the bundled fonts. The prompt across the top (one or two
  lines, sized to fit), both drawings with the model names in their colors,
  the winner plate with what decided it, and the judge's guess and MATCH or
  MISS under each. Text is measured with resvg and cut to fit; emoji are
  dropped. Drawn on the first request and kept in the database.
- Share buttons: the phone's share sheet with the card image (Web Share,
  https only), otherwise Save image and Copy link (with a fallback for
  plain http on the booth Wi-Fi).
- Booth: from the reveal of a player's match until the next match, the QR
  block flips to "Keep this match" with the match's own code. The QR block
  counts the phones that joined, and the vote asks "Tap a drawing, or vote
  on your phone" while phones are connected.
- The reveal event carries `shareId`, where the match can be found later.
- Replay plays: when the crowd votes on a replay match, its result (votes
  and winner, nothing else) is kept in a new `replay_plays` table, so its
  page and card show what the crowd picked. Replay matches themselves are
  still not stored, rated, or added to the gallery. A replay nobody voted
  on links to its recording.
- The phone remembers its last prompt ticket and the matches it watched,
  and shows the last one above the cards. Recent drawings on the phone link
  every winner in the film strip to its page.
- `npm run render:cards`: the share card of every recording and of the edge
  cases, into `screenshots/cards/`. `npm run shots` also captures the phone
  page in every view and a match page with its card (`--parts`).

### Changed

- The browser tests and `npm run shots` start their dev server in their own
  build folder (`NEXT_DIST_DIR`: `.next-e2e`, `.next-shots`), cleared each
  run. A dev cache left by another server sent pages into an endless HMR
  reload, and Next.js locks a build folder to one server.
- QR codes are built in `src/lib/qr.ts`, so the booth can draw a match's
  code in the browser.

## [0.6.0] - 2026-11-25

Phase 6: the end of a match plays on the booth screen.

### Added

- Judge bubbles: when the vision model's guess arrives, a speech bubble
  pops over each drawing with its tail toward the judge's eye in the seam.
  The guess types out (the untyped rest is held in place, so the bubble
  never changes size), then a MATCH or MISS stamp lands with the similarity
  percent. Once the vote opens, the bubbles shrink to the top corner so the
  drawings show.
- Vote: a countdown ring in the seam, run from the server's deadline. Each
  drawing is a button with a Vote pill ("Your vote" once tapped). A
  tug-of-war bar takes the telemetry strips' row: A's color from the left,
  B's from the right, a pulsing knot where the votes split, and the count
  at each end. With no phone connected, the first tap ends the vote.
- Reveal: both badges flip in 3D to the model's real name, maker, and size
  (or tier), in its own color. The name is not in the page before the
  reveal event. The winner gets a plate with a trophy and what decided it:
  "Crowd pick, 5 to 2", "Judge's pick", "Judge's pick, votes tied 2 to 2",
  or "The other side did not finish". Confetti bursts from the winning
  drawing in its color (a small canvas particle system that stops itself).
  The loser dims. The seam shows a trophy and which side won. The telemetry
  strips come back with each model's own final numbers, and the winner's
  status pill says Winner.
- Leaderboard: the tower holds its order for a moment into the reveal,
  then the two models that played light up, and after a live match the
  rows glide to their new places with each rating change and an up or down
  arrow on the rank. Replay matches are not rated, so the rows say Won and
  Lost.
- Gallery: a copy of the winning drawing's PNG lifts off its bay and flies
  into the first frame of the film strip while the other frames slide
  over. The new frame appears as the copy lands.
- Attract dressing: a larger Tap to play button in the seam, a pulsing ring
  around the QR block. In an attract match's vote, a tap on a drawing is a
  vote, not a wake.
- Operator panel on Ctrl+K or Cmd+K: custom prompt (live mode), skip the
  match, live or replay. It asks for `ADMIN_TOKEN` once when the server
  needs it and keeps it in local storage. Esc closes it.
- Entrances play only for what happens while the page watches. The client
  store records which judge results and reveals came in a snapshot
  (`settled`), the board before its last update (`boardChange`), and the
  drawing that just joined the gallery (`landing`).
- Dev scenes: `phones` (fake phones held for the scene), `votes` (cast as
  the vote opens), and `board: "shift"` (a live-style leaderboard update at
  the reveal, never stored). New shots: judge (typing, MISS and MATCH),
  vote with a tally, reveal by the crowd with the board moving, reveal with
  a side that did not finish, the gallery flight mid-air, attract vote, and
  the operator panel. `--motion payoff` records judge to gallery in real
  time.
- Brand colors for the stamps and the trophy: `match`, `miss`, `gold`.
- Tests: payoff helpers (vote share, guess text, decided-by line, board
  marks, contrast), the client store's new fields, dev scene phones, votes,
  and board shift, operator commands and the rate limit. Browser tests for
  every payoff phase, the blind on screen before the reveal, a page loaded
  mid-reveal, the gallery flight, an attract vote, and the operator panel.
  The text size check now measures text on screen, CSS scale included.

### Changed

- Operator commands are not rate limited per device. They already need the
  token, and an operator may press two buttons within a second.
- Leaderboard rows with no matches say "No matches yet" instead of "0W 0L".

## [0.5.0] - 2026-11-25

Phase 5: the booth screen runs live matches.

### Added

- Client store (`src/client/arena-client.ts`): one EventSource folded with
  the shared reducer. Events are applied once per animation frame, so a
  burst of shapes is one render. It reconnects with backoff when the server
  closes the stream, replaces a stream that is silent for 35 seconds, and
  keeps the server clock offset for countdowns. It also keeps a smoothed
  tokens per second trace for each side.
- The page renders the arena's current state on the server, so the first
  paint already shows the right phase, board, and drawings. Shapes that
  were on screen before the page loaded do not draw themselves again.
- Prompt picker: six cards with an icon each, New prompts, and a Subject
  plus Twist builder (Mix your own) that starts the match on the second
  tap. In replay mode the picker deals only cards that have a recording,
  and hides the builder, so a pick always plays the prompt that was picked.
  A refused pick shakes the cards. No error text.
- Drawing bays: model drawings render from ops as React elements
  (`src/client/drawing-tree.ts` builds the tree; only the elements an op
  touched re-render). Each outline draws itself on while its fill fades in,
  and a glowing pen tip rides the newest stroke. Before the first shape the
  bay shows a pulsing pen tip, or the model's reasoning as a dim typed-out
  ticker. A side that finishes shows a Done chip with its time. A side with
  no drawing gets a Did not finish card.
- Telemetry strips run live: the timer ticks every frame between readings,
  the token count rolls up, and the sparkline plots live tokens per second.
- Choreography: the picker fades out while the bays slide in from the sides
  and the prompt lands in the headline. When the judge looks, a scan band
  sweeps each drawing and the VS seam turns into an eye.
- A touch on the booth during an attract match stops it and opens the
  picker. Touches in the picker keep attract mode away. An attract match
  shows Tap to play.
- Up next chip in the header for prompts waiting in line. Long operator
  prompts shrink to fit the headline.
- Dev scene freezer: with `DEV_SCENES=1` under `next dev`,
  `POST /api/dev/scene` plays a recording and freezes the arena at any
  moment of any phase (`DevClock`, `src/server/arena/dev.ts`). It answers
  404 in production builds.
- `npm run shots` captures 14 scenes at 1080p and 4K through the freezer,
  25% copies for the 20-foot test, and a contact sheet. `--scenes` picks
  scenes, `--motion` adds a frame sequence of a tap starting a match.
- Tests: the client store (batching, offset, traces, reconnect, watchdog),
  the drawing tree, the dev clock and scenes. Browser tests: a tap on a card
  starts a match and both bays draw, a page loaded mid-match, a tap during
  an attract match, shuffle, did not finish, up next, text size and
  overflow in every phase, and drawing markup (no scripts, no handlers, ids
  unique to the match and side).

### Changed

- The booth page is a live client view of the arena. The Phase 1
  placeholder drawings and numbers are gone, and the status dot follows the
  arena's mode.
- `dealCards` takes the pool of cards to deal from.

## [0.4.0] - 2026-11-25

Phase 4: the arena and its API.

### Added

- The arena (`src/server/arena/arena.ts`): one match at a time on the
  server, with every timer on an injectable clock. Phases pick, draw,
  judge, vote, reveal, gallery. Two distinct models at random, a prompt
  line of 5 (one per device), one vote per device that can change until
  the countdown ends, judge and crowd winner rules, and did-not-finish
  sides. The vote is skipped when a side did not finish.
- Attract mode: after 30 seconds with no input, the arena runs matches on
  its own and loops with a 5 second rest. It runs only while a booth screen
  or watcher is connected. A touch stops it and cancels its requests. A
  pick replaces it at once.
- Match sources (`sources.ts`): `LiveSource` calls the API, `ReplaySource`
  plays recordings through the same side runner and engine. A live side
  that sends nothing for 8 seconds is retried once with another model. A
  second failure, HTTP 429, a bad key, or no network plays the match from a
  recording and switches the arena to replay mode. In replay after a
  failure, the arena asks `GET /models` every minute and goes live again
  when it answers.
- Saving at the reveal: live matches and their PNGs go to SQLite, and the
  leaderboard updates after the names flip, never before.
- First-launch seed (`seed.ts`): an event with no matches gets the 12
  recorded matches, so the leaderboard and gallery are full. Replays of
  recordings are not saved; their winner moves to the front of the gallery
  from the seeded copy.
- `GET /api/arena/events`: Server-Sent Events with a snapshot first, every
  event after, and a heartbeat every 15 seconds. Slow clients are dropped
  and reconnect to a fresh snapshot. `?role=phone` counts phones.
- `POST /api/arena/command`: `pick`, `remix`, `vote`, `wake`, and the
  operator commands `custom`, `skip`, `setMode`. JSON only, 4 KB at most,
  validated with zod, one command per second per device (`wake` is not
  limited), and `Authorization: Bearer <ADMIN_TOKEN>` for operator commands
  when the token is set.
- `GET /api/leaderboard`, `GET /api/matches`, `GET /api/matches/<id>`, and
  `GET /api/matches/<id>/a.png` and `b.png`.
- Shared state reducer (`src/shared/arena-state.ts`): the server keeps its
  state with it and the booth screen will too, so a snapshot always equals
  the events before it.
- `npm run watch:arena`: prints the event stream in a terminal, and can
  pick a card, vote, or send operator commands.
- Tests: full replay and live matches on a manual clock, every vote
  outcome, did-not-finish sides, attract start, loop, and interrupt, the
  queue, the retry, the fall back to replay and the probe, reconnect
  snapshots, the blind for live and replay matches, seeding, the SSE stream,
  and the command endpoint. Browser tests for the event stream, commands,
  and the match API.

### Changed

- The event protocol gains `phones` and `heartbeat` events, a server `now`
  on `snapshot` and `phase`, a `ticket` on `match.start`, the event name
  and recorded prompts in the state, and command and API types.
- `GET /api/health` reports the arena's current mode, which can fall back
  to replay at runtime, plus the phase and connected clients.
- The e2e server and `npm run shots` use their own data folders
  (`data/e2e`, `data/shots`), so tests never write to `./data`.

## [0.3.0] - 2026-11-25

Phase 3: inference, calibration, and recorded matches.

### Added

- Inference client (`src/server/inference/client.ts`): the `openai` SDK
  pointed at `AKAMAI_BASE_URL`, no automatic retries, an abort signal on
  every call, and error descriptions that never include the request or key.
- Streaming draw call with one shared system prompt for every model
  (`prompt.ts`, version 1). Reads drawing text from `delta.content`,
  reasoning from `delta.reasoning`, and running token counts from vLLM's
  continuous usage stats.
- Side runner (`side.ts`): one drawing side from request to finished SVG.
  It emits status changes, reasoning text in batches with model names
  redacted, drawing ops, and telemetry four times a second. It enforces the
  first-token timeout, a stall timeout, and the 45 s draw cap. It stops the
  request when the SVG closes, after a 400 ms grace for the final token
  count. Live and replay streams both run through it.
- Injectable clock (`src/server/clock.ts`) with a `ManualClock` for tests.
- Vision judge (`judge.ts`): a 512 px PNG and the fixed guesser prompt,
  JSON through structured output, lenient parsing of fenced or broken JSON,
  and a retry without structured output on HTTP 400.
- Guess scorer (`score.ts`): one embedding call per match. The score mixes
  cos(guess, prompt) with cos(guess, subject), so a guess has to name what
  the drawing is of. Calibrated threshold, a display scale where a MATCH
  always shows 50% or more, and a word-overlap fallback.
- Winner rules (`src/server/winner.ts`): judge winner by similarity, then
  confidence, then time. Final winner by crowd majority or the judge.
- Replay file format (`src/server/replay/format.ts`) and timed playback
  (`playback.ts`). Files hold raw timed model output, so playback re-runs the
  SVG engine with fresh ids.
- `npm run calibrate`, `npm run calibrate:judge`, `npm run record`,
  `npm run smoke:live`, and `npm run render:replays`.
- Per-model request settings in `config/models.ts` from calibration:
  thinking turned off for DeepSeek, Kimi, GLM, and Qwen, low reasoning
  effort for GPT-OSS, and token budgets that keep every model inside the
  draw cap. See `docs/calibration.md`.
- 124 labeled guess and prompt pairs in `tests/fixtures/judge-pairs.json`,
  76 of them real judge guesses. The scorer agrees with 116.
- 12 recorded matches in `replays/`, covering all 11 drawing models.
- Three real model outputs in `tests/fixtures/svg/` for the property tests:
  gradients, a drawing cut off by its token budget, and a reply wrapped in a
  code fence and prose.
- Tests: side runner timing and failure paths on a manual clock, replay
  round trip, judge parsing, scorer, winner rules, request building, a full
  match against a fake client, and every bundled replay (valid, clean,
  inside the cap, blind, no secrets).

### Changed

- `config/arena.ts` gains `DRAW` (budget, stall timeout, telemetry and
  reasoning cadence) and `JUDGE` (image size, timeouts, scorer weight,
  threshold, display scale).

## [0.2.0] - 2026-11-24

Phase 2: SVG engine and storage. No network.

### Added

- Streaming SVG engine (`src/server/svg/engine.ts`): model output in, drawing
  ops out, as the pieces arrive. Skips prose, markdown fences, and `<think>`
  blocks. Treats a root that closes empty as a false start. Handles output
  cut off at any character.
- Allowlist sanitizer. One table in `src/shared/svg-schema.ts` lists the
  allowed elements and attributes, with the React prop name for each.
  Attribute values are checked by kind. `url()` may only reference an id in
  the same drawing. `style` declarations become presentation attributes.
- Opaque ids per match and side, with every `url(#id)` and `href` rewritten.
  `<use>` and gradient `href` may only point at an element that has already
  closed, so references cannot loop.
- Limits in `config/arena.ts`: 600 elements, 200,000 characters, depth 32,
  16,000 characters of path data, 64 `<use>`, 4,000 elements after
  expanding `<use>`, 32 clipPath, mask, and pattern elements.
- Font families map to two bundled stacks. Emoji are removed from text.
  Model and maker names in drawing text become `???`, so the blind holds.
- Serializer: ops to a clean, closed, well-formed SVG string.
- Rasterizer with resvg: PNG on the paper color, 800 px by default, fonts
  from `assets/fonts` only. Async rendering runs off the main thread.
- Instrument Sans (Regular, Bold, Condensed Bold) and JetBrains Mono (Regular,
  Bold) as TTF for the rasterizer, SIL OFL.
- Elo module: expected score, zero-sum update, and a replay of games in order.
- SQLite store with migrations: match insert in one transaction with its PNGs,
  match lookup, recent matches, gallery, and per-event standings with Elo,
  wins, losses, average TTFT, and average tokens per second.
- Leaderboard and gallery mapping from stored rows to the protocol shapes.
- `npm run render:samples`: five sample outputs through the engine to PNG.
- Tests: engine behavior, 53 hostile inputs (script, event handlers,
  `javascript:` and external references, `foreignObject`, CSS `url()` with
  escapes and comments, DOCTYPE and entity tricks, oversized output, deep
  nesting, `<use>` and pattern recursion), truncation at every offset of six
  documents, chunk splits at every offset, rasterizer, Elo, and store.

### Changed

- `SvgOp` uses a numeric `node` key instead of `id`, so it cannot be confused
  with the SVG `id` attribute.
- `LeaderboardRow` gains `avgTtftMs` and `avgTokensPerSec`.
- `MatchRecord` added to the protocol for stored matches.
- `@resvg/resvg-js` is a server external package in `next.config.ts`.

## [0.1.0] - 2026-11-24

Phase 1: foundation.

### Added

- Next.js 16 App Router app: TypeScript strict, Tailwind CSS 4, ESLint 9,
  Cache Components on.
- `config/models.ts`: the 12-model catalog with the verified IDs, plus
  `parameterSize`, `enabled`, and per-model `request` settings. 11 models draw.
- `config/prompts.ts`: 18 prompt cards (6 shown at a time), 8 subjects and 8
  twists for the remix builder, deal and shuffle helpers.
- `config/arena.ts`: phase timings, queue and rate limits, Elo constants.
- `config/brand.ts`: name, tagline, and colors in one place.
- `src/shared/protocol.ts`: the starting shape of the event protocol.
- Environment loader with zod. Bad values fall back to defaults with a
  warning, and warnings never include a secret. `.env.example` documents
  every variable.
- Static booth screen at `/` with every region in place and sample content:
  brand lockup, phase rail, prompt headline, two paper drawing bays with a VS
  seam, telemetry strips with sparklines, a timing tower leaderboard, a film
  strip gallery, the live or replay status dot, and a QR code for phones.
- Viewport-based rem scaling for the booth screen only: one 120rem x 67.5rem
  layout serves 1080p and 4K and letterboxes other aspect ratios.
- Bundled Instrument Sans and JetBrains Mono (SIL OFL) through
  `next/font/local`. No font CDN.
- `GET /api/health`: status, name, version, and mode.
- Unit tests (Vitest) for the catalog, prompts, env loader, LAN address and
  join URL, QR code paths, number formatting, and two repo guards: no
  trademarked game name anywhere, and CSS colors in sync with
  `config/brand.ts`.
- Browser tests (Playwright) for every booth region, rem scaling at 1080p and
  4K, letterboxing, minimum text size, panel overflow, console errors, and
  requests to outside hosts.
- `npm run shots`: booth screenshots at 1080p and 4K plus a 25% copy for the
  20-foot test.
