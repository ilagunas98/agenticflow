import fs from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { parseSubagentFile, renderSubagentFile } from '../../claude/subagentFiles.js';
import { readLoopIdeaSnapshot } from '../../orchestrator/loopLifecycle.js';
import { loadState } from '../../orchestrator/orchestrator.js';
import * as paths from '../../projects/paths.js';
import { agentTeamManifestSchema, implementationCompletionSchema } from '../../projects/schemas.js';
import { readFrontmatterDoc } from '../../utils/markdown.js';

async function readIfExists(p: string): Promise<string | undefined> {
  try {
    return await fs.readFile(p, 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * Normalizes `plan.md`'s `openQuestions` frontmatter into the current
 * `{question, options}` shape for the API response. This is the ONLY place
 * backward compatibility for legacy plain-string `openQuestions` (written
 * before this loop's schema change) is handled — the on-disk file itself is
 * never rewritten.
 */
function normalizeOpenQuestions(raw: unknown): Array<{ question: string; options: string[] }> {
  if (!Array.isArray(raw)) return [];
  return raw.map((entry) => {
    if (typeof entry === 'string') return { question: entry, options: [] };
    const obj = (entry ?? {}) as { question?: unknown; options?: unknown };
    return {
      question: typeof obj.question === 'string' ? obj.question : '',
      options: Array.isArray(obj.options) ? obj.options.filter((o): o is string => typeof o === 'string') : [],
    };
  });
}

const editAgentBody = z.object({
  description: z.string().min(1),
  systemPrompt: z.string().min(1),
  tools: z.array(z.string()).optional(),
  model: z.string().optional(),
  maxTurns: z.number().int().positive().optional(),
  permissionMode: z.string().optional(),
  rationale: z.string().min(1).optional(),
});

/**
 * Artifact-reading (and, for the staged agent team, editing) routes for a
 * loop's review-gate documents: the plan, the staged subagent team, the
 * implementation diff/completion, and the bugfix report.
 */
export async function loopsRoutes(app: FastifyInstance): Promise<void> {
  app.get('/:id/loops/:loopId/idea', async (request, reply) => {
    const { id, loopId } = request.params as { id: string; loopId: string };
    const snapshot = await readLoopIdeaSnapshot(id, loopId);
    if (!snapshot) {
      reply.code(404);
      return { error: 'No idea snapshot found for this loop.' };
    }
    return snapshot;
  });

  app.get('/:id/loops/:loopId/plan', async (request, reply) => {
    const { id, loopId } = request.params as { id: string; loopId: string };
    const raw = await readIfExists(paths.planMdPath(id, loopId));
    if (!raw) {
      reply.code(404);
      return { error: 'No plan found for this loop.' };
    }
    const { data, content } = readFrontmatterDoc<Record<string, unknown>>(raw);
    const frontmatter = { ...data, openQuestions: normalizeOpenQuestions(data.openQuestions) };
    return { frontmatter, markdown: content };
  });

  app.get('/:id/loops/:loopId/agent-team', async (request, reply) => {
    const { id, loopId } = request.params as { id: string; loopId: string };
    const manifestRaw = await readIfExists(paths.agentTeamManifestPath(id, loopId));
    if (!manifestRaw) {
      reply.code(404);
      return { error: 'No staged agent team found for this loop.' };
    }
    const manifest = agentTeamManifestSchema.parse(JSON.parse(manifestRaw));

    const agents = await Promise.all(
      manifest.agents.map(async (agent) => {
        const raw = await readIfExists(paths.agentTeamMdPath(id, loopId, agent.name));
        const systemPrompt = raw ? parseSubagentFile(raw).systemPrompt : '';
        return { ...agent, systemPrompt };
      }),
    );

    return { orchestrationNotes: manifest.orchestrationNotes, agents, openQuestions: manifest.openQuestions };
  });

  app.put('/:id/loops/:loopId/agent-team/:name', async (request, reply) => {
    const { id, loopId, name } = request.params as { id: string; loopId: string; name: string };
    const body = editAgentBody.parse(request.body);

    const state = await loadState(id);
    if (
      !state ||
      state.currentLoopId !== loopId ||
      state.currentStage !== 'AGENT_DESIGN_REVIEW' ||
      state.currentStatus !== 'awaiting_review'
    ) {
      reply.code(409);
      return { error: 'The staged agent team can only be edited while AGENT_DESIGN_REVIEW is awaiting review.' };
    }

    const mdPath = paths.agentTeamMdPath(id, loopId, name);
    if (!(await readIfExists(mdPath))) {
      reply.code(404);
      return { error: `No staged agent named "${name}" found for this loop.` };
    }

    const manifestPath = paths.agentTeamManifestPath(id, loopId);
    const manifest = agentTeamManifestSchema.parse(JSON.parse((await fs.readFile(manifestPath, 'utf8'))));
    const idx = manifest.agents.findIndex((a) => a.name === name);
    if (idx === -1) {
      reply.code(404);
      return { error: `No staged agent named "${name}" found in the manifest.` };
    }

    const updatedEntry = {
      name,
      description: body.description,
      tools: body.tools,
      model: body.model,
      maxTurns: body.maxTurns,
      permissionMode: body.permissionMode,
      rationale: body.rationale ?? manifest.agents[idx]!.rationale,
    };
    manifest.agents[idx] = updatedEntry;

    await fs.writeFile(
      mdPath,
      renderSubagentFile({ name, description: body.description, systemPrompt: body.systemPrompt, tools: body.tools, model: body.model, maxTurns: body.maxTurns, permissionMode: body.permissionMode }),
      'utf8',
    );
    await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    return { ...updatedEntry, systemPrompt: body.systemPrompt };
  });

  app.get('/:id/loops/:loopId/implementation/diff', async (request, reply) => {
    const { id, loopId } = request.params as { id: string; loopId: string };
    const raw = await readIfExists(paths.implementationChangesDiffPath(id, loopId));
    if (raw === undefined) {
      reply.code(404);
      return { error: 'No implementation diff found for this loop.' };
    }
    reply.type('text/plain');
    return raw;
  });

  app.get('/:id/loops/:loopId/implementation/completion', async (request, reply) => {
    const { id, loopId } = request.params as { id: string; loopId: string };
    const raw = await readIfExists(paths.implementationCompletionPath(id, loopId));
    if (!raw) {
      reply.code(404);
      return { error: 'No implementation completion report found for this loop.' };
    }
    return implementationCompletionSchema.parse(JSON.parse(raw));
  });

  app.get('/:id/loops/:loopId/implementation/agent-team-utilization', async (request, reply) => {
    const { id, loopId } = request.params as { id: string; loopId: string };
    const raw = await readIfExists(paths.implementationAgentTeamUtilizationPath(id, loopId));
    if (!raw) {
      reply.code(404);
      return { error: 'No agent-team-utilization report found for this loop.' };
    }
    return JSON.parse(raw);
  });

  app.get('/:id/loops/:loopId/bugfix/report', async (request, reply) => {
    const { id, loopId } = request.params as { id: string; loopId: string };
    const raw = await readIfExists(paths.bugfixReportPath(id, loopId));
    if (!raw) {
      reply.code(404);
      return { error: 'No bug-fix report found for this loop.' };
    }
    const { data, content } = readFrontmatterDoc(raw);
    return { frontmatter: data, markdown: content };
  });
}
