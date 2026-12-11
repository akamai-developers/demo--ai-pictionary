/**
 * The blind covers text too. A model that writes its own name or its
 * maker's into its reasoning, a `<text>` label, or (through the judge) a
 * guess would give itself away before the reveal. `blindRedactor` builds
 * the pattern and `redactText` applies it.
 *
 * It catches what a chatty model writes about itself, in the spellings
 * people use. It cannot catch a model that sets out to sign its work:
 * look-alike letters, one letter per element, or the name drawn as shapes.
 */

import { AKAMAI_MODELS, type AkamaiModel } from "@config/models";
import { stripBadChars, stripInvisible } from "./values";

export const REDACTED_TEXT = "???";

/** Words too generic to give a model away on their own. Written after a name, they are part of it. */
const GENERIC = new Set(["flash", "pro", "ultra", "super", "embedding", "it", "ai"]);

/** Tier and edition words that follow a family name: "DeepSeek V4 Pro", "gpt-oss", "gemma-4-26b-it". */
const EDITION_WORDS = ["flash", "pro", "ultra", "super", "vl", "oss", "turbo", "mini", "max", "plus", "lite", "instruct", "embedding", "it"];

/**
 * What else a maker or a family is called. "I am ChatGPT" or "made by
 * Alibaba Cloud" names the side as surely as the catalog name does. Keyed
 * by the catalog's provider, so an alias only counts while that maker has a
 * model in the catalog.
 */
const ALIASES: Record<string, readonly string[]> = {
  OpenAI: ["ChatGPT"],
  Qwen: ["Alibaba Cloud", "Alibaba", "Aliyun", "Tongyi", "Qianwen", "QwenLM", "通义千问", "通义", "千问", "阿里巴巴", "阿里云", "阿里"],
  "Z.ai": ["Zhipu", "ChatGLM", "zai-org", "BigModel", "智谱清言", "智谱"],
  Google: ["Google DeepMind", "DeepMind", "Gemini", "谷歌"],
  "Moonshot AI": ["月之暗面"],
  DeepSeek: ["DeepSeekAI", "深度求索"],
  NVIDIA: ["英伟达"],
};

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Between the words of one name: "DeepSeek", "Deep Seek", "deep-seek",
 * "deep_seek". Any dash counts: models write the non-breaking hyphen
 * ("gpt\u2011oss\u2011120b") and the en dash on their own. A full stop joins only
 * when no space follows it: "glm-5.3" is one name, "deep. Seek" is the end
 * of a sentence.
 */
const JOINT = String.raw`(?:[\s\p{Pd}_\u00B7]|\.(?!\s))*`;
/** The same before a version or an edition, plus what sits between a name and its tag: "gpt-oss:120b", "Gemma 4 (A4B)", "26B, A4B". */
const TAIL_JOINT = String.raw`(?:[\s\p{Pd}_\u00B7:/(]|,(?=\s?[A-Za-z]*\d)|\.(?!\s))*`;

/** "DeepSeek V4 Pro" is Deep, Seek, V4, Pro: split at spaces, punctuation, and where a capital follows a small letter. */
function words(term: string): string[] {
  return term.split(/(?<=[a-z])(?=[A-Z])|[\s\-_.()/:]+/).filter(Boolean);
}

/** A pattern for the term in any spacing. */
function tolerant(term: string): string {
  return words(term).map(escapeRegExp).join(JOINT);
}

/**
 * Every word that names a model or its maker: full ids, names, providers,
 * the family words in each name ("Qwen", "GLM", "Kimi"), and the aliases
 * above. Any case and any spacing between a name's words. A version, a
 * size, or an edition written after a name goes with it ("Qwen3.5-9B",
 * "GPT-4o", "DeepSeek-V4-Pro"), so no telling tail is left behind. A size
 * on its own counts when it says what it is ("a 27B model").
 *
 * Names must start and end at a word: "Gemmasaurus" is left alone. The
 * edges look at ASCII letters only, so a name set against Chinese text
 * ("我是Qwen") is still found.
 *
 * Use it through `redactText`, or with `String.replace`: it has the `g` flag.
 */
