// Firefox-specific background worker.
// Differs from extension/background.ts in THREE places only:
//   1. chrome.sidePanel.setPanelBehavior() calls are removed
//   2. action.onClicked listener added — toggles the sidebar (Firefox requires explicit handler)
//   3. OPEN_SIDEBAR handler uses browser.sidebarAction.toggle() instead of chrome.sidePanel.open()
// Requires Firefox 128+ (world: "MAIN" in scripting.executeScript added in Firefox 128).
// When changing shared logic, apply to both extension/background.ts and this file.

import { DEFAULT_PROMPTS, type PromptKey } from "./lib/promptDefaults";
import {
  ANTHROPIC_MODEL,
  loadProviderSettings,
  parseSuggestionList,
  type ApiProvider,
  type ProviderSettings,
} from "./lib/apiProvider";

console.log("[background] service worker started");

type TranscriptSegment = { offset: number; text: string; duration?: number };

type PageMode = "youtube" | "webpage" | "none";

type WebpageContext = {
  url: string;
  title: string;
  markdownContent: string | null;
};

type AppState = {
  videoId: string | null;
  videoTitle: string | null;
  transcript: TranscriptSegment[] | null;
  hasTranscript: boolean;
  isYoutube: boolean;
  mode: PageMode;
  webpageContext: WebpageContext | null;
  pendingPrefill: string | null; // text to prefill when sidebar next opens
};

type HistoryMessage = { role: "user" | "assistant"; content: string };

// Custom prompt overrides — loaded from storage and kept in sync via onChanged
let customPrompts: Partial<Record<PromptKey, string>> = {};

function p(key: PromptKey): string {
  return customPrompts[key] ?? DEFAULT_PROMPTS[key];
}

// In-memory state (service worker may restart; critical state is backed by storage)
let currentState: AppState = {
  videoId: null,
  videoTitle: null,
  transcript: null,
  hasTranscript: false,
  isYoutube: false,
  mode: "none",
  webpageContext: null,
  pendingPrefill: null,
};

// Per-tab extraction sequence counter. Incremented each time extractFromTab
// starts for a given tab. Results from superseded extractions (e.g. rapid
// navigation A→B where A's fetch finishes after B's) are discarded.
const extractionSeq = new Map<number, number>();

// ── Helpers ──────────────────────────────────────────────────────────────────

