/**
 * Everything an attendee can pick without typing.
 *
 * Cards are full prompts. The remix builder makes a prompt from one subject
 * and one twist: "A pelican" + "surfing a firewall". Keep every prompt short
 * enough to read as one headline line, and concrete enough that a model can
 * draw it with simple shapes and a guesser can name it.
 */

export interface PromptCard {
  id: string;
  text: string;
  study?: { subject: "Artwork" | "Landmark"; direction: string };
}

export interface PromptSubject {
  id: string;
  /** Button label. */
  label: string;
  /** Used to build the prompt, with its article. */
  phrase: string;
}

export interface PromptTwist {
  id: string;
  /** Button label and prompt phrase. */
  label: string;
}

export const CARDS_SHOWN = 6;

/** Longest prompt a card or remix may produce. The headline is sized for this. */
export const MAX_PICKER_PROMPT_CHARS = 40;

export const PROMPT_CARDS: readonly PromptCard[] = [
  { id: "pelican-bicycle", text: "A pelican riding a bicycle" },
  { id: "cat-kubernetes", text: "A cat debugging Kubernetes" },
  { id: "trex-ramen", text: "A T-Rex eating ramen" },
  { id: "frog-skateboard", text: "A samurai frog on a skateboard" },
  { id: "octopus-drums", text: "An octopus playing the drums" },
  { id: "robot-cactus", text: "A robot watering a cactus" },
  { id: "penguin-wave", text: "A penguin surfing a huge wave" },
  { id: "giraffe-balloon", text: "A giraffe in a hot air balloon" },
  { id: "snail-rocket", text: "A snail racing a rocket" },
  { id: "dragon-marshmallows", text: "A dragon roasting marshmallows" },
  { id: "raccoon-pizza", text: "A raccoon stealing a pizza" },
  { id: "astronaut-dog", text: "An astronaut walking a dog" },
  { id: "lighthouse-storm", text: "A lighthouse in a thunderstorm" },
  { id: "bear-canoe", text: "A bear fishing from a canoe" },
  { id: "fox-headphones", text: "A fox wearing headphones" },
  { id: "sloth-marathon", text: "A sloth running a marathon" },
  { id: "whale-city", text: "A whale with a city on its back" },
  { id: "llama-laptop", text: "A llama typing on a laptop" },
  { id: "mona-lisa", text: "The Mona Lisa", study: { subject: "Artwork", direction: "Frame the sitter from the waist up. Turn her shoulders, fold her hands, and place the winding valley behind her. Model the face with overlapping warm tones and soft shadow." } },
  { id: "great-wave", text: "The Great Wave off Kanagawa", study: { subject: "Artwork", direction: "A tall hooked crest breaks over long narrow boats. Place a small Mount Fuji under the wave and cut the foam into fine hooked silhouettes." } },
  { id: "taj-mahal", text: "The Taj Mahal at dawn", study: { subject: "Landmark", direction: "Look straight down the reflecting pool. Give the marble dome, four slender minarets, arched entrance and their reflections distinct silhouettes in pale morning light." } },
  { id: "golden-gate", text: "The Golden Gate Bridge in fog", study: { subject: "Landmark", direction: "Look along the span past one orange tower to a smaller tower in fog. Trace the main cables and vertical suspenders. Show the water below the deck." } },
  { id: "sydney-opera", text: "Sydney Opera House at dusk", study: { subject: "Landmark", direction: "View the overlapping white roof shells from across the harbour. Show the seams, the low podium and broken reflections against the dusk sky." } },
  { id: "machu-picchu", text: "Machu Picchu above the clouds", study: { subject: "Landmark", direction: "Look down across stepped stone terraces toward Huayna Picchu. Fit the roofless buildings to the slope and separate the mountain ridges with mist." } },
];

export const SUBJECTS: readonly PromptSubject[] = [
  { id: "pelican", label: "Pelican", phrase: "A pelican" },
  { id: "cyber-raccoon", label: "Cyber-raccoon", phrase: "A cyber-raccoon" },
  { id: "samurai-frog", label: "Samurai frog", phrase: "A samurai frog" },
  { id: "cloud-architect", label: "Cloud architect", phrase: "A cloud architect" },
  { id: "t-rex", label: "T-Rex", phrase: "A T-Rex" },
  { id: "astronaut", label: "Astronaut", phrase: "An astronaut" },
  { id: "octopus", label: "Octopus", phrase: "An octopus" },
  { id: "robot", label: "Robot", phrase: "A robot" },
];

export const TWISTS: readonly PromptTwist[] = [
  { id: "bicycle", label: "riding a bicycle" },
  { id: "firewall", label: "surfing a firewall" },
  { id: "rave", label: "DJing a rave" },
  { id: "espresso", label: "drinking espresso" },
  { id: "toaster", label: "fighting a toaster" },
  { id: "planets", label: "juggling planets" },
  { id: "kite", label: "flying a kite" },
  { id: "guitar", label: "playing guitar" },
];

/** Builds the remix prompt, or returns null for an unknown id. */
export function remixPrompt(subjectId: string, twistId: string): string | null {
  const subject = SUBJECTS.find((s) => s.id === subjectId);
  const twist = TWISTS.find((t) => t.id === twistId);
  if (!subject || !twist) return null;
  return `${subject.phrase} ${twist.label}`;
}

export function getCard(cardId: string): PromptCard | undefined {
  return PROMPT_CARDS.find((card) => card.id === cardId);
}

/**
 * Deals `count` distinct cards from `pool` at random. Cards in `avoid` are
 * dealt only when there are not enough others, so Shuffle always shows
 * something new.
 */
export function dealCards(
  random: () => number = Math.random,
  count: number = CARDS_SHOWN,
  avoid: readonly string[] = [],
  pool: readonly PromptCard[] = PROMPT_CARDS,
): PromptCard[] {
  const fresh = shuffled(pool.filter((card) => !avoid.includes(card.id)), random);
  const repeats = shuffled(pool.filter((card) => avoid.includes(card.id)), random);
  return [...fresh, ...repeats].slice(0, Math.min(count, pool.length));
}

/** A random prompt for attract mode: a card most of the time, a remix otherwise. */
export function randomPrompt(random: () => number = Math.random): string {
  if (random() < 0.7) {
    return PROMPT_CARDS[Math.floor(random() * PROMPT_CARDS.length)].text;
  }
  const subject = SUBJECTS[Math.floor(random() * SUBJECTS.length)];
  const twist = TWISTS[Math.floor(random() * TWISTS.length)];
  return `${subject.phrase} ${twist.label}`;
}

function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
