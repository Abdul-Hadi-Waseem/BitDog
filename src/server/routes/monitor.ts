import type { FastifyInstance } from 'fastify';
import { SessionStatus } from '../../shared/constants.ts';
import { ALERT_KINDS, MONITOR_PATH, type AlertKind } from '../../shared/monitor.ts';
import type { CaptureEngine } from '../capture.ts';
import { checkSession, MONITOR_TICK_MS } from '../monitor.ts';

const MONITOR_BODY = {
  type: 'object', additionalProperties: false, required: ['kinds'],
  properties: { kinds: { type: 'array', uniqueItems: true, items: { enum: ALERT_KINDS } } },
} as const;

/**
 * Turns monitoring of the live capture on (or changes which alerts are on) and off. While on, alerts are worked out
 * every few seconds and kept in the session, and requests are summarised per minute.
 */
export async function monitorRoutes(app: FastifyInstance, deps: { engine: CaptureEngine }): Promise<void> {
  // The last request summarised, by number, for the session it was counted in.
  let counted = { sessionId: '', no: 0 };
  const timer = setInterval(() => {
    // A failed check is logged and the next tick tries again; it must never take the app down.
    try {
      const { session, rows } = deps.engine;
      if (!session?.monitor || !rows) return;
      if (counted.sessionId !== session.id) counted = { sessionId: session.id, no: 0 };
      counted.no = checkSession(session, rows.requests, rows.samples, counted.no);
    } catch (err) {
      app.log.error(err, 'Monitor check failed');
    }
  }, MONITOR_TICK_MS);
  app.addHook('onClose', async () => clearInterval(timer));

  const liveSession = () => {
    const session = deps.engine.session;
    return session?.status === SessionStatus.Recording ? session : null;
  };
  app.post<{ Body: { kinds: AlertKind[] } }>(MONITOR_PATH, { schema: { body: MONITOR_BODY } }, async (request, reply) => {
    const session = liveSession();
    if (!session) return reply.code(409).send({ message: 'Nothing is being captured.' });
    const at = Date.now() - Date.parse(session.startedAt);
    const running = session.monitor && session.monitor.until === undefined;
    session.monitor = { since: running ? session.monitor!.since : at, kinds: request.body.kinds, minutes: session.monitor?.minutes ?? [] };
    return session.monitor;
  });
  app.delete(MONITOR_PATH, async (_request, reply) => {
    const session = liveSession();
    if (!session?.monitor) return reply.code(409).send({ message: 'This stream is not being monitored.' });
    session.monitor.until = Date.now() - Date.parse(session.startedAt);
    return session.monitor;
  });
}
