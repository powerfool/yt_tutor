# YT Tutor — Browser Extension

Chrome extension (Manifest V3) that reads transcripts directly from the YouTube page DOM and provides a persistent side panel with Chat + Notebook, powered by the Anthropic API or OpenRouter.

## Setup

```bash
cd extension
npm install
npm run build    # produces extension/dist/
# or
npm run dev      # watch mode for development
```

Then in Chrome:
1. Go to `chrome://extensions`
2. Enable **Developer mode**
3. Click **Load unpacked** → select `extension/dist/`
4. Click the YT Tutor icon in the toolbar to open the side panel
5. Open Settings (⚙) and add an API key (see below)

## AI providers (BYOK)

Settings → **AI Provider** offers two options, and **exactly one is active at a time** — chat and suggestions use only the active provider's key:

| Provider | Key | Notes |
|----------|-----|-------|
| Anthropic | `anthropicApiKey` | Claude (`claude-sonnet-4-6`), prompt caching enabled |
| OpenRouter | `openrouterApiKey` | Any OpenRouter model, chosen via the **Model** field (`openrouterModel`) |

A key saved for the inactive provider stays in the browser but is never sent with a request. `aiProvider` holds the active choice; switching providers takes effect immediately (the chat key banner re-checks the active provider).

Both keys live in `chrome.storage.local` only — nothing is proxied through a server. Each provider has its own error mapping in `background.ts` (invalid key, exhausted credits, model not found, rate limits).

## Architecture

| File | Role |
|------|------|
| `manifest.json` | MV3 manifest: sidePanel, scripting, storage, tabs |
| `background.ts` | Service worker: provider-agnostic chat streaming + suggestions + state management |
| `lib/apiProvider.ts` | Provider definitions, storage keys, `loadProviderSettings()` (active provider + key) |
| `content/youtube.ts` | Reads `ytInitialPlayerResponse` from YouTube page DOM |
| `sidebar/App.tsx` | Shell: layout cycle (chat / both / notebook), settings toggle |
| `components/ChatPanel.tsx` | Full chat UI, messages via `chrome.storage.local` |
| `components/NotebookPanel.tsx` | Tiptap editor, persistent via `chrome.storage.local` |
| `components/SettingsPanel.tsx` | Provider choice, API key + model management, prompt overrides |
| `lib/markdownToTiptap.ts` | Shared markdown → Tiptap JSON converter |

## Storage Schema

| Key | Value |
|-----|-------|
| `aiProvider` | `"anthropic" \| "openrouter"` — the active provider (default `anthropic`) |
| `anthropicApiKey` | Anthropic API key string |
| `openrouterApiKey` | OpenRouter API key string |
| `openrouterModel` | OpenRouter model ID (default `anthropic/claude-sonnet-5.6`) |
| `youtubeApiKey` | YouTube API key string (optional) |
| `messages_<videoId>` | `Message[]` — chat history per video |
| `transcript_<videoId>` | `TranscriptSegment[]` — parsed transcript |
| `title_<videoId>` | Video title string |
| `notebook` | Tiptap JSON string — single global notebook |
| `layoutState` | `"chat" \| "both" \| "notebook"` |
| `currentVideoId` | Active video ID (persists across service worker restarts) |
| `currentVideoTitle` | Active video title |
| `currentHasTranscript` | boolean |

## Build notes

- `extension/postcss.config.js` is deliberately empty. Without it, Vite walks up to the repo root and loads the
  web app's `postcss.config.mjs`, which imports `@tailwindcss/postcss` — a dependency this package doesn't
  install, so `npm run build` fails in a fresh clone. Tailwind is compiled by `@tailwindcss/vite`.
- The Firefox build lives in `../extension-firefox/` and symlinks `components/`, `content/`, `lib/` and
  `sidebar/` from here. Its `background.ts` is a near-duplicate of this one (sidebar API + context menu
  differences only) — **apply shared logic changes to both files** and diff them to confirm.
- `dist/` is gitignored here but committed for Firefox (`extension-firefox/dist/`).

## Phase 2 — Firefox Support

See `docs/browser-extension-plan.md` for the full Firefox migration plan (sidebar API abstraction, window isolation for content scripts, `webextension-polyfill`, `vite-plugin-web-extension`).
