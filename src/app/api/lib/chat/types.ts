import type { scanText } from "../quartzwall";

export const MAX_CHAT_REQUEST_BYTES = 12 * 1024 * 1024;
export const MAX_PROJECT_CONTEXT_CHARS = 2_000;
export const MAX_MEMORY_CONTEXT_ITEMS = 4;
export const MAX_MEMORY_CONTEXT_CHARS = 600;

/** Set of tools that go through the Action Passport approval flow. */
export const APP_LAUNCH_TOOLS = new Set(["open_application", "play_spotify", "open_youtube"]);

export type ChatFeatureMode = "auto" | "web" | "deep" | "thinking" | "council";

export type ProviderToolChoice = "auto" | "none";

export type ToolUseBlock = {
  id: string;
  name: string;
  input: Record<string, unknown>;
  extra_content?: Record<string, unknown>;
};

export type AppActionProposal = {
  id: string;
  appName: string;
  uriScheme: string;
  fallbackUrl: string;
  /** Optional context like song name or video title */
  detail?: string;
};

export type StreamEvent = {
  type?: string;
  index?: number;
  error?: string;
  text?: string;
  extra_content?: Record<string, unknown>;
  content_block?: {
    id?: string;
    name?: string;
    type?: string;
    extra_content?: Record<string, unknown>;
  };
  delta?: {
    partial_json?: string;
    stop_reason?: string;
    text?: string;
    type?: string;
    extra_content?: Record<string, unknown>;
  };
};

export type QuartzwallScanResult = ReturnType<typeof scanText>;

export type ToolRequestContext = {
  baseUrl: string;
  cookieHeader?: string;
  activeModel?: string;
  signal?: AbortSignal;
};
