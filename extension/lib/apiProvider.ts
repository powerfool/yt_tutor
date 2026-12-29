// AI provider configuration — shared by the background workers and the sidebar.
//
// Exactly one provider is active at a time. `aiProvider` in chrome.storage.local
// decides which key is sent with a request; the other provider's key may stay
// stored so switching back doesn't mean pasting it again, but it is never used.
//
// Both extension/background.ts and extension-firefox/background.ts import from
// this file (extension-firefox/lib is a symlink to extension/lib).

export type ApiProvider = "anthropic" | "openrouter";

export const PROVIDERS: ApiProvider[] = ["anthropic", "openrouter"];

export const DEFAULT_PROVIDER: ApiProvider = "anthropic";

export const PROVIDER_LABELS: Record<ApiProvider, string> = {
  anthropic: "Anthropic",
  openrouter: "OpenRouter",
};

// Storage keys — one per provider, so switching never overwrites the other key.
export const KEY_STORAGE: Record<ApiProvider, string> = {
  anthropic: "anthropicApiKey",
  openrouter: "openrouterApiKey",
};

// Anthropic model is fixed by the app; OpenRouter's is user-selectable.
export const ANTHROPIC_MODEL = "claude-sonnet-4-6";
export const DEFAULT_OPENROUTER_MODEL = "anthropic/claude-sonnet-5.6";

// Datalist suggestions only — any OpenRouter model ID is accepted.
export const OPENROUTER_MODEL_SUGGESTIONS = [
  "anthropic/claude-sonnet-5.6",
  "anthropic/claude-haiku-5.5",
  "openai/gpt-6.2-sol",
  "google/gemini-4-hydrogen",
  "x-ai/grok-4.7",
  "deepseek/deepseek-v4.1-flash",
];

export type ProviderSettings = {
  provider: ApiProvider;
  apiKey: string | undefined;
  /** Key stored for the inactive provider (informational only). */
  inactiveKey: string | undefined;
  openrouterModel: string;
};

/**
 * Extract a JSON array of strings from a model's reply.
 *
 * Models don't always honour "return ONLY a JSON array": many wrap it in prose,
 * and reasoning models (several OpenRouter models have reasoning on by default)
 * put the array inside a fenced block after a "thinking" preamble. So: prefer a
 * fenced ```json block, then any fenced block, then the outermost [...] span.
 */
export function parseSuggestionList(raw: string): string[] {
  const candidates: string[] = [];

  const fenced = /```(?:json)?\s*([\s\S]*?)```/gi;
  for (const match of raw.matchAll(fenced)) candidates.push(match[1]);
  candidates.push(raw);

  for (const candidate of candidates) {
    const start = candidate.indexOf("[");
    const end = candidate.lastIndexOf("]");
    if (start === -1 || end <= start) continue;
    try {
      const parsed = JSON.parse(candidate.slice(start, end + 1));
      if (Array.isArray(parsed)) {
        const strings = parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
        if (strings.length > 0) return strings.map((s) => s.trim()).slice(0, 4);
      }
    } catch {
      // try the next candidate
    }
  }
  return [];
}

export function normalizeProvider(value: unknown): ApiProvider {
  return value === "openrouter" ? "openrouter" : DEFAULT_PROVIDER;
}

function asKey(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

// Callback form on purpose: the promise form of chrome.storage is not available
// on every `chrome.*` namespace (Firefox sidebar) this file runs in.
export function loadProviderSettings(): Promise<ProviderSettings> {
  return new Promise((resolve) => {
    chrome.storage.local.get(
      ["aiProvider", KEY_STORAGE.anthropic, KEY_STORAGE.openrouter, "openrouterModel"],
      (result) => {
        const provider = normalizeProvider(result.aiProvider);
        const anthropicKey = asKey(result[KEY_STORAGE.anthropic]);
        const openrouterKey = asKey(result[KEY_STORAGE.openrouter]);
        resolve({
          provider,
          apiKey: provider === "openrouter" ? openrouterKey : anthropicKey,
          inactiveKey: provider === "openrouter" ? anthropicKey : openrouterKey,
          openrouterModel: asKey(result.openrouterModel) ?? DEFAULT_OPENROUTER_MODEL,
        });
      }
    );
  });
}
