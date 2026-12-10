import localFont from "next/font/local";

/*
 * Both fonts are bundled in src/app/fonts (SIL Open Font License, see the
 * OFL files there). Nothing is fetched from a font CDN, at build time or at
 * runtime, so the booth works with the network cable pulled.
 */

/** Instrument Sans, variable: weight 400 to 700, width 75% to 100%. */
export const instrumentSans = localFont({
  src: "./fonts/InstrumentSans-latin.woff2",
  variable: "--font-instrument",
  weight: "400 700",
  display: "swap",
  declarations: [{ prop: "font-stretch", value: "75% 100%" }],
  fallback: ["ui-sans-serif", "system-ui", "Arial", "sans-serif"],
});

/** JetBrains Mono, variable: weight 100 to 800. Telemetry and numbers. */
export const jetbrainsMono = localFont({
  src: "./fonts/JetBrainsMono-latin.woff2",
  variable: "--font-jetbrains",
  weight: "100 800",
  display: "swap",
  fallback: ["ui-monospace", "Menlo", "monospace"],
});

export const fontVariables = `${instrumentSans.variable} ${jetbrainsMono.variable}`;
