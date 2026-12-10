/**
 * The glowing pen tip that follows the newest stroke in a bay.
 *
 * Each shape that animates in registers itself here when it mounts (a ref
 * callback). While its outline draws on, the tip rides the leading edge of
 * the stroke (getPointAtLength at the same eased progress as the CSS
 * animation). Shapes without an outline get the tip at their center. The
 * tip glides between shapes and fades out when the drawing goes quiet.
 *
 * One requestAnimationFrame loop per bay, and only while something is
 * drawing. The tip moves with `transform`, so it stays on the compositor.
 */

/** Length of the outline animation. Keep in step with `.ink-stroke` in globals.css. */
export const STROKE_MS = 700;
/** The tip stays this long after the newest shape finished, then fades. */
const LINGER_MS = 900;
/** Share of the remaining distance the tip covers per frame. Glides between shapes. */
const FOLLOW = 0.45;

export interface Ink {
  /** Ref callback for shapes whose outline draws on. */
  stroke: (el: SVGGeometryElement | null) => void;
  /** Ref callback for shapes that fade in. */
  fade: (el: SVGGraphicsElement | null) => void;
}

interface Target {
  el: SVGGraphicsElement;
  at: number;
  /** Outline length in user units. 0 when the shape has no outline to trace. */
  length: number;
  /** Whether the outline is painted. Read once, on the first frame. */
  traced: boolean | null;
}

const easeOutCubic = (t: number) => 1 - (1 - t) ** 3;

function outlineLength(el: SVGGeometryElement): number {
  try {
    const length = el.getTotalLength();
    return Number.isFinite(length) && length > 0 ? length : 0;
  } catch {
    return 0;
  }
}

function paintsOutline(el: Element): boolean {
  const style = getComputedStyle(el);
  return style.stroke !== "none" && parseFloat(style.strokeWidth) > 0 && style.strokeOpacity !== "0" && style.visibility !== "hidden";
}

export class PenTip {
  readonly ink: Ink;
  private paper: HTMLElement | null = null;
  private tip: HTMLElement | null = null;
  private target: Target | null = null;
  private active = false;
  private frameId = 0;
  private x = Number.NaN;
  private y = Number.NaN;

  constructor() {
    this.ink = {
      stroke: (el) => {
        if (!el) return;
        const length = outlineLength(el);
        // The CSS animation dashes the outline by its own length.
        el.style.setProperty("--ink-len", String(Math.ceil(length) + 1));
        this.track(el, length);
      },
      fade: (el) => {
        if (el) this.track(el, 0);
      },
    };
  }

  attach(paper: HTMLElement | null, tip: HTMLElement | null): void {
    this.paper = paper;
    this.tip = tip;
    this.run();
  }

  detach(): void {
    if (this.frameId) cancelAnimationFrame(this.frameId);
    this.frameId = 0;
    this.target = null;
    this.paper = null;
    this.tip = null;
  }

  /** The tip shows only while the side is drawing. */
  setActive(active: boolean): void {
    this.active = active;
    if (active) this.run();
    else {
      this.hide();
      this.target = null;
    }
  }

  private track(el: SVGGraphicsElement, length: number): void {
    this.target = { el, at: performance.now(), length, traced: null };
    this.run();
  }

  /** Starts the frame loop when there is something to follow. */
  private run(): void {
    if (this.active && this.target && this.tip && !this.frameId) this.frameId = requestAnimationFrame(this.frame);
  }

  private hide(): void {
    if (this.tip) this.tip.style.opacity = "0";
    this.x = Number.NaN;
    this.y = Number.NaN;
  }

  private frame = (): void => {
    this.frameId = 0;
    const { target, tip, paper } = this;
    if (!target || !tip || !paper || !this.active || !target.el.isConnected) {
      this.hide();
      return;
    }
    const age = performance.now() - target.at;
    if (age > STROKE_MS + LINGER_MS) {
      this.hide();
      return;
    }
    const point = this.locate(target, age, paper);
    if (point) {
      if (Number.isNaN(this.x)) {
        this.x = point.x;
        this.y = point.y;
      } else {
        this.x += (point.x - this.x) * FOLLOW;
        this.y += (point.y - this.y) * FOLLOW;
      }
      tip.style.transform = `translate3d(${this.x.toFixed(1)}px, ${this.y.toFixed(1)}px, 0)`;
      tip.style.opacity = "1";
    }
    this.frameId = requestAnimationFrame(this.frame);
  };

  /** Where the tip belongs now, in pixels from the paper's inner top left corner. */
  private locate(target: Target, age: number, paper: HTMLElement): { x: number; y: number } | null {
    try {
      target.traced ??= target.length > 0 && paintsOutline(target.el);
      let local: { x: number; y: number };
      if (target.traced) {
        const progress = easeOutCubic(Math.min(1, age / STROKE_MS));
        local = (target.el as SVGGeometryElement).getPointAtLength(progress * target.length);
      } else {
        const box = target.el.getBBox();
        local = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      }
      const matrix = target.el.getScreenCTM();
      if (!matrix) return null;
      const screen = new DOMPoint(local.x, local.y).matrixTransform(matrix);
      const rect = paper.getBoundingClientRect();
      const x = screen.x - rect.left - paper.clientLeft;
      const y = screen.y - rect.top - paper.clientTop;
      return {
        x: Math.min(Math.max(x, 0), paper.clientWidth),
        y: Math.min(Math.max(y, 0), paper.clientHeight),
      };
    } catch {
      return null;
    }
  }
}
