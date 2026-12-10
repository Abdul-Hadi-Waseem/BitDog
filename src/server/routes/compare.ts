import type { FastifyInstance } from 'fastify';
import { COMPARE_API, compareSessions, type CompareResult, type ComparedSide } from '../../shared/diff.ts';
import type { Session } from '../../shared/session.ts';
import { lightRequest } from '../../shared/wire.ts';
import { loadSaved } from '../saved.ts';

const GONE = 'That session is not on this Mac any more.';
const side = ({ id, startedAt, input }: Session): ComparedSide => ({ id, startedAt, url: input.url });

/** Session diff over saved sessions. Ids are checked against the saved list by `loadSaved`, so no path can escape it. */
export async function compareRoutes(app: FastifyInstance, deps: { dataDir: string }): Promise<void> {
  app.get<{ Params: { a: string; b: string } }>(`${COMPARE_API}/:a/:b`, async (request, reply) => {
    const [a, b] = [loadSaved(deps.dataDir, request.params.a), loadSaved(deps.dataDir, request.params.b)];
    if (!a || !b) return reply.code(404).send({ message: GONE });
    const diff = compareSessions({ session: a.session, ...a.capture }, { session: b.session, ...b.capture });
    return { a: side(a.session), b: side(b.session), diff } satisfies CompareResult;
  });
  // One request of either saved session, without its body, for the evidence a difference points at.
  app.get<{ Params: { id: string; no: string } }>(`${COMPARE_API}/:id/requests/:no`, async (request, reply) => {
    const saved = loadSaved(deps.dataDir, request.params.id);
    const found = saved?.request(Number(request.params.no));
    return found ? lightRequest(found) : reply.code(404).send({ message: 'No such request' });
  });
}
