import type { FastifyInstance } from 'fastify';
import { eventBus, type PipelineEvent } from '../../events/bus.js';
import { projectExists } from '../../projects/projectStore.js';
import { isSafeProjectId } from '../../utils/ids.js';

export async function eventsRoutes(app: FastifyInstance): Promise<void> {
  app.get('/:id/events', async (request, reply) => {
    const { id } = request.params as { id: string };

    // Must precede the raw writeHead below — once a 200 is on the wire it can't
    // be taken back. Per the EventSource spec a non-200 response fails the
    // connection *permanently* rather than triggering a reconnect, so this is
    // what stops a tab that was backgrounded during a delete from reconnecting
    // to a dead project id forever. The `project_deleted` event is the graceful
    // path; this is the safety net.
    if (!isSafeProjectId(id) || !(await projectExists(id))) {
      throw app.httpErrors.notFound(`Project not found: ${id}`);
    }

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
