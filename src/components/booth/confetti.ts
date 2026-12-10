/**
 * Confetti for the winner: two cannons at the bottom corners of the
 * winning drawing and a burst from its middle. A plain 2D canvas, one
 * requestAnimationFrame loop that stops itself when the last piece fades.
 * Sizes and speeds are in rem, so the burst looks the same at 1080p and 4K.
 */

export interface BurstOptions {
  canvas: HTMLCanvasElement;
  /** The winning drawing, in CSS pixels relative to the canvas. */
  target: { left: number; top: number; width: number; height: number };
  colors: readonly string[];
  /** CSS pixels per rem. */
  rem: number;
  random?: () => number;
}

interface Piece {
  x: number;
  y: number;
  vx: number;
  vy: number;
  angle: number;
  spin: number;
  flutter: number;
  flutterSpeed: number;
  w: number;
  h: number;
  color: string;
  round: boolean;
  life: number;
  age: number;
}

/** Fall speed settles at GRAVITY / DRAG rem per second: slow, like paper. */
const GRAVITY = 24;
const DRAG = 2.3;
const FADE_S = 0.8;

/** Starts a burst and returns a function that stops it and clears the canvas. */
export function burst({ canvas, target, colors, rem, random = Math.random }: BurstOptions): () => void {
  const ctx = canvas.getContext("2d");
  if (!ctx || colors.length === 0) return () => undefined;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);

  const pieces: Piece[] = [];
  const add = (x: number, y: number, count: number, angle: number, spread: number, speed: [number, number]) => {
    for (let i = 0; i < count; i++) {
      const a = angle + (random() - 0.5) * spread;
      const v = (speed[0] + random() * (speed[1] - speed[0])) * rem;
      const big = random() < 0.25;
      pieces.push({
        x,
        y,
        vx: Math.cos(a) * v,
        vy: Math.sin(a) * v,
        angle: random() * Math.PI * 2,
        spin: (random() - 0.5) * 14,
        flutter: random() * Math.PI * 2,
        flutterSpeed: 6 + random() * 8,
        w: (big ? 0.85 : 0.55) * rem * (0.8 + random() * 0.4),
        h: (big ? 0.5 : 0.32) * rem * (0.8 + random() * 0.4),
        color: colors[Math.floor(random() * colors.length)],
        round: random() < 0.2,
        life: 2.6 + random() * 1.2,
        age: 0,
      });
    }
  };
  const { left, top, width: w, height: h } = target;
  const up = -Math.PI / 2;
  // Cannons at the bottom corners, aimed up and inward. A burst from the middle.
  add(left + w * 0.06, top + h * 0.96, 55, up + 0.42, 0.55, [40, 72]);
  add(left + w * 0.94, top + h * 0.96, 55, up - 0.42, 0.55, [40, 72]);
  add(left + w * 0.5, top + h * 0.55, 60, up, 2.2, [16, 48]);

  let frame = 0;
  let last = performance.now();
  let stopped = false;

  const draw = (now: number) => {
    if (stopped) return;
    const dt = Math.min(0.033, (now - last) / 1000);
    last = now;
    const damp = Math.exp(-DRAG * dt);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    let alive = 0;
    for (const p of pieces) {
      p.age += dt;
      if (p.age >= p.life) continue;
      alive += 1;
      p.vx *= damp;
      p.vy = p.vy * damp + GRAVITY * rem * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.angle += p.spin * dt;
      p.flutter += p.flutterSpeed * dt;
      const fade = p.life - p.age < FADE_S ? (p.life - p.age) / FADE_S : 1;
      ctx.globalAlpha = fade;
      ctx.fillStyle = p.color;
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.angle);
      // Turning over in the air: the piece narrows and widens.
      ctx.scale(1, Math.cos(p.flutter));
      if (p.round) {
        ctx.beginPath();
        ctx.arc(0, 0, p.h * 0.75, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
      }
      ctx.restore();
    }
    ctx.globalAlpha = 1;
    if (alive > 0) frame = requestAnimationFrame(draw);
    else ctx.clearRect(0, 0, width, height);
  };
  frame = requestAnimationFrame(draw);

  return () => {
    stopped = true;
    cancelAnimationFrame(frame);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  };
}
