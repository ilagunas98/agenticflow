import { buildServer } from './api/server.js';
import { config } from './config.js';
import { registerStageHandler, recoverAll } from './orchestrator/orchestrator.js';
import { PlanningStageHandler } from './orchestrator/stages/planning.js';
import { listProjects } from './projects/projectStore.js';
import { logger } from './utils/logger.js';

async function main(): Promise<void> {
  registerStageHandler('PLANNING', new PlanningStageHandler());

  const projects = await listProjects();
  await recoverAll(projects.map((p) => p.id));

  const app = await buildServer();
  await app.listen({ port: config.port, host: '0.0.0.0' });
  logger.info({ port: config.port, projects: projects.length }, 'server started');
}

main().catch((err) => {
  logger.error(err, 'fatal startup error');
  process.exit(1);
});
