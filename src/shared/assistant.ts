/**
 * Explain: an OpenAI-compatible chat model reads the open session's redacted evidence and explains it in plain words.
 * BitDog's diagnosis stays the verdict; the model only words it.
 */
export const ExplainApi = { settings: '/api/explain/settings', preview: '/api/explain/preview', answer: '/api/explain' } as const;

/**
 * MiniMax's OpenAI-compatible endpoint and flagship model, from platform.minimax.io/docs/guides/text-generation.
 * Mainland China uses https://api.minimax.cn/v1 (platform.minimaxi.com/docs/guides/text-generation).
 */
export const EXPLAIN_DEFAULTS = { baseUrl: 'https://api.minimax.io/v1', model: 'MiniMax-M4' } as const;
export const EXPLAIN_BASE_URL_HINT = 'MiniMax: https://api.minimax.io/v1, or https://api.minimax.cn/v1 in mainland China. Any OpenAI-compatible endpoint works.';

/** Provider and model, kept in BitDog's data folder. Never the key. */
export const EXPLAIN_SETTINGS_FILE = 'explain.json';
/** The key, encrypted by the OS keychain (Electron safeStorage); only the desktop app reads or writes it. */
export const EXPLAIN_KEY_FILE = 'explain-key.bin';
/** `npm run dev:server` has no keychain: the key comes from this variable and cannot be saved from the dashboard. */
export const EXPLAIN_KEY_ENV = 'BITDOG_EXPLAIN_KEY';

export const ExplainLimits = {
  /** The evidence text sent, at most. */
  evidenceChars: 40_000,
  /** One string of the evidence, such as a long browser message. */
  textChars: 2000,
  /** Incidents, answers and stalls kept, at most; fewer when the evidence would be larger than `evidenceChars`. */
  incidents: 20,
  /** A field of the settings form. */
  fieldChars: 2048,
  timeoutMs: 180_000,
} as const;

export const EXPLAIN_SYSTEM_PROMPT = [
  'You explain a live-stream diagnosis made by BitDog, a stream analyzer, to a stream engineer.',
  'The user message is BitDog\'s evidence as JSON: diagnosis incidents (each a hypothesis with a layer, a severity, how strong the evidence is, the evidence for it, the evidence that clears other layers and the alternatives), answers to common questions, what BitDog checked, viewer experience (qoe) and the ladder. Addresses in it are redacted on purpose.',
  'Rules:',
  '- Explain only from this evidence. Add no facts, causes or verdicts of your own, and never change BitDog\'s layer or evidence strength.',
  '- Cite request numbers as #N wherever the evidence gives a requestNo.',
  '- One machine sees one route: never claim other viewers are affected.',
  '- When the evidence does not answer something, say "not enough evidence".',
  '- With no incidents, say BitDog found no fault on this route and what it checked.',
  'Write plain words in short paragraphs: what happened, what a viewer would notice, why BitDog thinks so, and what to look at next (BitDog\'s own next steps only).',
].join('\n');

/** `keyStorable`: false when the engine runs without the desktop app, so the key comes from EXPLAIN_KEY_ENV. */
export type ExplainSettings = { baseUrl: string; model: string; keySet: boolean; keyStorable: boolean };
/** `key`: a new key, or null to remove it; left out to keep the current one. */
export type ExplainSettingsUpdate = { baseUrl: string; model: string; key?: string | null };
/** Exactly what one send holds, besides the key header. A send names it by `id`. */
export type ExplainPreview = { id: string; baseUrl: string; model: string; system: string; evidence: string; truncated: boolean };

/** Reads and writes the key; a store without `set` only reads (the environment variable). */
export type KeyStore = { get: () => string | undefined; set?: (key: string | null) => void };