function formatMs(ms: number): string {
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

function formatSec(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (h > 0) return `${h}:${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseJson3Transcript(data: any): TranscriptSegment[] {
  const events = data?.events ?? [];
  const segments: TranscriptSegment[] = [];
  for (const event of events) {
    if (!event.segs) continue;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const text = event.segs.map((s: any) => s.utf8 ?? "").join("").trim();
    if (text && text !== "\n") {
      segments.push({ offset: event.tStartMs ?? 0, text });
    }
  }
  return segments;
}

function buildSystemBlocks(
  transcript: TranscriptSegment[] | null,
  videoTitle: string | null,
  videoOnly: boolean,
  currentTimeSec: number
) {
  let block1: string;
  if (transcript && transcript.length > 0) {
    const transcriptText = transcript
      .map((s) => `${formatMs(s.offset)} ${s.text}`)
      .join("\n");
    block1 =
      `${p("system")}\n` +
      `The video is titled: "${videoTitle ?? "Unknown"}"\n\n` +
      `FULL TRANSCRIPT:\n${transcriptText}`;
  } else if (videoTitle) {
    block1 =
      `${p("system")}\n` +
      `The video is titled: "${videoTitle}"\n` +
      `(No transcript available for this video.)`;
  } else {
    block1 = p("system");
  }

  const timeStr = formatSec(currentTimeSec ?? 0);
  const block2 = `The learner is currently at ${timeStr}.\n${videoOnly ? p("videoOnly") : p("general")}`;

  return [
    { type: "text", text: block1, cache_control: { type: "ephemeral" } },
    { type: "text", text: block2 },
  ];
}

function buildWebpageSystemBlocks(context: WebpageContext, pageOnly: boolean) {
  const contentSection = context.markdownContent
    ? `\n\nPAGE CONTENT:\n${context.markdownContent}`
    : "\n\n(No content could be extracted from this page.)";

  const block1 =
    `${p("webpageSystem")}\n` +
    `Page title: "${context.title}"\n` +
    `URL: ${context.url}` +
    contentSection;

  const block2 = pageOnly ? p("webpagePageOnly") : p("webpageGeneral");

  return [
    { type: "text", text: block1, cache_control: { type: "ephemeral" } },
    { type: "text", text: block2 },
  ];
}

// ── Lazy content extraction helper ───────────────────────────────────────────

async function ensureWebpageContent(ctx: WebpageContext): Promise<WebpageContext> {
  if (ctx.markdownContent !== null) return ctx;
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tabId = tabs[0]?.id;
    if (tabId) {
      const result = await chrome.tabs.sendMessage(tabId, { type: "EXTRACT_PAGE_CONTENT" });
      const markdownContent = result?.markdownContent ?? null;
      const updated = { ...ctx, markdownContent };
      // Cache in-memory (never persisted — always fresh on re-visit)
      currentState.webpageContext = updated;
      return updated;
    }
  } catch { /* tab may not be available */ }
  return ctx;
}

// ── Provider plumbing ────────────────────────────────────────────────────────
// Anthropic and OpenRouter differ in request shape, error shape and streaming
// event shape, so all three are funnelled through the helpers below. Callers stay
// provider-agnostic and never touch either API's specifics directly.

type SystemBlock = { type: string; text: string; cache_control?: { type: string } };

type ApiRequest = { url: string; headers: Record<string, string>; body: string; model: string };

function buildChatRequest(
  settings: ProviderSettings,
  systemBlocks: SystemBlock[],
  history: HistoryMessage[],
  message: string,
  maxTokens: number,
  stream: boolean
): ApiRequest {
  const apiKey = settings.apiKey ?? "";

  if (settings.provider === "openrouter") {
    return {
      url: "https://openrouter.ai/api/v1/chat/completions",
      model: settings.openrouterModel,
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: settings.openrouterModel,
        max_tokens: maxTokens,
        stream,
        // Reasoning models (several OpenRouter models reason by default) would burn
        // the whole token budget thinking and return empty content — ask for "none"
        // when the request is meant to be short and structured.
        ...(maxTokens <= 300 ? { reasoning: { effort: "none" } } : {}),
        // Anthropic takes cacheable system blocks; OpenRouter takes one system message
        messages: [
          { role: "system", content: systemBlocks.map((b) => b.text).join("\n\n") },
          ...history,
          { role: "user", content: message },
        ],
      }),
    };
  }

  return {
    url: "https://api.anthropic.com/v1/messages",
    model: ANTHROPIC_MODEL,
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "prompt-caching-2024-07-31",
      "anthropic-dangerous-direct-browser-access": "true",
    },
    body: JSON.stringify({
      model: ANTHROPIC_MODEL,
      max_tokens: maxTokens,
      stream,
      system: systemBlocks,
      messages: [...history, { role: "user", content: message }],
    }),
  };
}

// Turns a failed response into a message the user can act on.
async function describeApiError(provider: ApiProvider, response: Response): Promise<string> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data = await response.json().catch(() => ({} as any));
  const errMsg: string = (data as { error?: { message?: string } })?.error?.message ?? `HTTP ${response.status}`;
  console.log(`[api] ${provider} error status=${response.status} message="${errMsg}"`);

  if (provider === "openrouter") {
    if (response.status === 401 || response.status === 403) return "Invalid OpenRouter API key. Check your key in Settings.";
    if (response.status === 402) return "OpenRouter credits exhausted. Top up your OpenRouter account.";
    if (response.status === 404) return `OpenRouter: model not found (${errMsg}). Check the model ID in Settings.`;
    if (response.status === 429) return "Rate limited. Please wait a moment.";
    if (response.status >= 500) return `OpenRouter is having trouble (${response.status}). Try again soon.`;
    return `OpenRouter error ${response.status}: ${errMsg}`;
  }

  if (response.status === 401 && !errMsg.toLowerCase().includes("cors") && !errMsg.toLowerCase().includes("browser")) {
    return "Invalid API key. Check your key in Settings.";
  }
  if (response.status === 402 || (response.status === 400 && errMsg.toLowerCase().includes("credit"))) {
    return "Credit balance too low. Top up your Anthropic account.";
  }
  if (response.status === 429) return "Rate limited. Please wait a moment.";
  if (response.status === 529) return "Anthropic API overloaded. Try again soon.";
  return `API error ${response.status}: ${errMsg}`;
}

// What one parsed SSE event means, in provider-neutral terms.
type StreamEvent = { text?: string; truncated?: boolean; error?: string };
type StreamResult = { chars: number; truncated: boolean; error: string | null };

function parseAnthropicEvent(event: unknown): StreamEvent | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const e = event as any;
  if (e?.type === "content_block_delta" && e.delta?.type === "text_delta") return { text: e.delta.text };
  if (e?.type === "message_delta" && e.delta?.stop_reason === "max_tokens") return { truncated: true };
  if (e?.type === "error") return { error: e.error?.message ?? "API error" };
  return null;
}

function parseOpenRouterEvent(event: unknown): StreamEvent | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const choice = (event as any)?.choices?.[0];
  if (!choice) return null;
  if (choice.error) return { error: choice.error.message ?? "OpenRouter error" };
  if (typeof choice.delta?.content === "string" && choice.delta.content) return { text: choice.delta.content };
  if (choice.finish_reason === "length") return { truncated: true };
  return null;
}

function parseStreamEvent(provider: ApiProvider) {
  return provider === "openrouter" ? parseOpenRouterEvent : parseAnthropicEvent;
}

async function readSseStream(
  body: ReadableStream<Uint8Array>,
  parseEvent: (event: unknown) => StreamEvent | null,
  onText: (text: string) => void
): Promise<StreamResult> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let chars = 0;
  let truncated = false;
  let error: string | null = null;

  function handleEvent(raw: string) {
    if (raw === "[DONE]") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return; // malformed SSE line — skip
    }
    const event = parseEvent(parsed);
    if (!event) return;
    if (event.text) {
      chars += event.text.length;
      onText(event.text);
    }
    if (event.truncated) truncated = true;
    if (event.error) error = event.error;
  }

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      buffer += decoder.decode(); // flush any bytes held for multi-byte UTF-8
      break;
    }
    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      // Non-data lines are skipped — OpenRouter sends ": PROCESSING" keep-alive comments
      if (!line.startsWith("data: ")) continue;
      handleEvent(line.slice(6).trim());
    }
  }

  // The last event may arrive without a trailing newline
  const tail = buffer.trim();
  if (tail.startsWith("data: ")) handleEvent(tail.slice(6).trim());

  return { chars, truncated, error };
}

// ── Chat streaming ───────────────────────────────────────────────────────────

async function handleChat(payload: {
  message: string;
  history: HistoryMessage[];
  videoOnly: boolean;
  videoId: string | null;
  currentTimeSec: number;
  streamId: string;
  mode?: PageMode;
  webpageContext?: WebpageContext | null;
}) {
  const {
    message, history, videoOnly, videoId, currentTimeSec, streamId,
    mode = "youtube", webpageContext,
  } = payload;

  const settings = await loadProviderSettings();
  const apiKey = settings.apiKey;

  console.log(`[chat] START streamId=${streamId} provider=${settings.provider} mode=${mode} videoId=${videoId} history=${history.length}msgs videoOnly=${videoOnly}`);

  console.log(`[chat] API key (${settings.provider}): ${apiKey ? "present" : "missing"}`);

  if (!apiKey) {
    chrome.runtime.sendMessage({
      type: "CHAT_ERROR",
      streamId,
      error: "no_api_key",
    }).catch(() => {});
    return;
  }

  // Build system blocks based on mode
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let systemBlocks: any[];

  if (mode === "webpage") {
    let ctx = webpageContext ?? currentState.webpageContext;
    if (ctx) {
      ctx = await ensureWebpageContent(ctx);
      systemBlocks = buildWebpageSystemBlocks(ctx, videoOnly);
    } else {
      systemBlocks = [{ type: "text", text: p("webpageSystem") }];
    }
  } else {
    // YouTube mode — use stored transcript
    let transcript: TranscriptSegment[] | null = null;
    let videoTitle: string | null = null;

    if (videoId) {
      const key = `transcript_${videoId}`;
      const titleKey = `title_${videoId}`;
      const stored2 = await chrome.storage.local.get([key, titleKey]);
      const raw = stored2[key];
      transcript = raw ? (raw as TranscriptSegment[]) : null;
      videoTitle = stored2[titleKey] as string | null ?? null;
    }

    console.log(`[chat] transcript: ${transcript ? `${transcript.length} segments (loaded from storage)` : "none"}`);
    systemBlocks = buildSystemBlocks(transcript, videoTitle, videoOnly, currentTimeSec);
  }

  try {
    const request = buildChatRequest(settings, systemBlocks, history, message, 8192, true);
    console.log(`[chat] calling ${settings.provider} (${request.model})...`);
    const response = await fetch(request.url, {
      method: "POST",
      headers: request.headers,
      body: request.body,
    });

    console.log(`[chat] response status: ${response.status}`);

    if (!response.ok) {
      const userError = await describeApiError(settings.provider, response);
      console.log(`[chat] ERROR streamId=${streamId} status=${response.status} → "${userError}"`);
      chrome.runtime.sendMessage({ type: "CHAT_ERROR", streamId, error: userError }).catch(() => {});
      return;
    }

    let firstChunkLogged = false;
    const result = await readSseStream(response.body!, parseStreamEvent(settings.provider), (chunk) => {
      if (!firstChunkLogged) {
        console.log(`[chat] streaming... streamId=${streamId}`);
        firstChunkLogged = true;
      }
      chrome.runtime.sendMessage({
        type: "CHAT_CHUNK",
        streamId,
        chunk,
      }).catch(() => {});
    });

    if (result.error) {
      console.log(`[chat] ERROR streamId=${streamId} → "${result.error}"`);
      chrome.runtime.sendMessage({ type: "CHAT_ERROR", streamId, error: result.error }).catch(() => {});
      return;
    }

    if (result.truncated) {
      chrome.runtime.sendMessage({
        type: "CHAT_CHUNK",
        streamId,
        chunk: "\n\n_(Response was cut off — ask me to continue.)_",
      }).catch(() => {});
    }

    console.log(`[chat] DONE streamId=${streamId} totalChars=${result.chars}`);
    chrome.runtime.sendMessage({ type: "CHAT_DONE", streamId }).catch(() => {});
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : "Network error";
    console.log(`[chat] ERROR streamId=${streamId} → "${errMsg}"`);
    chrome.runtime.sendMessage({
      type: "CHAT_ERROR",
      streamId,
      error: errMsg,
    }).catch(() => {});
  }
}

// ── Suggestions ──────────────────────────────────────────────────────────────

async function handleSuggest(payload: {
  videoId: string | null;
  history: HistoryMessage[];
  requestId: string;
  mode?: PageMode;
  webpageContext?: WebpageContext | null;
}) {
  const { videoId, history, requestId, mode = "youtube", webpageContext } = payload;

  const hasPrior = history.filter((m) => m.role === "user" || m.role === "assistant").length > 0;

  const settings = await loadProviderSettings();
  const apiKey = settings.apiKey;

  console.log(`[suggest] START requestId=${requestId} provider=${settings.provider} mode=${mode} videoId=${videoId} history=${history.length}msgs hasPrior=${hasPrior}`);

  console.log(`[suggest] API key (${settings.provider}): ${apiKey ? "present" : "missing"}`);

  if (!apiKey) {
    const defaults = mode === "webpage"
      ? ["What is this page about?", "Summarize the key points.", "What are the main takeaways?", "What questions does this raise?"]
      : ["What is this video about?", "Summarize the key points.", "What are the main takeaways?", "Explain the core concepts."];
    chrome.runtime.sendMessage({ type: "SUGGEST_RESULT", requestId, suggestions: defaults }).catch(() => {});
    return;
  }

  const historyMessages = history.filter((m) => m.role === "user" || m.role === "assistant");
  const historyContext = hasPrior
    ? `\n\nConversation so far:\n${historyMessages.map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`).join("\n")}`
    : "";

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let systemBlock: any;
  let userPrompt: string;

  if (mode === "webpage") {
    let ctx = webpageContext ?? currentState.webpageContext;
    if (ctx) {
      ctx = await ensureWebpageContent(ctx);
      const contentSection = ctx.markdownContent
        ? `\n\nPAGE CONTENT:\n${ctx.markdownContent}`
        : "\n\n(No content could be extracted from this page.)";
      systemBlock = {
        type: "text",
        text: `${p("webpageSystem")}\nPage title: "${ctx.title}"\nURL: ${ctx.url}${contentSection}`,
        cache_control: { type: "ephemeral" },
      };
    } else {
      systemBlock = { type: "text", text: p("webpageSystem"), cache_control: { type: "ephemeral" } };
    }
    userPrompt = hasPrior
      ? p("webpageSuggestHistory") + historyContext
      : p("webpageSuggestFresh");
  } else {
    // YouTube mode
    let transcript: TranscriptSegment[] | null = null;
    let videoTitle: string | null = null;

    if (videoId) {
      const key = `transcript_${videoId}`;
      const titleKey = `title_${videoId}`;
      const stored2 = await chrome.storage.local.get([key, titleKey]);
      const raw = stored2[key];
      transcript = raw ? (raw as TranscriptSegment[]) : null;
      videoTitle = stored2[titleKey] as string | null ?? null;
    }

    let block1: string;
    if (transcript && transcript.length > 0) {
      const transcriptText = transcript.map((s) => `${formatMs(s.offset)} ${s.text}`).join("\n");
      block1 = `${p("system")}\nVideo title: "${videoTitle ?? "Unknown"}"\n\nFULL TRANSCRIPT:\n${transcriptText}`;
    } else if (videoTitle) {
      block1 = `${p("system")}\nVideo title: "${videoTitle}"\n(No transcript available.)`;
    } else {
      block1 = p("system");
    }
    systemBlock = { type: "text", text: block1, cache_control: { type: "ephemeral" } };
    userPrompt = hasPrior
      ? p("suggestHistory") + historyContext
      : p("suggestFresh");
  }

  try {
    const request = buildChatRequest(settings, [systemBlock], [], userPrompt, 300, false);
    console.log(`[suggest] calling ${settings.provider} (${request.model})...`);
    const response = await fetch(request.url, {
      method: "POST",
      headers: request.headers,
      body: request.body,
    });

    console.log(`[suggest] response status: ${response.status}`);

    if (!response.ok) throw new Error(await describeApiError(settings.provider, response));

    const data = await response.json();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const raw = settings.provider === "openrouter"
      ? ((data as any).choices?.[0]?.message?.content ?? "[]")
      : ((data as any).content?.[0]?.type === "text" ? (data as any).content[0].text : "[]");
    // Robust to prose/fenced/reasoning-prefixed replies — see parseSuggestionList
    const suggestions = parseSuggestionList(raw);
    const trimmed = suggestions.slice(0, 4);
    while (trimmed.length < 4) trimmed.push("Tell me more about this topic.");
    console.log(`[suggest] DONE requestId=${requestId} suggestions=${trimmed.length}${suggestions.length === 0 ? " (model returned no parsable array → filled with defaults)" : ""}`);
    chrome.runtime.sendMessage({ type: "SUGGEST_RESULT", requestId, suggestions: trimmed }).catch(() => {});
  } catch (err) {
    console.log(`[suggest] ERROR requestId=${requestId} → fallback suggestions used (${err instanceof Error ? err.message : err})`);
    const fallback = mode === "webpage"
      ? ["What is this page about?", "Summarize the key points.", "What are the main takeaways?", "What questions does this raise?"]
      : ["What is this video about?", "Summarize the key points.", "What are the main takeaways?", "Explain the core concepts."];
    chrome.runtime.sendMessage({ type: "SUGGEST_RESULT", requestId, suggestions: fallback }).catch(() => {});
  }
}

// ── Restore state on service worker restart ──────────────────────────────────

async function restoreState() {
  const stored = await chrome.storage.local.get([
    "currentVideoId", "currentVideoTitle", "currentHasTranscript",
    "currentMode", "currentWebpageUrl", "currentWebpageTitle",
    "customPrompts",
  ]);
  customPrompts = (stored.customPrompts as Partial<Record<PromptKey, string>>) ?? {};
  const videoId = stored.currentVideoId as string | null ?? null;
  const mode = (stored.currentMode as PageMode | undefined) ?? (videoId ? "youtube" : "none");

  if (mode === "youtube" && videoId) {
    const transcriptKey = `transcript_${videoId}`;
    const stored2 = await chrome.storage.local.get(transcriptKey);
    const transcript = stored2[transcriptKey] as TranscriptSegment[] | null ?? null;
    currentState = {
      videoId,
      videoTitle: stored.currentVideoTitle as string | null ?? null,
      transcript,
      hasTranscript: stored.currentHasTranscript as boolean ?? false,
      isYoutube: true,
      mode: "youtube",
      webpageContext: null,
      pendingPrefill: null,
    };
    console.log(`[restoreState] youtube videoId=${videoId} hasTranscript=${currentState.hasTranscript} segments=${transcript?.length ?? 0}`);
  } else if (mode === "webpage") {
    const url = stored.currentWebpageUrl as string | null ?? null;
    const title = stored.currentWebpageTitle as string | null ?? "";
    currentState = {
      videoId: null,
      videoTitle: null,
      transcript: null,
      hasTranscript: false,
      isYoutube: false,
      mode: "webpage",
      webpageContext: url ? { url, title, markdownContent: null } : null,
      pendingPrefill: null,
    };
    console.log(`[restoreState] webpage url=${url}`);
  } else {
    console.log("[restoreState] nothing in storage");
  }
}

// Awaitable so GET_STATE can wait for restore before responding
const restorePromise = restoreState();

// Keep customPrompts in sync when the user saves from SettingsPanel
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.customPrompts) {
    customPrompts = (changes.customPrompts.newValue as Partial<Record<PromptKey, string>>) ?? {};
  }
});

