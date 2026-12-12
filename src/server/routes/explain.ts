import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { APIError } from 'openai';
import { EXPLAIN_KEY_ENV, ExplainApi, ExplainLimits, type ExplainPreview, type ExplainSettings, type ExplainSettingsUpdate, type KeyStore } from '../../shared/assistant.ts';
import type { CaptureEngine } from '../capture.ts';
import { allowedBaseUrl, explainPreview, readProvider, saveProvider, startAnswer } from '../explain.ts';

const field = { type: 'string', minLength: 1, maxLength: ExplainLimits.fieldChars } as const;
const SETTINGS_BODY = {
  type: 'object', additionalProperties: false, required: ['baseUrl', 'model'],
  properties: { baseUrl: field, model: field, key: { type: ['string', 'null'], maxLength: ExplainLimits.fieldChars } },
} as const;
const ANSWER_BODY = { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', maxLength: 64 } } } as const;
const NOTHING = { message: 'Nothing has been captured yet.' };
const ENV_ONLY = `Without the desktop app the key comes from ${EXPLAIN_KEY_ENV} and cannot be changed or moved to another provider here: restart the engine with the key for this provider.`;

/**
 * The Explain assistant over the session on screen. The key is read from `keyStore` only to send it to the provider;
 * no route ever returns it, and the dashboard only learns whether one is set.
 */
export async function explainRoutes(app: FastifyInstance, deps: { engine: CaptureEngine; dataDir: string; keyStore: KeyStore }): Promise<void> {
  const settings = (): ExplainSettings => ({ ...readProvider(deps.dataDir), keySet: Boolean(deps.keyStore.get()), keyStorable: Boolean(deps.keyStore.set) });
  // The payload last shown to the user: a send must name it, and gets exactly it. Any settings change drops it.
  let shown: ExplainPreview | undefined;
  const origin = (url: string) => new URL(url).origin;

  app.get(ExplainApi.settings, async () => settings());
  app.put<{ Body: ExplainSettingsUpdate }>(ExplainApi.settings, { schema: { body: SETTINGS_BODY } }, async (request, reply) => {
    const { baseUrl, model, key } = request.body;
    if (!allowedBaseUrl(baseUrl)) return reply.code(400).send({ message: 'The base URL must start with https:// (http:// only for this Mac).' });
    // A key belongs to the provider it was given for: a new host without a new key clears it, so it is never sent there.
    const moved = origin(baseUrl) !== origin(readProvider(deps.dataDir).baseUrl);
    if (key !== undefined || moved) {
      if (!deps.keyStore.set) return reply.code(409).send({ message: ENV_ONLY });
      deps.keyStore.set(key?.trim() || null);
    }
    shown = undefined;
    saveProvider(deps.dataDir, { baseUrl, model });
    return settings();
  });
  app.get(ExplainApi.preview, async (_request, reply) => {
    const { session, capture } = deps.engine;
    if (!session || !capture) return reply.code(404).send(NOTHING);
    shown = explainPreview({ session, requests: capture.requests, samples: capture.samples }, readProvider(deps.dataDir));
    return shown;
  });
  app.post<{ Body: { id: string } }>(ExplainApi.answer, { schema: { body: ANSWER_BODY } }, async (request, reply) => {
    const key = deps.keyStore.get();
    if (!key) return reply.code(409).send({ message: 'Set an API key in Explain settings first.' });
    const sent = shown;
    if (sent?.id !== request.body.id) return reply.code(409).send({ message: 'What is sent has changed since it was shown. Look at it again, then send.' });
    // The answer stops when the dashboard closes the panel or the request.
    const abort = new AbortController();
    reply.raw.once('close', () => abort.abort());
    try {
      const answer = await startAnswer(sent, key, abort.signal);
      return reply.type('text/plain; charset=utf-8').send(Readable.from(answer));
    } catch (err) {
      const message = err instanceof APIError ? `${err.status ?? 'No'} answer from the provider: ${err.message}` : 'The provider could not be reached.';
      return reply.code(502).send({ message: message.slice(0, 500) });
    }
  });
}
