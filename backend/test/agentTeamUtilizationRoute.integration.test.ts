import fs from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import type { AgentTeamUtilization } from '../src/claude/agentTeamUtilization.js';
import * as paths from '../src/projects/paths.js';

/**
 * Mirrors implementationQuestionAnswers.integration.test.ts's coverage of
 * GET /:id/loops/:loopId/implementation/completion, but for the sibling
 * agent-team-utilization artifact: a found-case (fixture file present,
 * returned as parsed JSON) and a 404-case (no file). Uses its own project id
 * under the shared test DATA_DIR per this repo's test-isolation convention,
 * and writes the fixture directly rather than driving a real Implementation
 * run, since the route only ever reads the file off disk.
 */
describe('GET /:id/loops/:loopId/implementation/agent-team-utilization', () => {
  const PROJECT_ID = 'test-agent-team-utilization-route';
  const LOOP_ID = 'loop-0001';
  let app: FastifyInstance;

  beforeAll(async () => {
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
    app = await buildServer();
    await app.ready();

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: PROJECT_ID, description: 'Fixture project for the agent-team-utilization route.' },
    });
    expect(createRes.statusCode).toBe(201);
  });

  afterAll(async () => {
    await app.close();
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
  });

  it('404s when no agent-team-utilization.json exists for the loop', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/projects/${PROJECT_ID}/loops/${LOOP_ID}/implementation/agent-team-utilization`,
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toMatch(/agent-team-utilization/);
  });

  it('returns the parsed JSON when agent-team-utilization.json exists', async () => {
    const fixture: AgentTeamUtilization = {
      proposedAgents: ['code-reviewer', 'test-writer'],
      invokedAgents: ['code-reviewer'],
      unusedAgents: ['test-writer'],
      unexpectedInvocations: ['general-purpose'],
      invocationCounts: { 'code-reviewer': 2, 'general-purpose': 1 },
      utilizationRate: 0.5,
    };

    await fs.mkdir(paths.implementationDir(PROJECT_ID, LOOP_ID), { recursive: true });
    await fs.writeFile(
      paths.implementationAgentTeamUtilizationPath(PROJECT_ID, LOOP_ID),
      JSON.stringify(fixture, null, 2),
      'utf8',
    );

    const res = await app.inject({
      method: 'GET',
      url: `/api/projects/${PROJECT_ID}/loops/${LOOP_ID}/implementation/agent-team-utilization`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(fixture);
  });
});