// ── Direct tab extraction (handles already-open tabs / fresh install) ─────────

// Parse transcript text — handles both json3 and XML formats returned by YouTube
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseTranscriptText(rawText: string): TranscriptSegment[] {
  if (rawText.length < 10) return [];
  if (rawText.trimStart().startsWith("{")) {
    // json3 format
    return parseJson3Transcript(JSON.parse(rawText));
  }
  // XML format (some tracks return XML even with fmt=json3)
  const segments: TranscriptSegment[] = [];
  for (const m of rawText.matchAll(/<text\s+start="([\d.]+)"\s+dur="([\d.]+)"[^>]*>([\s\S]*?)<\/text>/g)) {
    const text = m[3]
      .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/<[^>]+>/g, "").trim();
    if (text) segments.push({ text, offset: Math.round(parseFloat(m[1]) * 1000), duration: Math.round(parseFloat(m[2]) * 1000) });
  }
  return segments;
}

function broadcastVideoState(videoId: string, videoTitle: string, transcript: TranscriptSegment[] | null, hasTranscript: boolean) {
  console.log(`[broadcastVideoState] videoId=${videoId} title="${videoTitle}" hasTranscript=${hasTranscript} segments=${transcript?.length ?? 0}`);
  currentState = { videoId, videoTitle, transcript, hasTranscript, isYoutube: true, mode: "youtube", webpageContext: null, pendingPrefill: null };
  const payload: Record<string, unknown> = {
    currentVideoId: videoId,
    currentVideoTitle: videoTitle,
    currentHasTranscript: hasTranscript,
    currentMode: "youtube",
  };
  if (transcript && hasTranscript) {
    payload[`transcript_${videoId}`] = transcript;
    payload[`title_${videoId}`] = videoTitle;
  }
  chrome.storage.local.set(payload);
  chrome.runtime.sendMessage({ type: "VIDEO_STATE", videoId, videoTitle, hasTranscript }).catch(() => {});
}

