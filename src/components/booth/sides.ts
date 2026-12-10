import type { Side } from "@/shared/protocol";

/**
 * Side styling. Before the reveal a side is only ever its side color, never
 * a model's accent color. Tailwind needs these class names spelled out.
 */
export const SIDE_STYLE: Record<
  Side,
  {
    letter: string;
    text: string;
    bg: string;
    bgSoft: string;
    border: string;
    glow: string;
    stroke: string;
    /** Glow around the pen tip and the poised dot. */
    tipGlow: string;
  }
> = {
  a: {
    letter: "A",
    text: "text-side-a",
    bg: "bg-side-a",
    bgSoft: "bg-side-a/15",
    border: "border-side-a",
    glow: "shadow-[inset_0_0_2.5rem_rgb(27_31_42/0.07),0_0_3.5rem_-1rem_rgb(255_45_149/0.75)]",
    stroke: "stroke-side-a",
    tipGlow: "shadow-[0_0_0_0.22rem_rgb(255_45_149/0.95),0_0_1.4rem_0.45rem_rgb(255_45_149/0.6)]",
  },
  b: {
    letter: "B",
    text: "text-side-b",
    bg: "bg-side-b",
    bgSoft: "bg-side-b/15",
    border: "border-side-b",
    glow: "shadow-[inset_0_0_2.5rem_rgb(27_31_42/0.07),0_0_3.5rem_-1rem_rgb(255_179_32/0.7)]",
    stroke: "stroke-side-b",
    tipGlow: "shadow-[0_0_0_0.22rem_rgb(255_179_32/0.95),0_0_1.4rem_0.45rem_rgb(255_179_32/0.65)]",
  },
};
