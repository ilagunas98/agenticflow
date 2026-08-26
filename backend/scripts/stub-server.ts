import { buildServer } from '../src/api/server.js';
import { config } from '../src/config.js';
import { configureAutoAdvance } from '../src/orchestrator/orchestrator.js';

/**
 * The API with NO stage handlers registered, so every Claude stage is completable
 * via `POST /stage/complete-stub` instead of spawning a real subprocess. Lets you
 * drive whole loops through the real HTTP surface — review gates, promotion, loop
 * finalization and restart — at zero cost.
 *
 *   PORT=4199 DATA_DIR=./scratch npm run dev:stub --workspace backend
 *
 * Honours AUTO_ADVANCE like the real server, so chaining can be exercised here
 * too. Pass AUTO_ADVANCE=false when you want to drive each stage by hand.
 */
configureAutoAdvance({ enabled: config.autoAdvance, maxConcurrent: config.maxConcurrentStageRuns });

const app = await buildServer();
await app.listen({ port: config.port, host: '0.0.0.0' });
console.log(`stub pipeline server listening on ${config.port} (data: ${config.dataDir})`);
