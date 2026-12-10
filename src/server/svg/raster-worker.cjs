/**
 * The rasterizer's child process (see raster.ts). It renders one SVG at a
 * time with resvg and sends the PNG back. resvg is native code: a drawing
 * that crashes it (a segfault) or hangs it takes down only this process,
 * and the server starts another one.
 *
 * Plain CommonJS, started with child_process.fork from the source tree, so
 * it runs the same under next dev, next start, Vitest, and tsx. The parent
 * sends complete resvg options, so the output matches an in-process render.
 */

"use strict";

const { Resvg } = require("@resvg/resvg-js");

process.on("message", (message) => {
  const { id, svg, options } = message;
  try {
    const png = new Resvg(svg, options).render().asPng();
    process.send({ id, png });
  } catch (error) {
    process.send({ id, error: error instanceof Error ? error.message : String(error) });
  }
});

// The server went away: nothing left to render for.
process.on("disconnect", () => process.exit(0));

process.send({ ready: true });
