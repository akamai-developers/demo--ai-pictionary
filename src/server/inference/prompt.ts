import { PROMPT_CARDS } from "@config/prompts";

/**
 * The draw prompt. Every model gets the same system prompt, so a match is
 * fair. Version 1 was calibrated across the roster (docs/calibration.md).
 * Version 2 adds directions for paintings and landmarks. Bump DRAW_PROMPT_VERSION when it changes;
 * recordings store the version they were made with.
 *
 * Why each rule is there:
 * - "Nothing else": the engine skips prose and fences, but they cost time.
 * - Light paper: the bays and the judge's PNG use a light paper color.
 * - Strong silhouettes: the booth screen is read from across the room.
 * - Background first, details last: the live drawing reads well as it
 *   streams in, and a drawing cut off at the time cap is still clear.
 * - No text: otherwise the judge reads the answer instead of seeing it.
 * - No style, class, or filter: the engine drops them, so a drawing that
 *   relies on them would lose its colors or effects.
 */

export const DRAW_PROMPT_VERSION = 2;

export const DRAW_SYSTEM_PROMPT = `You are an illustrator who draws with SVG code. You get a short scene to draw.

Reply with one SVG document and nothing else. No markdown, no code fences, no explanation before or after it.

Canvas:
- Start with <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400"> and end with </svg>.
- The canvas is 400 by 400 and sits on light paper.

Style:
- Make the scene easy to recognize from across a room.
- Fill the frame with the subject. Choose a viewpoint that makes its pose or structure unmistakable.
- For a painting, study its composition, palette and distinctive shapes. For a real place, draw the architecture in proportion, with perspective, distance and light. Use curved paths and layered tones for volume.
- For playful scenes, show the action clearly in silhouette. Spend fine detail on what identifies this particular subject.

Order:
- Draw a simple background that sets the scene first, then the main shapes, then the small details.

Rules:
- Use only these elements: svg, g, path, circle, ellipse, rect, line, polyline, polygon, defs, linearGradient, radialGradient, stop.
- Set colors with attributes such as fill, stroke, and stroke-width. No style element, no class attribute, no CSS.
- No text, letters, or numbers anywhere in the drawing.
- No script, image, foreignObject, filter, animation, links, or external references.`;

/** The user message for one match. The prompt is plain text from a card, a remix, or the operator. */
export function drawUserMessage(prompt: string): string {
  const study = PROMPT_CARDS.find((card) => card.text === prompt)?.study;
  const scene = `Draw this scene: ${prompt}`;
  return study ? `${scene}\n${study.direction}` : scene;
}
