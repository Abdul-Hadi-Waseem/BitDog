import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { LATEST_STILL, STILL_AT_HEADER, STILL_FILE, STILLS_PATH } from '../../shared/stills.ts';
import type { CaptureEngine } from '../capture.ts';
import { SESSIONS_FOLDER } from '../config.ts';
import { latestStill, Still } from '../stills.ts';

const JPEG = 'image/jpeg';

/** The newest still of the live capture, and the stills kept beside the session shown, live or saved. */
export async function stillsRoutes(app: FastifyInstance, deps: { engine: CaptureEngine; dataDir: string }): Promise<void> {
  app.get(`${STILLS_PATH}/${LATEST_STILL}`, async (_request, reply) => {
    const still = deps.engine.session && latestStill(deps.engine.session.id);
    if (!still) return reply.code(404).send({ message: 'No still yet' });
    return reply.type(JPEG).header('cache-control', 'no-store').header(STILL_AT_HEADER, String(still.at)).send(still.jpeg);
  });
  app.get<{ Params: { file: string } }>(`${STILLS_PATH}/:file`, async (request, reply) => {
    const { file } = request.params;
    const session = deps.engine.session;
    // Only a name the session lists, so nothing outside its stills folder can be read.
    if (!session || !STILL_FILE.test(file) || !session.stills?.some((s) => s.file === file)) return reply.code(404).send({ message: 'No such still' });
    try {
      return reply.type(JPEG).send(await readFile(join(deps.dataDir, SESSIONS_FOLDER, session.id, Still.folder, file)));
    } catch {
      return reply.code(404).send({ message: 'That still is not on this Mac any more.' });
    }
  });
}
