import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OpenAI } from 'openai';
import { EXPLAIN_DEFAULTS, EXPLAIN_KEY_ENV, EXPLAIN_SETTINGS_FILE, EXPLAIN_SYSTEM_PROMPT, ExplainLimits, type ExplainPreview, type KeyStore } from '../shared/assistant.ts';
import { diagnose, LAYER_NAMES, type DiagnosisInput } from '../shared/diagnosis.ts';
import { sessionQoe } from '../shared/playback.ts';
import { groupStreams, rungName } from '../shared/streams.ts';
import { bundleHash, redactText, walk } from './bundle.ts';
import { LOOPBACK_NAMES } from './config.ts';

type Provider = { baseUrl: string; model: string };

/** One hash key per run of the engine, never stored: the preview hashes match what is sent, and a value cannot be guessed back. */
const hash = bundleHash(randomBytes(32));
/** Items kept per list at each step, until the evidence fits. */
const TRIM_STEPS = [ExplainLimits.incidents, 10, 5, 2, 1, 0] as const;

/** Without the desktop app there is no keychain: the key can only come from the environment. */
export const envKeyStore: KeyStore = { get: () => process.env[EXPLAIN_KEY_ENV] || undefined };

/** The key goes over TLS, or to this machine only (a local model, or a test). */
export function allowedBaseUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const { protocol, hostname } = new URL(value);
  return protocol === 'https:' || (protocol === 'http:' && LOOPBACK_NAMES.includes(hostname));
}

export function readProvider(dataDir: string): Provider {
  try {
    const { baseUrl, model } = JSON.parse(readFileSync(join(dataDir, EXPLAIN_SETTINGS_FILE), 'utf8')) as Partial<Provider>;
    return { baseUrl: baseUrl ?? EXPLAIN_DEFAULTS.baseUrl, model: model ?? EXPLAIN_DEFAULTS.model };
  } catch {
    return { ...EXPLAIN_DEFAULTS };
  }
}

export function saveProvider(dataDir: string, { baseUrl, model }: Provider): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dataDir, EXPLAIN_SETTINGS_FILE), JSON.stringify({ baseUrl, model }), { mode: 0o600 });
}

/**
 * BitDog's own findings on the session, redacted as an evidence bundle is (query and path tokens hashed, IPs hidden,
 * data: keys stripped): diagnosis, answers, what was checked, QoE and the ladder. No frames, bodies or headers.
 */
/** `limit` is for tests. */
export function explainEvidence({ session, requests, samples }: DiagnosisInput, limit: number = ExplainLimits.evidenceChars): { evidence: string; truncated: boolean } {
  const { incidents, answers, checked } = diagnose({ session, requests, samples });
  const { stalls, ...qoe } = sessionQoe(session, samples.at(-1)?.at);
  const ladder = (groupStreams(session)[0]?.playlists ?? []).map((p) => ({
    rung: rungName(p), bandwidth: p.variant?.bandwidth, width: p.variant?.width, height: p.variant?.height, fps: p.variant?.fps, codecs: p.variant?.codecs, failure: p.failure,
  }));
  const all = walk({
    incidents: incidents.map(({ id: _id, layer, ...i }) => ({ ...i, layer: LAYER_NAMES[layer] })), answers, checked, qoe, stalls, ladder,
  }, (text) => redactText(text, hash, true).slice(0, ExplainLimits.textChars));
  // Trimmed whole, never cut, so it stays valid JSON: fewer incidents and answers (BitDog's order), fewer evidence items
  // each and fewer of the newest stalls at each step; at the last step the ladder and what was checked go too.
  const fit = (n: number) => JSON.stringify({
    incidents: all.incidents.slice(0, n).map((i) => ({ ...i, supporting: i.supporting.slice(0, n) })), answers: all.answers.slice(0, n), qoe: { ...all.qoe, stalls: n ? all.stalls.slice(-n) : [] },
    ...(n ? { checked: all.checked, ladder: all.ladder } : {}),
  });
  const evidence = fit(TRIM_STEPS.find((k) => fit(k).length <= limit) ?? 0);
  return { evidence, truncated: evidence.length < fit(Infinity).length };
}

/** `id` names this exact payload: a send carries it, so what is sent is what was shown. */
export function explainPreview(input: DiagnosisInput, provider: Provider): ExplainPreview {
  return { id: randomUUID(), ...provider, system: EXPLAIN_SYSTEM_PROMPT, ...explainEvidence(input) };
}

/** Starts the answer; throws before streaming when the provider refuses (bad key, unknown model, unreachable). */
export async function startAnswer(preview: ExplainPreview, apiKey: string, signal: AbortSignal): Promise<AsyncIterable<string>> {
  const client = new OpenAI({ baseURL: preview.baseUrl, apiKey, timeout: ExplainLimits.timeoutMs, maxRetries: 0 });
  const stream = await client.chat.completions.create({
    model: preview.model, stream: true,
    messages: [{ role: 'system', content: preview.system }, { role: 'user', content: preview.evidence }],
  }, { signal });
  // Only the answer: reasoning that a provider returns apart (MiniMax's reasoning_content) is not shown.
  return (async function* () {
    for await (const chunk of stream) yield chunk.choices[0]?.delta.content ?? '';
  })();
}