// Extract transcript for a tab. All fetching happens inside MAIN world so that
// YouTube session cookies are automatically included (same-origin requests).
async function extractFromTab(tabId: number) {
  const seq = (extractionSeq.get(tabId) ?? 0) + 1;
  extractionSeq.set(tabId, seq);

  let videoId: string | null = null;
  let videoTitle = "Unknown Video";
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.url) {
      const u = new URL(tab.url);
      videoId = u.searchParams.get("v") ??
        (u.pathname.startsWith("/shorts/") ? u.pathname.split("/")[2] || null : null);
    }
    if (tab.title) videoTitle = tab.title.replace(/ [-–] YouTube$/, "").trim() || "Unknown Video";
  } catch { return; }
  if (!videoId) return;

  console.log(`[extractFromTab] START tabId=${tabId} seq=${seq} videoId=${videoId}`);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const results = await chrome.scripting.executeScript<[string], any>({
    target: { tabId },
    world: "MAIN",
    func: async (vid: string) => {
      type DebugEntry = { strategy: string; tried: boolean; success: boolean; len: number };
      const debug: DebugEntry[] = [];

      // Helper: fetch a caption URL and return the text (handles empty/error)
      async function fetchCaption(url: string): Promise<string> {
        try {
          const r = await fetch(url, { credentials: "include" });
          return r.ok ? await r.text() : "";
        } catch { return ""; }
      }

      // Helper: pick best English caption track from a tracks array
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      function pickTrack(tracks: any[]): any {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return tracks.find((t: any) => t.languageCode === "en") ??
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          tracks.find((t: any) => t.languageCode?.startsWith("en")) ??
          tracks[0] ?? null;
      }

      // Extract video title from the player — more reliable than the tab title,
      // which can lag behind on SPA navigation when the service worker runs early.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let extractedTitle: string | null = null;
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const player = document.getElementById("movie_player") as any;
        if (player?.getPlayerResponse) {
          const r = player.getPlayerResponse();
          if (r?.videoDetails?.videoId === vid) {
            extractedTitle = r.videoDetails.title ?? null;
          }
        }
      } catch { /* ignore */ }
      if (!extractedTitle) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const ipr = (window as any).ytInitialPlayerResponse;
        if (ipr?.videoDetails?.videoId === vid) {
          extractedTitle = ipr.videoDetails.title ?? null;
        }
      }

      // Strategy 1: public unsigned timedtext URL — works for most videos without
      // signed parameters, fetched in MAIN world so session cookies are included.
      for (const kind of ["", "asr"]) {
        const stratName = `timedtext_${kind || "manual"}`;
        const u = new URL("https://www.youtube.com/api/timedtext");
        u.searchParams.set("v", vid);
        u.searchParams.set("lang", "en");
        u.searchParams.set("fmt", "json3");
        if (kind) u.searchParams.set("kind", kind);
        const text = await fetchCaption(u.toString());
        debug.push({ strategy: stratName, tried: true, success: text.length > 10, len: text.length });
        if (text.length > 10) return { text, source: stratName, debug, title: extractedTitle };
      }

      // Strategy 2: signed baseUrl from live player element (post-SPA-nav safe)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const player = document.getElementById("movie_player") as any;
      if (player?.getPlayerResponse) {
        try {
          const r = player.getPlayerResponse();
          if (r?.videoDetails?.videoId === vid) {
            const tracks = r?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
            const track = pickTrack(tracks);
            if (track?.baseUrl) {
              const u = new URL(track.baseUrl);
              u.searchParams.set("fmt", "json3");
              const text = await fetchCaption(u.toString());
              debug.push({ strategy: "player_element", tried: true, success: text.length > 10, len: text.length });
              if (text.length > 10) return { text, source: "player_element", debug, title: extractedTitle };
              // Also try raw URL without fmt override
              const text2 = await fetchCaption(track.baseUrl);
              debug.push({ strategy: "player_element_raw", tried: true, success: text2.length > 10, len: text2.length });
              if (text2.length > 10) return { text: text2, source: "player_element_raw", debug, title: extractedTitle };
            } else {
              debug.push({ strategy: "player_element", tried: true, success: false, len: 0 });
            }
          } else {
            debug.push({ strategy: "player_element", tried: true, success: false, len: 0 });
          }
        } catch {
          debug.push({ strategy: "player_element", tried: true, success: false, len: 0 });
        }
      }

      // Strategy 3: signed baseUrl from ytInitialPlayerResponse (page load only)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const ipr = (window as any).ytInitialPlayerResponse;
      if (ipr?.videoDetails?.videoId === vid) {
        const tracks = ipr?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
        const track = pickTrack(tracks);
        if (track?.baseUrl) {
          const u = new URL(track.baseUrl);
          u.searchParams.set("fmt", "json3");
          const text = await fetchCaption(u.toString());
          debug.push({ strategy: "ipr", tried: true, success: text.length > 10, len: text.length });
          if (text.length > 10) return { text, source: "ipr", debug, title: extractedTitle };
        } else {
          debug.push({ strategy: "ipr", tried: true, success: false, len: 0 });
        }
      }

      // Strategy 4: Innertube /youtubei/v1/player (same-origin POST with cookies)
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const ytcfg = (window as any).ytcfg;
        const apiKey = ytcfg?.get?.("INNERTUBE_API_KEY");
        const clientVersion = ytcfg?.get?.("INNERTUBE_CLIENT_VERSION") || "2.20240101.00.00";
        const sts = ytcfg?.get?.("STS");
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const body: any = {
          context: { client: { clientName: "WEB", clientVersion, hl: "en" } },
          videoId: vid,
        };
        if (sts) body.playbackContext = { contentPlaybackContext: { signatureTimestamp: sts, html5Preference: "HTML5_PREF_WANTS" } };
        const res = await fetch(`/youtubei/v1/player${apiKey ? `?key=${apiKey}` : ""}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify(body),
        });
        if (res.ok) {
          const data = await res.json();
          if (data?.videoDetails?.videoId === vid) {
            const tracks = data?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
            const track = pickTrack(tracks);
            if (track?.baseUrl) {
              const u = new URL(track.baseUrl);
              u.searchParams.set("fmt", "json3");
              const text = await fetchCaption(u.toString());
              debug.push({ strategy: "innertube", tried: true, success: text.length > 10, len: text.length });
              if (text.length > 10) return { text, source: "innertube", debug, title: extractedTitle };
            } else {
              debug.push({ strategy: "innertube", tried: true, success: false, len: 0 });
            }
          } else {
            debug.push({ strategy: "innertube", tried: true, success: false, len: 0 });
          }
        } else {
          debug.push({ strategy: "innertube", tried: true, success: false, len: 0 });
        }
      } catch {
        debug.push({ strategy: "innertube", tried: true, success: false, len: 0 });
      }

      return { text: "", source: "none", debug, title: extractedTitle };
    },
    args: [videoId],
  });

  if (extractionSeq.get(tabId) !== seq) {
    console.log(`[extractFromTab] STALE seq=${seq} (current=${extractionSeq.get(tabId)}), discarding ${videoId}`);
    return;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const r = results?.[0]?.result as any;

  // Prefer the title extracted from the player in MAIN world — it's always up-to-date
  // after SPA navigation. Fall back to the tab title captured at function start.
  if (r?.title) {
    videoTitle = r.title;
    console.log(`[extractFromTab] title from player: "${videoTitle}"`);
  }

  // Log per-strategy debug info from the injected script
  if (r?.debug) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const d of r.debug as any[]) {
      console.log(`[extractFromTab] strategy=${d.strategy} success=${d.success} len=${d.len}`);
    }
  }

  if (r?.text?.length > 10) {
    const segments = parseTranscriptText(r.text);
    console.log(`[extractFromTab] DONE videoId=${videoId} source=${r.source} segments=${segments.length}`);
    broadcastVideoState(videoId, videoTitle, segments.length > 0 ? segments : null, segments.length > 0);
  } else {
    console.log(`[extractFromTab] NO TRANSCRIPT videoId=${videoId} (source=${r?.source ?? "none"})`);
    broadcastVideoState(videoId, videoTitle, null, false);
  }
}

// ── Setup ────────────────────────────────────────────────────────────────────

// Firefox: action button click toggles the sidebar.
// Chrome uses setPanelBehavior({ openPanelOnActionClick: true }) for this; Firefox requires
// an explicit action.onClicked handler that calls browser.sidebarAction.toggle().
chrome.action.onClicked.addListener(() => {
  console.log("[background] action.onClicked fired → calling sidebarAction.toggle");
  browser.sidebarAction.toggle().catch((e) => {
    console.error("[background] sidebarAction.toggle error:", e);
    // Fallback: try open() in case toggle() is unavailable
    browser.sidebarAction.open().catch((e2) => {
      console.error("[background] sidebarAction.open error:", e2);
    });
  });
});

chrome.runtime.onInstalled.addListener(async () => {
  // No chrome.sidePanel.setPanelBehavior() needed — sidebar_action in manifest handles it.

  // Context menu: remove any stale items first (duplicate IDs fail silently on reload),
  // then create fresh. Firefox uses browser.menus (chrome.contextMenus is not aliased).
  browser.menus.removeAll().then(() => {
    browser.menus.create({
      id: "yt-tutor-selection",
      title: "Ask YT Tutor",
      contexts: ["selection"],
    });
  });

  // Inject into already-open YouTube tabs (fresh install won't have run content scripts)
  const [watchTabs, shortsTabs] = await Promise.all([
    chrome.tabs.query({ url: "*://*.youtube.com/watch*" }),
    chrome.tabs.query({ url: "*://*.youtube.com/shorts/*" }),
  ]);
  const tabs = [...watchTabs, ...shortsTabs];
  console.log(`[onInstalled] found ${tabs.length} open YouTube tab(s) → extracting`);
  for (const tab of tabs) {
    if (tab.id) extractFromTab(tab.id);
  }
});

// Context menu click: store selection as pendingPrefill and open the sidebar.
// menus.onClicked is a direct user gesture — sidebarAction.open() works reliably here.
browser.menus.onClicked.addListener((info) => {
  const selectedText = info.selectionText?.trim();
  if (!selectedText) return;
  console.log(`[background] context menu → selection len=${selectedText.length}`);
  currentState.pendingPrefill = selectedText;
  chrome.runtime.sendMessage({ type: "PREFILL_INPUT", selectedText }).catch(() => {});
  browser.sidebarAction.open().catch((e) => {
    console.error("[background] sidebarAction.open error:", e);
  });
});

// Firefox: no chrome.sidePanel.setPanelBehavior() on startup — sidebar_action handles it.

// Extract when any YouTube watch page finishes loading
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === "complete" && (tab.url?.includes("youtube.com/watch") || tab.url?.includes("youtube.com/shorts/"))) {
    console.log(`[tabs.onUpdated] tabId=${tabId} status=complete url=${tab.url} → extracting`);
    extractFromTab(tabId);
  }
});

// ── Tab switching ─────────────────────────────────────────────────────────────

async function handleTabActivated(tabId: number) {
  let tab: chrome.tabs.Tab;
  try { tab = await chrome.tabs.get(tabId); } catch { return; }
  const url = tab.url ?? "";

  console.log(`[handleTabActivated] tabId=${tabId} url=${url}`);

  if (url.includes("youtube.com/watch") || url.includes("youtube.com/shorts/")) {
    let videoId: string | null = null;
    try {
      const u = new URL(url);
      videoId = u.searchParams.get("v") ??
        (u.pathname.startsWith("/shorts/") ? u.pathname.split("/")[2] || null : null);
    } catch { return; }
    if (!videoId) return;

    // Serve from cache immediately; only extract if we have no cached transcript
    const transcriptKey = `transcript_${videoId}`;
    const titleKey = `title_${videoId}`;
    const cached = await chrome.storage.local.get([transcriptKey, titleKey]);
    const transcript = cached[transcriptKey] as TranscriptSegment[] | null ?? null;
    const videoTitle = (cached[titleKey] as string | null)
      ?? tab.title?.replace(/ [-–] YouTube$/, "").trim()
      ?? "Unknown Video";

    if (transcript) {
      console.log(`[handleTabActivated] youtube cache hit videoId=${videoId} segments=${transcript.length}`);
      broadcastVideoState(videoId, videoTitle, transcript, true);
    } else {
      console.log(`[handleTabActivated] youtube no cache videoId=${videoId} → extracting`);
      extractFromTab(tabId);
    }
  } else if (url.startsWith("http://") || url.startsWith("https://")) {
    const title = tab.title ?? "";
    console.log(`[handleTabActivated] webpage url=${url}`);
    currentState = {
      ...currentState,
      videoId: null,
      videoTitle: null,
      transcript: null,
      hasTranscript: false,
      isYoutube: false,
      mode: "webpage",
      webpageContext: { url, title, markdownContent: null },
      pendingPrefill: null,
    };
    chrome.storage.local.set({ currentMode: "webpage", currentWebpageUrl: url, currentWebpageTitle: title, currentVideoId: null });
    chrome.runtime.sendMessage({ type: "WEBPAGE_STATE", webpageContext: currentState.webpageContext }).catch(() => {});
  } else {
    // New tab, about:blank, moz-extension://, etc.
    console.log(`[handleTabActivated] no context url=${url}`);
    currentState = {
      ...currentState,
      videoId: null,
      videoTitle: null,
      transcript: null,
      hasTranscript: false,
      isYoutube: false,
      mode: "none",
      webpageContext: null,
      pendingPrefill: null,
    };
    chrome.storage.local.set({ currentMode: "none", currentVideoId: null });
    chrome.runtime.sendMessage({ type: "CLEAR_STATE" }).catch(() => {});
  }
}

// Update sidebar when user switches tabs
chrome.tabs.onActivated.addListener(({ tabId }) => {
  console.log(`[tabs.onActivated] tabId=${tabId}`);
  handleTabActivated(tabId);
});

// Update sidebar when user switches Firefox windows
chrome.windows.onFocusChanged.addListener(async (windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  try {
    const tabs = await chrome.tabs.query({ active: true, windowId });
    if (tabs[0]?.id) handleTabActivated(tabs[0].id);
  } catch { /* ignore */ }
});

// ── Message handler ──────────────────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
chrome.runtime.onMessage.addListener((msg: any, sender, sendResponse) => {
  // Content script notifies us when YouTube SPA-navigates to a new video.
  if (msg.type === "YOUTUBE_NAVIGATED") {
    const tabId = sender.tab?.id;
    console.log(`[background] YOUTUBE_NAVIGATED tabId=${tabId} → queuing extract in 600ms`);
    if (tabId) {
      setTimeout(() => extractFromTab(tabId), 600);
    }
    sendResponse({ ok: true });
    return true;
  }

  // Non-YouTube content script notifies us of page navigation
  if (msg.type === "WEBPAGE_NAVIGATED") {
    const { url, title } = msg as { url: string; title: string };
    console.log(`[background] WEBPAGE_NAVIGATED url=${url} title="${title}"`);
    // Reset markdownContent on every navigation — always re-extract on next interaction
    currentState = {
      ...currentState,
      videoId: null,
      videoTitle: null,
      transcript: null,
      hasTranscript: false,
      isYoutube: false,
      mode: "webpage",
      webpageContext: { url, title, markdownContent: null },
    };
    chrome.storage.local.set({
      currentMode: "webpage",
      currentWebpageUrl: url,
      currentWebpageTitle: title,
      currentVideoId: null,
    });
    chrome.runtime.sendMessage({
      type: "WEBPAGE_STATE",
      webpageContext: currentState.webpageContext,
    }).catch(() => {});
    sendResponse({ ok: true });
    return true;
  }

  // Non-YouTube content script reports a text selection → relay to sidebar (or hold for when it opens)
  if (msg.type === "WEBPAGE_SELECTION") {
    const { selectedText } = msg as { selectedText: string };
    console.log(`[background] WEBPAGE_SELECTION len=${selectedText.length}`);
    // Store for sidebar that isn't open yet; also broadcast for one that is
    currentState.pendingPrefill = selectedText;
    chrome.runtime.sendMessage({ type: "PREFILL_INPUT", selectedText }).catch(() => {});
    sendResponse({ ok: true });
    return true;
  }

  // Content script requests sidebar open (after user clicks "Ask AI" button)
  // Firefox 128+: user activation propagates through runtime.sendMessage, so open() works here.
  if (msg.type === "OPEN_SIDEBAR") {
    console.log(`[background] OPEN_SIDEBAR`);
    // Firefox 128+: user activation from content script click propagates through
    // sendMessage, so sidebarAction.open() is allowed here. Reply with ok:false
    // on failure so the content script can show fallback feedback.
    browser.sidebarAction.open()
      .then(() => sendResponse({ ok: true }))
      .catch((e) => {
        console.error("[background] sidebarAction.open error:", e);
        sendResponse({ ok: false });
      });
    return true; // async response
  }

  // Sidebar requests immediate extraction for a specific tab (e.g., on open)
  if (msg.type === "EXTRACT_TAB") {
    console.log(`[background] EXTRACT_TAB tabId=${msg.tabId}`);
    const tabId = msg.tabId as number | undefined;
    if (tabId) extractFromTab(tabId);
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === "GET_STATE") {
    console.log(`[background] GET_STATE → mode=${currentState.mode} videoId=${currentState.videoId} hasTranscript=${currentState.hasTranscript}`);
    restorePromise.then(() => {
      const pendingPrefill = currentState.pendingPrefill;
      currentState.pendingPrefill = null; // consume once
      sendResponse({
        videoId: currentState.videoId,
        videoTitle: currentState.videoTitle,
        hasTranscript: currentState.hasTranscript,
        isYoutube: currentState.isYoutube,
        mode: currentState.mode,
        webpageContext: currentState.webpageContext,
        pendingPrefill,
      });
    });
    return true; // keep channel open for async response
  }

  if (msg.type === "CHAT") {
    console.log(`[background] CHAT streamId=${msg.payload?.streamId}`);
    handleChat(msg.payload);
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === "SUGGEST") {
    console.log(`[background] SUGGEST requestId=${msg.payload?.requestId}`);
    handleSuggest(msg.payload);
    sendResponse({ ok: true });
    return true;
  }

  return true;
});
