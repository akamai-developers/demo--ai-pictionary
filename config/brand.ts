/**
 * Name, copy, and colors. Change the on-screen name here and nowhere else.
 *
 * The colors are mirrored as CSS tokens in src/app/globals.css. A unit test
 * fails if the two drift apart. Server-rendered drawings (PNG) read the
 * values from here.
 */

export const BRAND = {
  name: "AI Pictionary",
  tagline: "Two models draw your prompt. You pick the winner.",
  platform: "Akamai Inference",
  /**
   * Put the official logo file at public/brand/akamai-logo.svg to replace
   * the text lockup. Never draw or approximate the logo in code.
   */
  logoPath: "/brand/akamai-logo.svg",
} as const;

export const COLORS = {
  /** Page background. */
  bg: "#070B14",
  /** Akamai brand blue (2025). */
  akamaiBlue: "#00A4EB",
  /** Electric cyan for live data. */
  cyan: "#00D1FF",
  /** Akamai navy. */
  navy: "#002F6C",
  /** Akamai orange. */
  orange: "#FF8B00",
  /** Model A, before the reveal. */
  sideA: "#FF2D95",
  /** Model B, before the reveal. */
  sideB: "#FFB320",
  /** Drawing bays and the PNG background. Models draw for a light canvas. */
  paper: "#F4F1EA",
  /** Text on paper. */
  ink: "#1B1F2A",
  /** Status dot, live. */
  live: "#2BE38B",
  /** Status dot, replay. */
  replay: "#FF8B00",
  /** The judge's MATCH stamp. */
  match: "#2BE38B",
  /** The judge's MISS stamp. */
  miss: "#FF4D6A",
  /** The winner's trophy. */
  gold: "#FFC83D",
} as const;

export type BrandColor = keyof typeof COLORS;
