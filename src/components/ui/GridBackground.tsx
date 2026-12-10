/**
 * The slow animated grid behind the booth. Static gradients, one moving
 * layer, one light sweep. Transform and opacity only.
 */
export function GridBackground() {
  return (
    <div aria-hidden className="pointer-events-none fixed inset-0 overflow-hidden bg-bg">
      {/* Depth: navy glow from the top, darker edges. */}
      <div className="absolute inset-0 bg-[radial-gradient(120%_70%_at_50%_-10%,rgb(0_47_108/0.55),transparent_60%)]" />
      {/* The grid. One cell (4rem) larger than the screen so the loop is seamless. */}
      <div
        className="grid-drift absolute left-0 top-0 h-[calc(100%+4rem)] w-[calc(100%+4rem)] opacity-60"
        style={{
          backgroundImage:
            "linear-gradient(to right, rgb(0 164 235 / 0.09) 1px, transparent 1px), linear-gradient(to bottom, rgb(0 164 235 / 0.09) 1px, transparent 1px)",
          backgroundSize: "4rem 4rem",
        }}
      />
      {/* Light sweep. */}
      <div className="scan-sweep absolute inset-x-0 top-0 h-[22vh] bg-[linear-gradient(to_bottom,transparent,rgb(0_209_255/0.045),transparent)]" />
      {/* Vignette. */}
      <div className="absolute inset-0 bg-[radial-gradient(100%_100%_at_50%_45%,transparent_55%,rgb(3_5_10/0.85))]" />
    </div>
  );
}
