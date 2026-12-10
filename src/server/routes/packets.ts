import { randomUUID } from 'node:crypto';
import { createReadStream, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { PacketsApi, PCAP_EXTENSION } from '../../shared/packets.ts';
import type { Session } from '../../shared/session.ts';
import { SESSIONS_FOLDER } from '../config.ts';
import { captureInterfaces, chooseInterface, findMergecap, mergePackets, packetCapture, packetFiles } from '../packets.ts';
import { listSaved } from '../saved.ts';

const INTERFACE_BODY = { type: 'object', additionalProperties: false, required: ['name'], properties: { name: { type: 'string', maxLength: 64 } } } as const;

export type PacketRouteDeps = { dataDir: string; session: () => Session | null };

/** The capture interface, and the headers-only packet file of a session for Wireshark. */
export async function packetRoutes(app: FastifyInstance, deps: PacketRouteDeps): Promise<void> {
  app.get(PacketsApi.interfaces, async () => captureInterfaces());
  app.post<{ Body: { name: string } }>(PacketsApi.interfaces, { schema: { body: INTERFACE_BODY } }, async (request, reply) =>
    (await chooseInterface(request.body.name)) ? { message: 'Changed' } : reply.code(404).send({ message: 'No such interface' }));
  app.get<{ Params: { file: string } }>(`${PacketsApi.exportFile}/:file`, async (request, reply) => {
    const id = request.params.file.endsWith(PCAP_EXTENSION) ? request.params.file.slice(0, -PCAP_EXTENSION.length) : '';
    // Only the live session or one from the saved list, so no other path is ever read.
    if (!id || (id !== deps.session()?.id && !listSaved(deps.dataDir).some((s) => s.id === id))) return reply.code(404).send({ message: 'No such session' });
    const folder = join(deps.dataDir, SESSIONS_FOLDER, id);
    const files = packetFiles(folder);
    if (!files.length) return reply.code(404).send({ message: 'No packets were saved for this session. They are saved once a stream server answers, while packets can be captured.' });
    const { tshark, reason } = packetCapture();
    if (!tshark) return reply.code(409).send({ message: reason });
    const mergecap = findMergecap(tshark);
    if (!mergecap) return reply.code(409).send({ message: 'mergecap, which joins the packet files, is not installed beside tshark. Reinstalling Wireshark adds it.' });
    // Joined into a file first, so a failure is an error answer instead of a cut-off download.
    const out = join(folder, `merged-${randomUUID()}${PCAP_EXTENSION}`);
    try {
      await mergePackets(mergecap, files, out);
    } catch (err) {
      rmSync(out, { force: true });
      return reply.code(500).send({ message: (err as Error).message });
    }
    const body = createReadStream(out).on('close', () => rmSync(out, { force: true }));
    return reply.type('application/x-pcapng').header('content-disposition', `attachment; filename="bitdog-${id}${PCAP_EXTENSION}"`).send(body);
  });
}
