export type ModelFeatureMode = "auto" | "web" | "deep" | "thinking" | "council";

const DEEP_RESEARCH_MODEL = "gemini-3.8-flash";
const DEEP_RESEARCH_CAPABLE_MODELS = new Set([
  "gemini-4-hydrogen",
  "gemini-3.8-flash",
]);

/**
 * Normal chat, web search, and reasoning summaries preserve the user's
 * selected model. Deep research preserves capable multimodal/thinking models
 * (such as gemini-4-hydrogen) and otherwise routes to its specialist model.
 */
export function resolveModelForFeatureMode(
  selectedModel: string,
  featureMode: ModelFeatureMode
): string {
  if (featureMode === "deep" && !DEEP_RESEARCH_CAPABLE_MODELS.has(selectedModel)) {
    return DEEP_RESEARCH_MODEL;
  }
  return selectedModel;
}
