import { buildServer } from '../src/api/server.js';
import { config } from '../src/config.js';

/**
 * The API with NO stage handlers registered, so every Claude stage is completable
 * via `POST /stage/complete-stub` instead of spawning a real subprocess. Lets you
 * drive whole loops through the real HTTP surface — review gates, promotion, loop
 * finalization and restart — at zero cost.
 *
 *   PORT=4199 DATA_DIR=./scratch npm run dev:stub --workspace backend
 */
const app = await buildServer();
await app.listen({ port: config.port, host: '0.0.0.0' });
console.log(`stub pipeline server listening on ${config.port} (data: ${config.dataDir})`);
