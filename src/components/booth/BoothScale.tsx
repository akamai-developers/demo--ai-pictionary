/**
 * Booth only: size rem from the viewport. The screen is a 120rem x 67.5rem
 * canvas, so the root font size is the largest that fits: 16px at
 * 1920x1080, 32px at 3840x2160. Other aspect ratios letterbox.
 *
 * React hoists this <style> into <head> in the server HTML, so it applies
 * before first paint. The 404 page never renders it and keeps 16px rem.
 */
export function BoothScale() {
  return (
    <style href="ai-pictionary-booth-scale" precedence="default">
      {"html{font-size:min(calc(100vw / 120),calc(100vh / 67.5));overflow:hidden}"}
    </style>
  );
}