export function blindRedactor(models: readonly AkamaiModel[] = AKAMAI_MODELS): RegExp {
  const terms = new Set<string>();
  const tailWords = new Set<string>(EDITION_WORDS);
  const sizes = new Set<string>();
  for (const model of models) {
    terms.add(model.id);
    terms.add(model.name);
    terms.add(model.provider);
    for (const alias of ALIASES[model.provider] ?? []) terms.add(alias);
    if (model.parameterSize) sizes.add(model.parameterSize);
    for (const part of `${model.name} ${model.provider}`.split(/[\s\-()]+/)) {
      if (part.length >= 3 && !/\d/.test(part) && !GENERIC.has(part.toLowerCase())) terms.add(part);
    }
    // The odd tokens of a name or an id that are not a plain version number: "A4B", "K3". They
    // follow a name, and they name the model on their own too ("the K3 model").
    for (const part of words(`${model.name} ${model.id}`)) {
      if (/\d/.test(part) && !/^v?\d/i.test(part)) {
        tailWords.add(part.toLowerCase());
        terms.add(part);
      }
    }
  }
  // Longest first, so "Moonshot AI" wins over "Moonshot".
  const names = [...terms].sort((a, b) => b.length - a.length).map(tolerant);
  const tailWord = [...tailWords].sort((a, b) => b.length - a.length).map(escapeRegExp).join("|");
  // After a name: "AI" glued or spaced ("ZhipuAI", "Google AI"), a possessive ("DeepSeek's V4"), then any
  // run of versions ("3.5", "v4", "4o", "9B") and edition words, bracketed or not ("(A4B)").
  const tail = String.raw`(?:${JOINT}AI(?![A-Za-z]))?(?:['\u2019]s(?![A-Za-z]))?(?:${TAIL_JOINT}(?:v?\d[A-Za-z0-9]*|(?:${tailWord})(?![A-Za-z]))\)?)*`;
  const named = String.raw`(?<![A-Za-z0-9])(?:${names.join("|")})${tail}(?![A-Za-z])`;
  if (sizes.size === 0) return new RegExp(named, "giu");
  const size = [...sizes].sort((a, b) => b.length - a.length).map((text) => escapeRegExp(text).replace(/b$/i, String.raw`\s?(?:b|billion)`)).join("|");
  const sized = String.raw`(?<![A-Za-z0-9.])(?:${size})[\s-]*(?:parameters?|params?|model)(?![A-Za-z])`;
  // A size of two digits or more is a name by itself in this catalog ("27B weights"). A one-digit one
  // is not: "9B" is also a pencil.
  const telling = [...sizes].filter((text) => /^\d{2,}b$/i.test(text)).map(escapeRegExp);
  const bare = telling.length === 0 ? "" : String.raw`|(?<![A-Za-z0-9.#])(?:${telling.join("|")})(?![A-Za-z0-9])`;
  return new RegExp(`${named}|${sized}${bare}`, "giu");
}

/**
 * Text with every model and maker name replaced by "???". Invisible and
 * control characters are dropped first ("Q\u200Bwen"). A name written in
 * compatibility forms (fullwidth "Ｑｗｅｎ") is found by folding what is
 * left after the plain pass, and only then is the folded text used: folding
 * also turns "™" into "TM", which text with no name in it should keep.
 */
export function redactText(text: string, redact: RegExp): string {
  const plain = stripInvisible(stripBadChars(text)).replace(redact, REDACTED_TEXT);
  const folded = plain.normalize("NFKC");
  // `search` ignores the pattern's `g` flag and where it last stopped.
  return folded !== plain && folded.search(redact) !== -1 ? folded.replace(redact, REDACTED_TEXT) : plain;
}
