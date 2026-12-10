import type { FastifyInstance } from 'fastify';
import { AbortCode, FAULT_ROLES, FAULTS_PATH, FaultAction, type FaultRule } from '../../shared/faults.ts';
import { RequestRole } from '../../shared/constants.ts';
import type { CaptureEngine } from '../capture.ts';

/** A rule as data. Generous upper bounds, so nothing sensible is refused. */
const RULE_BODY = {
  type: 'object', additionalProperties: false, required: ['target', 'role', 'action'],
  properties: {
    target: { type: 'string', minLength: 1, maxLength: 200 }, role: { enum: FAULT_ROLES }, action: { enum: Object.values(FaultAction) },
    from: { type: 'integer', minimum: 0 }, to: { type: 'integer', minimum: 0 }, urlIncludes: { type: 'string', minLength: 1, maxLength: 500 },
    count: { type: 'integer', minimum: 1, maximum: 10_000 }, durationS: { type: 'number', exclusiveMinimum: 0, maximum: 3600 },
    status: { type: 'integer', minimum: 400, maximum: 599 }, delayMs: { type: 'integer', minimum: 1, maximum: 120_000 }, abort: { enum: Object.values(AbortCode) },
    stallS: { type: 'number', exclusiveMinimum: 0, maximum: 600 }, bytes: { type: 'integer', minimum: 0, maximum: 64 * 1024 * 1024 },
  },
  // Each action needs its own setting; a stalled playlist can only be a playlist.
  oneOf: [
    { properties: { action: { const: FaultAction.Status } }, required: ['status'] },
    { properties: { action: { const: FaultAction.Delay } }, required: ['delayMs'] },
    { properties: { action: { const: FaultAction.Abort } }, required: ['abort'] },
    { properties: { action: { const: FaultAction.StallPlaylist }, role: { const: RequestRole.Playlist } }, required: ['stallS'] },
    { properties: { action: { const: FaultAction.Truncate } }, required: ['bytes'] },
  ],
} as const;

/** Adds and removes fault rules on the page being captured. The rules and every injected fault travel with the session. */
export async function faultsRoutes(app: FastifyInstance, deps: { engine: CaptureEngine }): Promise<void> {
  app.post<{ Body: FaultRule }>(FAULTS_PATH, { schema: { body: RULE_BODY } }, async (request, reply) => {
    const faults = deps.engine.faults;
    if (typeof faults === 'string') return reply.code(409).send({ message: faults });
    return faults.add(request.body);
  });
  app.delete<{ Params: { id: string } }>(`${FAULTS_PATH}/:id`, async (request, reply) => {
    const faults = deps.engine.faults;
    if (typeof faults === 'string') return reply.code(409).send({ message: faults });
    return (await faults.remove(request.params.id)) ? { message: 'Removed' } : reply.code(404).send({ message: 'No such rule' });
  });
}
