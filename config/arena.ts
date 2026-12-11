/**
 * Match timings and arena rules. The server reads these. Clients get the
 * resulting deadlines over the event stream, so they never keep their own
 * timers for game logic.
 */

export const ARENA_TIMINGS = {
  /** Time between pressing Play and opening both drawing streams. */
  countdownMs: 3_000,
  /** Time in `pick` with no input and an empty queue before attract mode starts a match. */
  attractIdleMs: 30_000,
  /**
   * Shortest time in `pick` before an attract match. While nobody plays,
   * attract matches loop with this rest between them, so the picker and its
   * call to action show for a moment.
   */
  attractRestMs: 5_000,
  /** Hard cap on `draw`. At the cap, whatever SVG has arrived is closed and used. */
  drawCapMs: 45_000,
  /** Default wait for the first token of any kind. Reasoning tokens count. Per-model override in config/models.ts. */
  firstTokenTimeoutMs: 8_000,
  /** Minimum length of `judge`, so the guess bubbles have time to play. */
  judgeMinMs: 3_000,
  /** Length of `vote`. */
  voteMs: 10_000,
  /** Length of `reveal`. */
  revealMs: 6_000,
  /** Length of `gallery`. Then the next queued prompt, or `pick`. */
  galleryMs: 4_000,
  /** In replay mode, probe GET /models this often to see if live is back. */
  liveProbeMs: 60_000,
  /** Give up on one probe after this long. */
  probeTimeoutMs: 10_000,
  /**
   * A side that never answered is retried with another model only when at
   * least this much of the draw cap is left. Otherwise the match falls back
   * to a recording.
   */
  retryMinMs: 10_000,
  /** SSE heartbeat interval. */
  heartbeatMs: 15_000,
} as const;

export type ArenaTimings = { [K in keyof typeof ARENA_TIMINGS]: number };

export const ARENA_RULES = {
  /** Prompts waiting to run. One per device. */
  queueMax: 6,
  /** One command per device per this many milliseconds. `wake` is not limited. */
  commandIntervalMs: 1_000,
  /** Operator custom prompts are cut to this length and rendered as text only. */
  customPromptMaxChars: 120,
  /** Drawings kept in the film strip. */
  galleryMax: 12,
  /** Reasoning text kept per side for a reconnecting client. The ticker shows the tail. */
  reasoningKeepChars: 2_000,
  /**
   * Event stream clients at once: booth screens and watchers. Past the cap
   * a new stream gets 503 and the browser retries.
   */
  maxClients: 500,
  /**
   * Unsent bytes one event stream client may fall behind before it is
   * dropped. A healthy client stays under 50 KB; a dropped one reconnects
   * and gets a fresh snapshot. With `maxClients` this bounds the memory
   * slow clients can hold to about 500 MB.
   */
  maxBacklogBytes: 1024 * 1024,
  /** Device ids remembered for the per-device rate limit before old entries are dropped early. */
  rateLimitEntriesMax: 10_000,
  /**
   * What one network address may hold: this many event streams, and this
   * many voters in one match. Device ids are made by clients, so without it
   * one client could take every stream or cast every vote. It is loose on
   * purpose: in Docker every request comes from one address.
   */
  perAddressMax: 100,
  /**
   * Prompts one address may have waiting in line. Behind the gateway every
   * visitor comes from one address, so this is how many of them can wait.
   * One below `queueMax`, so one address cannot fill the line.
   */
  queuePerAddress: 5,
  /**
   * Event streams kept for this machine's own browser on top of
   * `maxClients`, so the booth screen can always reconnect, however many
   * streams the network holds.
   */
  localStreams: 8,
  /**
   * Live matches started in one minute before the next ones play a
   * recording. A match is 5 API calls and the key allows about 100 a minute.
   * Normal play starts 3 or 4 a minute.
   */
  liveStartsPerMinute: 8,
  /** Wrong operator tokens one address may send in a minute before it is locked out for the rest of it. */
  wrongTokensPerMinute: 10,
} as const;

export const ELO = {
  initial: 1500,
  k: 24,
} as const;

/**
 * Draw requests. Per-model overrides live in each catalog entry's `request`
 * field in config/models.ts. docs/calibration.md has the measurements.
 */
export const DRAW = {
  /** Completion budget when a model sets none. Reasoning tokens count against it. */
  maxTokens: 4096,
  /**
   * After the first token, end the side when nothing arrives for this long.
   * Whatever SVG has arrived is closed and used.
   */
  stallTimeoutMs: 12_000,
  /** How often a drawing side sends telemetry. */
  telemetryEveryMs: 250,
  /** Reasoning text is batched into one event at most this often. */
  reasoningEveryMs: 120,
  /**
   * Characters of reasoning and drawing text read from one stream before it
   * is ended. The largest budget in the catalog comes to about 20,000. The
   * endpoint enforces budgets, not this code, and a stream that ignores
   * them would otherwise be held in memory and sent on to every screen
   * until the draw cap: 427 MB in three seconds in a test.
   */
  maxStreamChars: 200_000,
  /** Characters of reasoning text shown from one side. The rest is counted and dropped. */
  maxReasoningChars: 100_000,
  /**
   * Pieces read from one stream before it is ended, with text in them or
   * not. A full drawing is about 5,000, with a token count on each. Pieces
   * that carry only a count are not held by the character limit above.
   */
  maxDeltas: 20_000,
} as const;

