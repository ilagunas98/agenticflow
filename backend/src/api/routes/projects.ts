import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  createProject,
  getProject,
  listProjects,
  ProjectAlreadyExistsError,
  ProjectNotFoundError,
} from '../../projects/projectStore.js';

const createProjectBody = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  techStack: z.string().optional(),
});

export async function projectsRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', async () => {
    return listProjects();
  });

  app.post('/', async (request, reply) => {
    const body = createProjectBody.parse(request.body);
    try {
      const project = await createProject(body);
      reply.code(201);
      return project;
    } catch (err) {
      if (err instanceof ProjectAlreadyExistsError) {
        throw app.httpErrors.conflict(err.message);
      }
      throw err;
    }
  });

  app.get('/:id', async (request) => {
    const { id } = request.params as { id: string };
    try {
      return await getProject(id);
    } catch (err) {
      if (err instanceof ProjectNotFoundError) {
        throw app.httpErrors.notFound(err.message);
      }
      throw err;
    }
  });
}
