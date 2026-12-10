/**
 * The model catalog. This is the only file in the repo that holds model IDs.
 *
 * The IDs were checked against GET /models on the Akamai Inference endpoint.
 * Do not rename them. To add a model, add an entry. To take a drawing model
 * out of the match pool, set `enabled: false`.
 */

export type ModelTier = "fast" | "balanced" | "heavy" | "embedding";
export type ModelCapability = "draw" | "vision" | "embedding";

/** Per-model request settings. Calibration (npm run calibrate) fills these in. */
export interface ModelRequestSettings {
  /** Completion budget for the draw call. Reasoning tokens count against it. */
  maxTokens?: number;
  /** Give up on this side if no token of any kind arrives in this window. */
  firstTokenTimeoutMs?: number;
  /** Merged into the request body, for example `reasoning_effort` or `chat_template_kwargs`. */
  extraBody?: Record<string, unknown>;
}

export interface AkamaiModel {
  id: string;
  name: string;
  provider: string;
  tier: ModelTier;
  capabilities: ModelCapability[];
  accentColor: string;
  /** Set only where the model name states it. The reveal card shows the tier otherwise. */
  parameterSize?: string;
  /** A drawing model with `enabled: false` is never picked for a match. */
  enabled: boolean;
  request?: ModelRequestSettings;
}

/** Turns off the reasoning phase on DeepSeek and Kimi chat templates. */
const NO_THINKING = { chat_template_kwargs: { thinking: false } };
/** Turns off the reasoning phase on GLM and Qwen chat templates. */
const NO_THINKING_QWEN_GLM = { chat_template_kwargs: { enable_thinking: false } };

export const AKAMAI_MODELS: readonly AkamaiModel[] = [
  // Fast / Flash tier
  { id: "deepseek-v4-flash-0731", name: "DeepSeek V4 Flash", provider: "DeepSeek", tier: "fast", capabilities: ["draw"], accentColor: "#3B82F6", enabled: true,
    request: { maxTokens: 3000, extraBody: NO_THINKING } },
  { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", provider: "DeepSeek", tier: "fast", capabilities: ["draw"], accentColor: "#60A5FA", enabled: true,
    request: { extraBody: NO_THINKING } },
  { id: "glm-5.3-flash", name: "GLM-5.3 Flash", provider: "Z.ai", tier: "fast", capabilities: ["draw"], accentColor: "#14B8A6", enabled: true,
    request: { extraBody: NO_THINKING_QWEN_GLM } },
  { id: "qwen3-5-9b", name: "Qwen 3.5 9B", provider: "Qwen", tier: "fast", capabilities: ["draw"], accentColor: "#A855F7", parameterSize: "9B", enabled: true,
    request: { maxTokens: 1550, extraBody: NO_THINKING_QWEN_GLM } },

  // Balanced / Multimodal tier
  { id: "gemma-4-26b-a4b-it", name: "Gemma 4 26B (A4B)", provider: "Google", tier: "balanced", capabilities: ["draw", "vision"], accentColor: "#00D1FF", parameterSize: "26B", enabled: true,
    request: { maxTokens: 1600 } },
  { id: "qwen3-8-27b", name: "Qwen 3.8 27B", provider: "Qwen", tier: "balanced", capabilities: ["draw"], accentColor: "#C084FC", parameterSize: "27B", enabled: true,
    request: { maxTokens: 900, extraBody: NO_THINKING_QWEN_GLM } },
  { id: "glm-5.3", name: "GLM-5.3", provider: "Z.ai", tier: "balanced", capabilities: ["draw"], accentColor: "#2DD4BF", enabled: true,
    request: { maxTokens: 3000, extraBody: NO_THINKING_QWEN_GLM } },

  // Heavy / Reasoning tier
  { id: "deepseek-v4-pro-0813", name: "DeepSeek V4 Pro", provider: "DeepSeek", tier: "heavy", capabilities: ["draw"], accentColor: "#2563EB", enabled: true,
    request: { maxTokens: 2600, extraBody: NO_THINKING } },
  { id: "gpt-oss-120b", name: "GPT-OSS 120B", provider: "OpenAI", tier: "heavy", capabilities: ["draw"], accentColor: "#10B981", parameterSize: "120B", enabled: true,
    request: { extraBody: { reasoning_effort: "low" } } },
  { id: "kimi-k3", name: "Kimi K3", provider: "Moonshot AI", tier: "heavy", capabilities: ["draw"], accentColor: "#F59E0B", enabled: true,
    request: { maxTokens: 2000, extraBody: NO_THINKING } },
  { id: "nvidia-nemotron-3-ultra", name: "Nemotron 3 Ultra", provider: "NVIDIA", tier: "heavy", capabilities: ["draw"], accentColor: "#76B900", enabled: true,
    request: { maxTokens: 5000 } },

  // Embeddings (semantic match scoring). Never draws.
  { id: "qwen3-embedding-8b", name: "Qwen 3 Embedding 8B", provider: "Qwen", tier: "embedding", capabilities: ["embedding"], accentColor: "#EC4899", parameterSize: "8B", enabled: true },
];

export const VISION_JUDGE_MODEL_ID = "gemma-4-26b-a4b-it";
export const EMBEDDING_SCORER_MODEL_ID = "qwen3-embedding-8b";

export const TIER_LABELS: Record<ModelTier, string> = {
  fast: "Fast",
  balanced: "Balanced",
  heavy: "Heavy",
  embedding: "Embedding",
};

export function getModel(id: string): AkamaiModel | undefined {
  return AKAMAI_MODELS.find((model) => model.id === id);
}

/** Every model that can be picked to draw: draw capability and enabled. */
export function drawModels(): AkamaiModel[] {
  return AKAMAI_MODELS.filter((model) => model.enabled && model.capabilities.includes("draw"));
}

/** Every model with draw capability, enabled or not. The leaderboard ranks these. */
export function rankedModels(): AkamaiModel[] {
  return AKAMAI_MODELS.filter((model) => model.capabilities.includes("draw"));
}
