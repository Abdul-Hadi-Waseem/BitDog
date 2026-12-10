import type { FastifyInstance } from 'fastify';
import { BUNDLE_EXTENSION, BundleApi, BundleLimits, type BundleOptions } from '../../shared/bundle.ts';
import { BundleError, exportBundle, importBundle, previewBundle } from '../bundle.ts';

const OPTIONS_QUERY = { type: 'object', additionalProperties: false, properties: { includePackets: { type: 'boolean' }, hideIps: { type: 'boolean' } } } as const;
const IMPORT_QUERY = { type: 'object', additionalProperties: false, required: ['name'], properties: { name: { type: 'string', maxLength: 255 } } } as const;
const BINARY = 'application/octet-stream';

type Options = { Params: { id: string }; Querystring: Partial<BundleOptions> };
const optionsOf = ({ includePackets = false, hideIps = false }: Partial<BundleOptions>): BundleOptions => ({ includePackets, hideIps });

/** Evidence bundles. Ids are checked against the saved list by `loadSaved`, so no path can escape it. */
export async function bundleRoutes(app: FastifyInstance, deps: { dataDir: string }): Promise<void> {
  // Only this plugin takes a binary body, and only up to the bundle limit.
  app.addContentTypeParser(BINARY, { parseAs: 'buffer', bodyLimit: BundleLimits.compressedBytes }, (_request, body, done) => done(null, body));
  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof BundleError) return reply.code(400).send({ message: err.message });
    throw err;
  });
  app.get<Options>(`${BundleApi.preview}/:id`, { schema: { querystring: OPTIONS_QUERY } }, async (request) => previewBundle(deps.dataDir, request.params.id, optionsOf(request.query)));
  app.get<Options>(`${BundleApi.export}/:id`, { schema: { querystring: OPTIONS_QUERY } }, async (request, reply) => {
    const { file } = exportBundle(deps.dataDir, request.params.id, optionsOf(request.query));
    return reply.type('application/gzip').header('content-disposition', `attachment; filename="${request.params.id}${BUNDLE_EXTENSION}"`).send(file);
  });
  app.post<{ Querystring: { name: string }; Body: Buffer }>(BundleApi.import, { bodyLimit: BundleLimits.compressedBytes, schema: { querystring: IMPORT_QUERY } }, async (request, reply) => {
    if (!Buffer.isBuffer(request.body)) return reply.code(415).send({ message: `Send the file as ${BINARY}.` });
    return { id: importBundle(deps.dataDir, request.body, request.query.name) };
  });
}
