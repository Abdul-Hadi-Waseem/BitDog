import { fileURLToPath } from 'node:url';
import { fastifySSE, type SSEMessage } from '@fastify/sse';
import fastifyStatic from '@fastify/static';
import fastify, { type FastifyReply } from 'fastify';
import { Api, CAPTURE_EVENT, THROTTLE_PRESETS, ThrottlePreset } from '../shared/constants.ts';
import type { CaptureBatch } from '../shared/capture.ts';
import type { Session } from '../shared/session.ts';
import { lightSession } from '../shared/wire.ts';
import { HEADER_NAME } from '../shared/headers.ts';
import { removeCleanProfiles } from './browser.ts';
import { CaptureEngine, normaliseUrl, type CaptureOptions } from './capture.ts';
import { Limits, LOOPBACK, LOOPBACK_NAMES } from './config.ts';
import { renderReport } from './report.ts';
import { compareRoutes } from './routes/compare.ts';
import { packetRoutes } from './routes/packets.ts';
import { faultsRoutes } from './routes/faults.ts';
import { bundleRoutes } from './routes/bundle.ts';
import { monitorRoutes } from './routes/monitor.ts';
import { stillsRoutes } from './routes/stills.ts';
import { explainRoutes } from './routes/explain.ts';
import { envKeyStore } from './explain.ts';
import type { KeyStore } from '../shared/assistant.ts';
import { listSaved, loadSaved } from './saved.ts';
import { setupState, startSetup } from './setup.ts';
import { SetupAction } from '../shared/setup.ts';

const WEB_DIR = fileURLToPath(new URL('../web', import.meta.url));
const PAGE_HEADERS = {
  'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
};
const START_BODY = {
  type: 'object', required: ['url'],
  properties: { url: { type: 'string' }, headers: { type: 'object', additionalProperties: { type: 'string' }, maxProperties: 20 }, keepSignedIn: { type: 'boolean' } },
} as const;
/** A preset by name, or a custom limit. Chrome takes up to a few Gbps; anything sensible fits. */
const THROTTLE_BODY = {
  type: 'object', additionalProperties: false,
  properties: { preset: { enum: Object.values(ThrottlePreset) }, mbps: { type: 'number', exclusiveMinimum: 0, maximum: 10_000 }, latencyMs: { type: 'number', minimum: 0, maximum: 10_000 } },
  oneOf: [{ required: ['preset'] }, { required: ['mbps'] }],
} as const;
/** A header the user may not set: the browser or the connection owns these. */
const RESERVED_HEADER = /^(host|connection|content-length|transfer-encoding|upgrade|range)$/i;

export type RunningServer = { url: string; close: () => Promise<void> };

