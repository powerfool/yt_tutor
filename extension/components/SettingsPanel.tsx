"use client";

import { useState, useEffect, type ReactNode } from "react";
import {
  DEFAULT_PROMPTS,
  YOUTUBE_PROMPT_DEFS,
  WEBPAGE_PROMPT_DEFS,
  type PromptKey,
} from "../lib/promptDefaults";
import {
  DEFAULT_OPENROUTER_MODEL,
  KEY_STORAGE,
  OPENROUTER_MODEL_SUGGESTIONS,
  PROVIDERS,
  PROVIDER_LABELS,
  loadProviderSettings,
  type ApiProvider,
} from "../lib/apiProvider";

type Props = {
  onClose: () => void;
};

function IconEye({ open }: { open: boolean }) {
  return open ? (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  ) : (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
      <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94" />
      <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19" />
      <line x1="1" y1="1" x2="23" y2="23" />
    </svg>
  );
}

function IconChevron({ open }: { open: boolean }) {
  return (
    <svg
      width="14" height="14" viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
      className={`transition-transform duration-200 ${open ? "rotate-180" : ""}`}
    >
      <polyline points="6 9 12 15 18 9" />
    </svg>
  );
}

// Per-provider key field hints
const KEY_HINTS: Record<ApiProvider, { placeholder: string; help: ReactNode }> = {
  anthropic: {
    placeholder: "sk-ant-…",
    help: (
      <>
        Get yours at{" "}
        <code className="font-mono text-[11px] bg-gray-100 dark:bg-gray-800 px-1 py-0.5 rounded">
          console.anthropic.com → API Keys
        </code>
        .
      </>
    ),
  },
  openrouter: {
    placeholder: "sk-or-v1-…",
    help: (
      <>
        Get yours at{" "}
        <code className="font-mono text-[11px] bg-gray-100 dark:bg-gray-800 px-1 py-0.5 rounded">
          openrouter.ai/keys
        </code>
        .
      </>
    ),
  },
};

