import cors from '@fastify/cors';
import sensible from '@fastify/sensible';
import Fastify, { type FastifyInstance } from 'fastify';
import { config } from '../config.js';
import { projectsRoutes } from './routes/projects.js';
import { pipelineRoutes } from './routes/pipeline.js';
import { eventsRoutes } from './routes/events.js';
import { loopsRoutes } from './routes/loops.js';
import { knowledgeRoutes } from './routes/knowledge.js';
import { ideationRoutes } from './routes/ideation.js';
import { remoteRoutes } from './routes/remote.js';
import { usageRoutes } from './routes/usage.js';
import { retentionRoutes } from './routes/retention.js';
import { scheduleRoutes } from './routes/schedule.js';
import { autonomousRoutes } from './routes/autonomous.js';
import { updateRoutes } from './routes/update.js';

export async function buildServer(): Promise<FastifyInstance> {
  const app = Fastify({ logger: process.env.NODE_ENV !== 'test' });

  await app.register(cors, { origin: true });
  await app.register(sensible);

  app.addHook('onRequest', async (request, reply) => {
    if (!config.authToken) return; // auth disabled for local dev when unset
    if (request.routeOptions.url === '/health') return;
    const header = request.headers.authorization;
    const headerToken = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : undefined;
    // EventSource (the SSE route) can't send custom headers from the browser, so it's the one
    // place we also accept the token as a query param.
    const isEventsRoute = request.routeOptions.url === '/api/projects/:id/events';
    const queryToken = isEventsRoute ? (request.query as { token?: string })?.token : undefined;
    const token = headerToken ?? queryToken;
    if (token !== config.authToken) {
      reply.code(401);
      throw app.httpErrors.unauthorized('Invalid or missing bearer token');
    }
  });

  app.get('/health', async () => ({ status: 'ok' }));

  await app.register(projectsRoutes, { prefix: '/api/projects' });
  await app.register(pipelineRoutes, { prefix: '/api/projects' });
  await app.register(eventsRoutes, { prefix: '/api/projects' });
  await app.register(loopsRoutes, { prefix: '/api/projects' });
  await app.register(knowledgeRoutes, { prefix: '/api/projects' });
  await app.register(ideationRoutes, { prefix: '/api/projects' });
  await app.register(remoteRoutes, { prefix: '/api/projects' });
  await app.register(retentionRoutes, { prefix: '/api/projects' });
  await app.register(scheduleRoutes, { prefix: '/api/projects' });
  await app.register(autonomousRoutes, { prefix: '/api/projects' });
  // App-level rather than per-project: this one is about the server itself.
  await app.register(updateRoutes, { prefix: '/api/app' });
  await app.register(usageRoutes, { prefix: '/api/app' });

  return app;
}
