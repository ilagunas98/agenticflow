import cors from '@fastify/cors';
import sensible from '@fastify/sensible';
import Fastify, { type FastifyInstance } from 'fastify';
import { config } from '../config.js';
import { projectsRoutes } from './routes/projects.js';
import { pipelineRoutes } from './routes/pipeline.js';
import { eventsRoutes } from './routes/events.js';

export async function buildServer(): Promise<FastifyInstance> {
  const app = Fastify({ logger: process.env.NODE_ENV !== 'test' });

  await app.register(cors, { origin: true });
  await app.register(sensible);

  app.addHook('onRequest', async (request, reply) => {
    if (!config.authToken) return; // auth disabled for local dev when unset
    if (request.routeOptions.url === '/health') return;
    const header = request.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : undefined;
    if (token !== config.authToken) {
      reply.code(401);
      throw app.httpErrors.unauthorized('Invalid or missing bearer token');
    }
  });

  app.get('/health', async () => ({ status: 'ok' }));

  await app.register(projectsRoutes, { prefix: '/api/projects' });
  await app.register(pipelineRoutes, { prefix: '/api/projects' });
  await app.register(eventsRoutes, { prefix: '/api/projects' });

  return app;
}