export default function SettingsPanel({ onClose }: Props) {
  // ── Provider state ────────────────────────────────────────────────────────
  // `provider` is the active one. `keys` holds whatever is stored per provider so
  // the inactive provider can show "Saved" — it is never used for a request.
  const [provider, setProvider] = useState<ApiProvider>("anthropic");
  const [keys, setKeys] = useState<Partial<Record<ApiProvider, string>>>({});
  const [model, setModel] = useState(DEFAULT_OPENROUTER_MODEL);
  const [modelDraft, setModelDraft] = useState(DEFAULT_OPENROUTER_MODEL);

  // ── API key state (active provider) ───────────────────────────────────────
  const [keyDraft, setKeyDraft] = useState("");
  const [editing, setEditing] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [keyStatus, setKeyStatus] = useState<"idle" | "saving" | "saved" | "error">("idle");

  // ── Prompts state ─────────────────────────────────────────────────────────
  const [promptsOpen, setPromptsOpen] = useState(false);
  const [drafts, setDrafts] = useState<Record<PromptKey, string>>({ ...DEFAULT_PROMPTS });
  const [savedCustoms, setSavedCustoms] = useState<Partial<Record<PromptKey, string>>>({});
  const [promptStatus, setPromptStatus] = useState<"idle" | "saving" | "saved">("idle");

  const activeKey = keys[provider];
  const isOpenRouter = provider === "openrouter";

  useEffect(() => {
    loadProviderSettings().then((settings) => {
      const stored: Partial<Record<ApiProvider, string>> = {};
      if (settings.apiKey) stored[settings.provider] = settings.apiKey;
      if (settings.inactiveKey) {
        stored[settings.provider === "openrouter" ? "anthropic" : "openrouter"] = settings.inactiveKey;
      }
      setProvider(settings.provider);
      setKeys(stored);
      setModel(settings.openrouterModel);
      setModelDraft(settings.openrouterModel);
      setEditing(!stored[settings.provider]);
    });

    chrome.storage.local.get("customPrompts", (result) => {
      const customs = (result.customPrompts as Partial<Record<PromptKey, string>>) ?? {};
      setSavedCustoms(customs);
      setDrafts({ ...DEFAULT_PROMPTS, ...customs });
    });
  }, []);

  // ── Provider actions ──────────────────────────────────────────────────────
  function selectProvider(next: ApiProvider) {
    if (next === provider) return;
    setProvider(next);
    setKeyDraft("");
    setShowKey(false);
    setEditing(!keys[next]);
    setKeyStatus("idle");
    // Persisted immediately — picking a provider IS the switch.
    chrome.storage.local.set({ aiProvider: next });
  }

  // ── API key + model actions ───────────────────────────────────────────────
  const keyDirty = editing && !!keyDraft.trim();
  const modelDirty = isOpenRouter && modelDraft.trim() !== model;

  async function saveSettings() {
    setKeyStatus("saving");
    try {
      if (keyDirty) {
        const value = keyDraft.trim();
        await chrome.storage.local.set({ [KEY_STORAGE[provider]]: value });
        setKeys((prev) => ({ ...prev, [provider]: value }));
        setEditing(false);
        setKeyDraft("");
      }
      if (modelDirty) {
        const value = modelDraft.trim() || DEFAULT_OPENROUTER_MODEL;
        await chrome.storage.local.set({ openrouterModel: value });
        setModel(value);
        setModelDraft(value);
      }
      setKeyStatus("saved");
    } catch {
      setKeyStatus("error");
    }
  }

  async function clearKey() {
    await chrome.storage.local.remove(KEY_STORAGE[provider]);
    setKeys((prev) => ({ ...prev, [provider]: undefined }));
    setEditing(true);
    setKeyDraft("");
    setKeyStatus("idle");
  }

  // ── Prompt actions ────────────────────────────────────────────────────────
  const allPromptKeys = Object.keys(DEFAULT_PROMPTS) as PromptKey[];

  const isPromptsDirty = allPromptKeys.some(
    (key) => drafts[key] !== (savedCustoms[key] ?? DEFAULT_PROMPTS[key])
  );

  function isCustomized(key: PromptKey) {
    return drafts[key] !== DEFAULT_PROMPTS[key];
  }

  function setDraft(key: PromptKey, value: string) {
    setDrafts((prev) => ({ ...prev, [key]: value }));
    setPromptStatus("idle");
  }

  function resetPrompt(key: PromptKey) {
    setDrafts((prev) => ({ ...prev, [key]: DEFAULT_PROMPTS[key] }));
    setPromptStatus("idle");
  }

  function resetAllPrompts() {
    setDrafts({ ...DEFAULT_PROMPTS });
    setPromptStatus("idle");
  }

  async function savePrompts() {
    setPromptStatus("saving");
    const overrides: Partial<Record<PromptKey, string>> = {};
    for (const key of allPromptKeys) {
      if (drafts[key].trim() && drafts[key] !== DEFAULT_PROMPTS[key]) {
        overrides[key] = drafts[key];
      }
    }
    await chrome.storage.local.set({ customPrompts: overrides });
    setSavedCustoms(overrides);
    setPromptStatus("saved");
    setTimeout(() => setPromptStatus("idle"), 2000);
  }

  const hasAnyCustomPrompt = allPromptKeys.some((key) => isCustomized(key));

  return (
    <div className="flex flex-col h-full">
      {/* Header */}
      <div className="flex items-center justify-between px-4 h-10 border-b border-gray-200 dark:border-gray-800 shrink-0">
        <span className="text-[11px] font-semibold tracking-widest uppercase text-gray-500 dark:text-gray-400">Settings</span>
        <div className="flex items-center gap-1.5">
          <button
            onClick={onClose}
            className="text-[11px] px-2.5 py-1 rounded-full border border-gray-200 dark:border-gray-700 text-gray-500 dark:text-gray-400 hover:border-gray-400 hover:text-gray-700 dark:hover:text-gray-300 transition-colors"
          >
            ← Back
          </button>
        </div>
      </div>

      {/* Content */}
      <div className="flex-1 overflow-y-auto px-4 py-5 space-y-6">

        {/* Provider */}
        <div className="space-y-2">
          <label className="block text-sm font-medium text-gray-800 dark:text-gray-200">
            AI Provider
          </label>
          <p className="text-xs text-gray-500 dark:text-gray-400 leading-relaxed">
            One provider is active at a time — chat and suggestions use only the active key.
            A key saved for the other provider stays in your browser but is never sent.
          </p>
          <div className="space-y-1.5">
            {PROVIDERS.map((p) => {
              const active = provider === p;
              const hasKey = !!keys[p];
              return (
                <button
                  key={p}
                  onClick={() => selectProvider(p)}
                  className={`w-full flex items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors ${
                    active
                      ? "border-blue-400 dark:border-blue-600 bg-blue-50/70 dark:bg-blue-950/30"
                      : "border-gray-200 dark:border-gray-700 hover:border-gray-300 dark:hover:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-900/40"
                  }`}
                >
                  <span
                    className={`w-3.5 h-3.5 rounded-full border-[1.5px] shrink-0 flex items-center justify-center ${
                      active ? "border-blue-600 dark:border-blue-400" : "border-gray-300 dark:border-gray-600"
                    }`}
                  >
                    {active && <span className="w-1.5 h-1.5 rounded-full bg-blue-600 dark:bg-blue-400" />}
                  </span>
                  <span className="flex-1 min-w-0">
                    <span className={`block text-sm ${active ? "text-gray-900 dark:text-gray-100" : "text-gray-700 dark:text-gray-300"}`}>
                      {PROVIDER_LABELS[p]}
                    </span>
                    <span className="block text-[11px] text-gray-400 dark:text-gray-500 truncate">
                      {p === "anthropic" ? "Claude, billed by Anthropic" : "Any model, billed by OpenRouter"}
                    </span>
                  </span>
                  <span
                    className={`text-[10px] font-medium px-1.5 py-0.5 rounded-full shrink-0 ${
                      hasKey
                        ? active
                          ? "bg-green-100 dark:bg-green-900/40 text-green-700 dark:text-green-400"
                          : "bg-gray-100 dark:bg-gray-800 text-gray-500 dark:text-gray-400"
                        : "bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-400"
                    }`}
                  >
                    {hasKey ? (active ? "Active" : "Saved") : "No key"}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* API key for the active provider */}
        <div className="space-y-2">
          <label className="block text-sm font-medium text-gray-800 dark:text-gray-200">
            {PROVIDER_LABELS[provider]} API Key
          </label>
          <p className="text-xs text-gray-500 dark:text-gray-400 leading-relaxed">
            {KEY_HINTS[provider].help} Stored locally in your browser only.
          </p>
          {activeKey && !editing ? (
            <div className="flex gap-2 items-center">
              <div className="flex-1 flex items-center gap-2 rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/60 px-3 py-2">
                <span className="text-sm font-mono text-gray-400 dark:text-gray-500 tracking-widest select-none">
                  ••••••••••••••••
                </span>
                <span className="ml-auto text-[11px] font-medium text-green-600 dark:text-green-400">
                  Configured
                </span>
              </div>
              <button
                onClick={() => setEditing(true)}
                className="px-3 py-2 rounded-lg border border-gray-200 dark:border-gray-700 text-sm text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
              >
                Change
              </button>
              <button
                onClick={clearKey}
                className="px-3 py-2 rounded-lg border border-red-200 dark:border-red-900 text-sm text-red-500 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 transition-colors"
              >
                Clear
              </button>
            </div>
          ) : (
            <div className="flex gap-2">
              <input
                type={showKey ? "text" : "password"}
                value={keyDraft}
                onChange={(e) => { setKeyDraft(e.target.value); setKeyStatus("idle"); }}
                placeholder={KEY_HINTS[provider].placeholder}
                autoFocus={editing && !activeKey}
                className="flex-1 rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/60 px-3 py-2 text-sm font-mono text-gray-900 dark:text-gray-100 placeholder-gray-300 dark:placeholder-gray-600 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              />
              <button
                type="button"
                onClick={() => setShowKey((p) => !p)}
                className="px-2.5 rounded-lg border border-gray-200 dark:border-gray-700 text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
              >
                <IconEye open={showKey} />
              </button>
              {activeKey && (
                <button
                  onClick={() => { setEditing(false); setKeyDraft(""); }}
                  className="px-3 py-2 rounded-lg border border-gray-200 dark:border-gray-700 text-sm text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
                >
                  Cancel
                </button>
              )}
            </div>
          )}
        </div>

        {/* OpenRouter model */}
        {isOpenRouter && (
          <div className="space-y-1.5">
            <label className="block text-sm font-medium text-gray-800 dark:text-gray-200">
              Model
            </label>
            <p className="text-[11px] text-gray-400 dark:text-gray-500 leading-relaxed">
              Any OpenRouter model ID — browse them at{" "}
              <code className="font-mono text-[11px] bg-gray-100 dark:bg-gray-800 px-1 py-0.5 rounded">
                openrouter.ai/models
              </code>
              .
            </p>
            <input
              type="text"
              list="openrouter-models"
              value={modelDraft}
              onChange={(e) => { setModelDraft(e.target.value); setKeyStatus("idle"); }}
              placeholder={DEFAULT_OPENROUTER_MODEL}
              className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/60 px-3 py-2 text-sm font-mono text-gray-900 dark:text-gray-100 placeholder-gray-300 dark:placeholder-gray-600 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
            />
            <datalist id="openrouter-models">
              {OPENROUTER_MODEL_SUGGESTIONS.map((id) => (
                <option key={id} value={id} />
              ))}
            </datalist>
          </div>
        )}

        {/* Divider */}
        <div className="border-t border-gray-100 dark:border-gray-800" />

        {/* Prompts accordion */}
        <div>
          <button
            onClick={() => setPromptsOpen((o) => !o)}
            className="flex items-center gap-2 text-xs text-gray-500 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-200 transition-colors group"
          >
            <IconChevron open={promptsOpen} />
            <span>Customise prompts</span>
            <span className="text-gray-400 dark:text-gray-500">(advanced)</span>
            {hasAnyCustomPrompt && (
              <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-full bg-blue-100 dark:bg-blue-900/40 text-blue-600 dark:text-blue-400">
                customized
              </span>
            )}
          </button>

          {promptsOpen && (
            <div className="mt-4 space-y-6">

              {/* YouTube prompts */}
              <div>
                <p className="text-[10px] font-semibold tracking-widest uppercase text-gray-400 dark:text-gray-500 mb-3">
                  YouTube
                </p>
                <div className="space-y-4">
                  {YOUTUBE_PROMPT_DEFS.map((def) => (
                    <div key={def.key} className="space-y-1">
                      <div className="flex items-center justify-between">
                        <label className="text-xs font-medium text-gray-700 dark:text-gray-300">
                          {def.label}
                        </label>
                        {isCustomized(def.key) && (
                          <button
                            onClick={() => resetPrompt(def.key)}
                            className="text-[11px] text-blue-500 dark:text-blue-400 hover:text-blue-700 dark:hover:text-blue-300 transition-colors"
                          >
                            Reset
                          </button>
                        )}
                      </div>
                      <p className="text-[11px] text-gray-400 dark:text-gray-500 leading-relaxed">
                        {def.description}
                      </p>
                      <textarea
                        value={drafts[def.key]}
                        onChange={(e) => setDraft(def.key, e.target.value)}
                        rows={3}
                        className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/60 px-3 py-2 text-xs text-gray-900 dark:text-gray-100 resize-y focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent leading-relaxed"
                      />
                    </div>
                  ))}
                </div>
              </div>

              {/* Webpage prompts */}
              <div>
                <p className="text-[10px] font-semibold tracking-widest uppercase text-gray-400 dark:text-gray-500 mb-3">
                  Webpage
                </p>
                <div className="space-y-4">
                  {WEBPAGE_PROMPT_DEFS.map((def) => (
                    <div key={def.key} className="space-y-1">
                      <div className="flex items-center justify-between">
                        <label className="text-xs font-medium text-gray-700 dark:text-gray-300">
                          {def.label}
                        </label>
                        {isCustomized(def.key) && (
                          <button
                            onClick={() => resetPrompt(def.key)}
                            className="text-[11px] text-blue-500 dark:text-blue-400 hover:text-blue-700 dark:hover:text-blue-300 transition-colors"
                          >
                            Reset
                          </button>
                        )}
                      </div>
                      <p className="text-[11px] text-gray-400 dark:text-gray-500 leading-relaxed">
                        {def.description}
                      </p>
                      <textarea
                        value={drafts[def.key]}
                        onChange={(e) => setDraft(def.key, e.target.value)}
                        rows={3}
                        className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/60 px-3 py-2 text-xs text-gray-900 dark:text-gray-100 resize-y focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent leading-relaxed"
                      />
                    </div>
                  ))}
                </div>
              </div>

              {/* Prompts save row */}
              <div className="flex items-center gap-2 pt-1">
                <button
                  onClick={savePrompts}
                  disabled={!isPromptsDirty || promptStatus === "saving"}
                  className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-medium transition-colors"
                >
                  {promptStatus === "saving" ? "Saving…" : "Save prompts"}
                </button>
                {hasAnyCustomPrompt && (
                  <button
                    onClick={resetAllPrompts}
                    className="px-3 py-1.5 rounded-lg border border-gray-200 dark:border-gray-700 text-xs text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
                  >
                    Reset all
                  </button>
                )}
                {promptStatus === "saved" && (
                  <span className="text-[11px] text-green-600 dark:text-green-400">Saved</span>
                )}
              </div>

            </div>
          )}
        </div>

      </div>

      {/* Save footer (active provider's key + model) */}
      <div className="px-4 py-3 border-t border-gray-200 dark:border-gray-800 shrink-0 flex items-center gap-3">
        <button
          onClick={saveSettings}
          disabled={keyStatus === "saving" || (!keyDirty && !modelDirty)}
          className="flex-1 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-40 disabled:cursor-not-allowed text-white text-sm font-medium transition-colors"
        >
          {keyStatus === "saving" ? "Saving…" : "Save"}
        </button>
        {keyStatus === "saved" && (
          <span className="text-[11px] text-green-600 dark:text-green-400 shrink-0">Saved</span>
        )}
        {keyStatus === "error" && (
          <span className="text-[11px] text-red-500 dark:text-red-400 shrink-0">Error</span>
        )}
      </div>
    </div>
  );
}