/** `keyStore`: where the Explain API key lives; the desktop app passes the keychain, else it comes from the environment. */
export async function startServer(options: CaptureOptions & { port?: number; keyStore?: KeyStore }): Promise<RunningServer> {
  const listeners = new Set<FastifyReply>();
  // A listener that has just gone away is removed by its own close handler.
  const send = (message: SSEMessage) => listeners.forEach((reply) => void reply.sse.send(message).catch(() => {}));
  await removeCleanProfiles(options.dataDir);
  const engine = new CaptureEngine(options, {
    onSession: (session) => send({ data: lightSession(session) }),
    onCapture: (batch) => send({ event: CAPTURE_EVENT, data: batch }),
  });
  const app = fastify({ bodyLimit: Limits.requestBodyBytes, forceCloseConnections: true });
  await app.register(fastifySSE);
  await app.register(fastifyStatic, { root: WEB_DIR, setHeaders: (reply) => { reply.headers(PAGE_HEADERS); } });

  // Any website can send requests to localhost. Only the dashboard itself may start or stop a capture.
  app.addHook('onRequest', async (request, reply) => {
    const self = `http://${request.headers.host}`;
    const local = URL.canParse(self) && LOOPBACK_NAMES.includes(new URL(self).hostname);
    if (!local || (request.headers.origin && request.headers.origin !== self)) return reply.code(403).send({ message: 'Not allowed' });
  });
  // Feature routes register after the loopback guard, so it covers them too.
  await app.register(compareRoutes, { dataDir: options.dataDir });
  await app.register(packetRoutes, { dataDir: options.dataDir, session: () => engine.session });
  await app.register(faultsRoutes, { engine });
  await app.register(bundleRoutes, { dataDir: options.dataDir });
  await app.register(stillsRoutes, { engine, dataDir: options.dataDir });
  await app.register(monitorRoutes, { engine });
  await app.register(explainRoutes, { engine, dataDir: options.dataDir, keyStore: options.keyStore ?? envKeyStore });
  app.get(Api.events, { sse: 'only' }, async (_request, reply) => {
    reply.sse.keepAlive();
    reply.sse.onClose(() => listeners.delete(reply));
    // Queued before this listener joins the others, so no batch is missed or sent twice.
    const sent = [reply.sse.send({ data: engine.session && lightSession(engine.session) }), ...(engine.capture ? [reply.sse.send({ event: CAPTURE_EVENT, data: engine.capture })] : [])];
    listeners.add(reply);
    await Promise.all(sent);
  });
  app.post<{ Body: { url: string; headers?: Record<string, string>; keepSignedIn?: boolean } }>(Api.session, { schema: { body: START_BODY } }, async (request, reply) => {
    const url = normaliseUrl(request.body.url);
    if (!url) return reply.code(400).send({ message: 'Enter a web address that starts with http:// or https://' });
    const headers = Object.entries(request.body.headers ?? {}).filter(([name]) => HEADER_NAME.test(name) && !RESERVED_HEADER.test(name));
    engine.start(url, Object.fromEntries(headers), request.body.keepSignedIn).catch((err: Error) => console.error(err));
    return reply.code(202).send({ message: 'Started' });
  });
  app.get(Api.saved, async () => listSaved(options.dataDir));
  app.get(Api.setup, async () => setupState());
  app.post<{ Params: { action: string } }>(`${Api.setup}/:action`, async (request, reply) => {
    const action = Object.values(SetupAction).find((a) => a === request.params.action);
    if (!action) return reply.code(404).send({ message: 'No such step' });
    return startSetup(action) ? { message: 'Started' } : reply.code(409).send({ message: 'Another step is still running' });
  });
  app.get<{ Params: { no: string } }>(`${Api.requests}/:no`, async (request, reply) => engine.request(Number(request.params.no)) ?? reply.code(404).send({ message: 'No such request' }));
  app.get<{ Params: { id: string } }>(`${Api.documents}/:id`, async (request, reply) => {
    const text = engine.documentText(request.params.id);
    return text === undefined ? reply.code(404).send({ message: 'No such playlist' }) : { text };
  });
  app.post<{ Params: { id: string } }>(`${Api.saved}/:id`, async (request, reply) => {
    if (!(await engine.open(request.params.id))) return reply.code(404).send({ message: 'That session is not on this Mac any more.' });
    return { message: 'Opened' };
  });
  const report = (reply: FastifyReply, session: Session, capture: CaptureBatch) =>
    reply.type('text/html; charset=utf-8').header('content-disposition', `attachment; filename="bitdog-${session.id}.html"`).send(renderReport(session, capture));
  app.get(Api.report, async (_request, reply) => {
    const { session, capture } = engine;
    return session && capture ? report(reply, session, capture) : reply.code(404).send({ message: 'Nothing has been captured yet.' });
  });
  app.get<{ Params: { id: string } }>(`${Api.saved}/:id/report`, async (request, reply) => {
    const saved = loadSaved(options.dataDir, request.params.id);
    return saved ? report(reply, saved.session, saved.capture) : reply.code(404).send({ message: 'That session is not on this Mac any more.' });
  });
  app.post<{ Body: { preset?: ThrottlePreset; mbps?: number; latencyMs?: number } }>(Api.throttle, { schema: { body: THROTTLE_BODY } }, async (request, reply) => {
    const { preset, mbps, latencyMs = 0 } = request.body;
    const { name, limit } = preset ? THROTTLE_PRESETS[preset] : { name: `${mbps} Mbps, ${latencyMs} ms`, limit: { mbps: mbps!, latencyMs } };
    const problem = await engine.throttle(name, limit);
    return problem ? reply.code(409).send({ message: problem }) : { message: name };
  });
  app.delete(Api.session, async () => {
    await engine.stop();
    return { message: 'Stopped' };
  });

  const url = await app.listen({ host: LOOPBACK, port: options.port ?? 0 });
  return {
    url,
    close: async () => {
      await engine.stop();
      await removeCleanProfiles(options.dataDir);
      await app.close();
    },
  };
}
