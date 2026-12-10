import { describe, expect, it } from "vitest";
import {
  AKAMAI_MODELS,
  EMBEDDING_SCORER_MODEL_ID,
  VISION_JUDGE_MODEL_ID,
  drawModels,
  getModel,
  rankedModels,
} from "@config/models";

// The IDs verified against GET /models on 2026-11-24. They must not drift.
const EXPECTED_IDS = [
  "deepseek-v4-flash-0731",
  "deepseek-v4.1-flash",
  "glm-5.3-flash",
  "qwen3-5-9b",
  "gemma-4-26b-a4b-it",
  "qwen3-8-27b",
  "glm-5.3",
  "deepseek-v4-pro-0813",
  "gpt-oss-120b",
  "kimi-k3",
  "nvidia-nemotron-3-ultra",
  "qwen3-embedding-8b",
];

describe("model catalog", () => {
  it("holds exactly the 12 verified IDs, in order, with no duplicates", () => {
    expect(AKAMAI_MODELS.map((m) => m.id)).toEqual(EXPECTED_IDS);
    expect(new Set(AKAMAI_MODELS.map((m) => m.id)).size).toBe(12);
  });

  it("has 11 drawing models and ranks 11", () => {
    expect(drawModels()).toHaveLength(11);
    expect(rankedModels()).toHaveLength(11);
    expect(drawModels().map((m) => m.id)).not.toContain(EMBEDDING_SCORER_MODEL_ID);
  });

  it("uses gemma as the vision judge and qwen3-embedding-8b as the scorer", () => {
    expect(getModel(VISION_JUDGE_MODEL_ID)?.capabilities).toEqual(expect.arrayContaining(["draw", "vision"]));
    expect(getModel(EMBEDDING_SCORER_MODEL_ID)?.capabilities).toEqual(["embedding"]);
    expect(getModel(EMBEDDING_SCORER_MODEL_ID)?.tier).toBe("embedding");
  });

  it("sets parameterSize only where the model id states it", () => {
    for (const model of AKAMAI_MODELS) {
      if (model.parameterSize) {
        expect(model.id.toLowerCase()).toContain(model.parameterSize.toLowerCase());
      }
    }
    const sized = AKAMAI_MODELS.filter((m) => m.parameterSize && m.capabilities.includes("draw")).map((m) => m.parameterSize);
    expect(sized.sort()).toEqual(["120B", "26B", "27B", "9B"]);
  });

  it("gives every model a valid hex accent color and an enabled flag", () => {
    for (const model of AKAMAI_MODELS) {
      expect(model.accentColor).toMatch(/^#[0-9A-F]{6}$/i);
      expect(typeof model.enabled).toBe("boolean");
    }
  });

  it("drops disabled models from the draw pool", () => {
    const pool = drawModels();
    expect(pool.every((m) => m.enabled)).toBe(true);
  });
});
