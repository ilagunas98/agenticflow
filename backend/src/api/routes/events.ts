import type { FastifyInstance } from 'fastify';
import { eventBus, type PipelineEvent } from '../../events/bus.js';

export async function eventsRoutes(app: FastifyInstance): Promise<void> {
  app.get('/:id/events', async (request, reply) => {
    const { id } = request.params as { id: string };

    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    reply.raw.write(': connected\n\n');

    const send = (event: PipelineEvent) => {
      reply.raw.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    };

    const unsubscribe = eventBus.subscribe(id, send);

    const heartbeat = setInterval(() => {
      reply.raw.write(': heartbeat\n\n');
    }, 25_000);

    request.raw.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });

    // Keep the handler open; Fastify won't send its own response since we
    // wrote the head/body directly to the raw stream above.
    await new Promise<void>((resolve) => {
      request.raw.on('close', resolve);
    });
  });
}