/**
 * The vision judge and the guess scorer. The thresholds are calibrated on
 * labeled guess and prompt pairs (npm run calibrate:judge). See
 * docs/calibration.md before changing them.
 */
export const JUDGE = {
  /** Width in pixels of the PNG sent to the vision model. */
  imageSize: 512,
  /** Completion budget for one guess. The reply is a short JSON object. */
  maxTokens: 64,
  /** Give up on one judge call after this long. */
  timeoutMs: 12_000,
  /** Give up on the embedding call after this long and fall back to word overlap. */
  embedTimeoutMs: 6_000,
  /**
   * Weight of cos(guess, prompt) in the score. The rest goes to
   * cos(guess, subject), so the guess has to name what the drawing is of.
   */
  promptWeight: 0.4,
  /** Score at or above this is a MATCH. Agrees with 116 of 124 labeled pairs. */
  matchThreshold: 0.69,
  /** Score shown as 0%. About the 10th percentile of labeled misses. */
  displayFloor: 0.55,
  /** Score shown as 100%. A little above the 90th percentile of labeled matches. */
  displayCeiling: 0.88,
  /** Fallback when embeddings fail: word-overlap score at or above this is a MATCH. */
  overlapThreshold: 0.5,
} as const;

/**
 * Limits on one drawing. Model output is untrusted. Past `maxElements` or
 * `maxChars` the engine stops accepting input and closes the drawing with
 * what it has. The other limits drop the offending element or attribute.
 */
export const SVG_LIMITS = {
  /** Elements kept, the root included. The busiest recorded drawing has 125. */
  maxElements: 600,
  /** Characters of model output read, prose and fences included. The largest budget in the catalog is about 20,000. */
  maxChars: 60_000,
  /** Nesting depth. Deeper elements are dropped. Recorded drawings go 4 deep. */
  maxDepth: 16,
  /** Characters in one `d` or `points` value. Longer path data is cut at a command boundary. */
  maxPathChars: 4_000,
  /** Characters in any other attribute value. */
  maxAttrChars: 512,
  /** Characters of text in one text or tspan element. */
  maxTextChars: 280,
  /**
   * Characters of text in the whole drawing, `<use>` copies counted. Each
   * glyph is a fill, and a big enough font makes each one a fill of the
   * whole canvas. Recorded drawings have at most 74.
   */
  maxTextTotal: 400,
  /** `<use>` elements. */
  maxUses: 16,
  /**
   * Elements after expanding every `<use>` and every clip (a clip renders its
   * clipPath's content each time). Stops exponential `<use>` chains, and
   * keeps the fills in one drawing near what it may hold in elements.
   */
  maxRenderWeight: 600,
  /** clipPath elements and nested `<svg>` elements. */
  maxContainers: 16,
  /** Times a clip is applied, `<use>` copies counted. Each one renders off-canvas. Past it, `clip-path` is dropped. */
  maxClipRefs: 8,
  /**
   * See-through groups and nested `<svg>`, `<use>` copies counted. Each is
   * painted into a layer of its own first: 299 of them took the rasterizer
   * 7.6 seconds. Past it, the group is drawn solid.
   */
  maxLayers: 16,
  /**
   * How much the transforms above an element may enlarge it in total, the
   * root's viewBox included. Thirty nested `scale(2)` aborted the
   * rasterizer, and at 1,000 one thick circle of the largest radius took
   * it 0.7 seconds and 180 MB. No recorded drawing enlarges anything. Past
   * it, the transform is dropped.
   */
  maxScale: 100,
  /**
   * How much the shapes of one drawing may paint, in canvases: the box
   * around each fill and the area of each stroke, `<use>` copies and clips
   * counted, added up (src/server/svg/paint.ts). The busiest of 199 real
   * drawings comes to 3.6, and half of them to 2 or less. 595 rectangles
   * the size of the canvas, each with a gradient, took the rasterizer 1.7
   * to 2.5 seconds; cut off here they take 0.1. Past it, a shape is dropped.
   */
  maxPaint: 32,
  /**
   * Dashes one shape's `stroke-dasharray` may make, from its outline length
   * over the pattern's length. A million dashes take resvg over a second and
   * 700 MB. Recorded drawings use 13 at most. Past it the stroke is solid.
   */
  maxDashesPerShape: 250,
  /** Dashes in the whole drawing, `<use>` copies counted. */
  maxDashes: 1_000,
  /**
   * Characters of path and points data drawn, `<use>` copies counted. 63
   * copies of one long path took the browser half a second a frame. The
   * largest recorded drawing has 2,904.
   */
  maxPathData: 30_000,
} as const;

export type SvgLimits = { [K in keyof typeof SVG_LIMITS]: number };

/** The rasterizer runs resvg in a child process (src/server/svg/raster.ts). */
export const RASTER = {
  /**
   * Give up on one render after this long and restart the child. Drawings
   * render in 20 to 100 ms. A match queues four renders, and a drawing built
   * to be slow keeps the judge waiting this long for each, with the child's
   * memory growing all the while.
   */
  timeoutMs: 2_500,
} as const;
