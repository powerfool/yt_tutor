# Changelog

## [1.0.9] - 2026-12-29
- Chat no longer yanks you back to the bottom while a reply is streaming — scroll up and it stays where you put it, with a "Jump to latest" button when you drift away from the newest text
- Fix Suggestions returning four copies of "Tell me more about this topic." on OpenRouter models that wrap the JSON in a fenced block or think before answering — the reply parser now handles both, and reasoning is switched off for the short structured request that generates suggestions

## [1.0.8] - 2026-12-29
- Bring your own OpenRouter API key — Settings now offers Anthropic or OpenRouter as your AI provider, with the model ID configurable for OpenRouter
- Only one provider is active at a time: chat, suggestions and the API key banner all follow the active provider, and a key saved for the other one is never sent
- Provider-specific error messages (invalid key, exhausted credits, unknown model, rate limits) for both providers
- Fix a crash in webpage mode when the page content hadn't been extracted yet (`PROMPTS is not defined`) — chat would spin forever instead of replying
- Fix `npm run build` in a fresh clone: the extension build picked up the web app's PostCSS config from the repo root and failed when the root dependencies weren't installed

## [1.0.7] - 2026-06-29
- YouTube Shorts now supported — transcript and chat work on Shorts videos with captions
- Title pill now appears in chat as soon as you navigate to a video, without needing to send a message first
- New Summary button — generates a short paragraph overview of the video plus bulleted key moments with timestamps

## [1.0.6] - 2026-06-16
- Added a Copy button to chat responses — click it to copy the message to your clipboard, with a brief "Copied!" confirmation

## [1.0.5] - 2026-06-15
- Fix Firefox extension — transcript detection and chat were completely broken after the v1.0.4 update (Firefox)

## [1.0.4] - 2026-06-12
- Customise AI prompts from Settings — edit the system prompt, focus mode instruction, and suggestion prompts for both YouTube and Webpage modes (advanced)

## [1.0.3] - 2026-06-12
- Fix AI responses being silently cut off mid-sentence — doubled the maximum response length and added a notice when a response is still cut short

## [1.0.2] - 2026-03-24
- Firefox extension now available
- Fix "Ask AI" button and context menu not working when notebook panel was active (Chrome and Firefox)
- Focus mode toggle, layout labels, and auto-growing chat input

## [1.0.1] - 2026-03-23
- Fix copy-to-notebook button from chat-only layout (NotebookPanel was unmounted when sidebar was in chat-only view)

## [1.0.0] - 2026-03-23
- YouTube mode: full transcript loaded into Claude context, sidebar opens automatically
- Webpage mode on any URL via toolbar icon; page content extracted and sent as context
- Highlight any text → floating Ask AI button quotes it into the chat input
- Built-in notebook with formatting preserved when copying AI responses
- Focus mode toggle: restrict Claude to page/video content only
- API key stored locally in the browser — never sent to any server
- Tab-aware context: chat history and notes saved and restored per page
- Initial Firefox release
