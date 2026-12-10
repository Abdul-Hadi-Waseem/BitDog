import { DATA_DIR, DEV_PORT } from './config.ts';
import { startServer } from './server.ts';

/** `npm run dev:server`: the engine without the desktop window. Vite serves the dashboard and passes /api here. */
const server = await startServer({ dataDir: DATA_DIR, port: DEV_PORT });
console.log(`BitDog engine on ${server.url}`);
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void server.close().then(() => process.exit(0)));
