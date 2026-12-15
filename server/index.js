// Entry point: serves the API under /api and the PWA from /public (Docker and `npm start`).
import { startServer } from './app.js';

const app = await startServer();
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, async () => { await app.close(); process.exit(0); });
}
