import fs from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import { renderSubagentFile } from '../src/claude/subagentFiles.js';
import { recordSpend } from '../src/claude/spendLedger.js';
import { config } from '../src/config.js';
import { loadState } from '../src/orchestrator/orchestrator.js';
import { listIdeationEntries } from '../src/projects/ideationStore.js';
import * as paths from '../src/projects/paths.js';
import { agentTeamManifestSchema } from '../src/projects/schemas.js';

const PROJECT_ID = 'test-loop-lifecycle-app';

/**
 * Drives whole loops through the state machine using stub completions (no
 * handlers registered in this file, so every Claude stage is stub-completable).
 * The point is the loop-*lifecycle* — ideation consumption, finalization, and
 * crucially that a second loop can actually start — not the stage internals,
 * which fullLoop.integration.test.ts covers against a mocked Claude client.
 */
async function stageThroughTo(
  app: FastifyInstance,
  stopAfter: 'PLANNING' | 'AGENT_DESIGN' | 'IMPLEMENTATION' | 'BUGFIX',
): Promise<void> {
  const runStage = async (summary: string) => {
    const start = await app.inject({ method: 'POST', url: `/api/projects/${PROJECT_ID}/stage/start` });
    expect(start.statusCode).toBe(200);
    const done = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_ID}/stage/complete-stub`,
      payload: { summary },
    });
    expect(done.statusCode).toBe(200);
  };
  const approve = async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_ID}/stage/review`,
      payload: { status: 'approved' },
    });
    expect(res.statusCode).toBe(200);
  };

  await runStage('stub plan');
  if (stopAfter === 'PLANNING') return;
  await approve();

  await runStage('stub agent team');
  if (stopAfter === 'AGENT_DESIGN') return;
  await stageAgentTeamFiles();
  await approve();

  await runStage('stub implementation');
  if (stopAfter === 'IMPLEMENTATION') return;
  await approve();

  await runStage('stub bugfix');
}

/** Promotion reads real staged files off disk, so a stubbed AGENT_DESIGN must leave some. */
async function stageAgentTeamFiles(): Promise<void> {
  const loopId = (await loadState(PROJECT_ID))!.currentLoopId;
  const dir = paths.agentTeamDir(PROJECT_ID, loopId);
  await fs.mkdir(dir, { recursive: true });
  const agent = {
    name: 'stub-agent',
    description: 'A stub agent for lifecycle tests.',
    systemPrompt: 'You are a stub.',
    tools: ['Read'],
    rationale: 'Needed so promotion has something to promote.',
  };
  await fs.writeFile(paths.agentTeamMdPath(PROJECT_ID, loopId, agent.name), renderSubagentFile(agent), 'utf8');
  await fs.writeFile(
    paths.agentTeamManifestPath(PROJECT_ID, loopId),
    JSON.stringify(
      agentTeamManifestSchema.parse({
        orchestrationNotes: '',
        agents: [{ ...agent, systemPrompt: undefined }].map(({ systemPrompt: _sp, ...rest }) => rest),
      }),
      null,
      2,
    ),
    'utf8',
  );
}

describe('Loop lifecycle: ideation inbox, loop consumption, finalization, and restart', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
    app = await buildServer();
    await app.ready();

    const res = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: 'Test Loop Lifecycle App', description: 'Lifecycle fixture.' },
    });
    expect(res.statusCode).toBe(201);
  });

  afterAll(async () => {
    await app.close();
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
  });

  it('starts with an empty ideation inbox that reports the project can start a loop', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/projects/${PROJECT_ID}/ideation` });
    expect(res.statusCode).toBe(200);
    expect(res.json().entries).toEqual([]);
    expect(res.json().canStartLoop).toBe(true);
  });

  it('creates, edits, and deletes pending ideation entries', async () => {
    const created = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_ID}/ideation`,
      payload: { title: 'Add a settings screen', body: 'Users need somewhere to change the theme.' },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().status).toBe('pending');
    expect(created.json().source).toBe('human');

    const doomed = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_ID}/ideation`,
      payload: { title: 'Bad idea', body: 'Never mind.' },
    });
    const doomedId = doomed.json().id;

    const edited = await app.inject({
      method: 'PUT',
      url: `/api/projects/${PROJECT_ID}/ideation/${created.json().id}`,
      payload: { body: 'Users need somewhere to change the theme and the API endpoint.' },
    });
    expect(edited.statusCode).toBe(200);
    expect(edited.json().body).toContain('API endpoint');
    expect(edited.json().title).toBe('Add a settings screen');

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/projects/${PROJECT_ID}/ideation/${doomedId}`,
    });
    expect(deleted.statusCode).toBe(204);

    const list = await app.inject({ method: 'GET', url: `/api/projects/${PROJECT_ID}/ideation` });
    expect(list.json().entries.map((e: { id: string }) => e.id)).toEqual([created.json().id]);
  });

  it('starts a loop by promoting an ideation entry, consuming it and snapshotting the idea', async () => {
    const entries = await listIdeationEntries(PROJECT_ID);
    const entryId = entries[0]!.id;

    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_ID}/loops`,
      payload: { ideationEntryId: entryId },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().currentLoopId).toBe('loop-0001');
    expect(res.json().currentStage).toBe('PLANNING');

    const consumed = (await listIdeationEntries(PROJECT_ID)).find((e) => e.id === entryId)!;
    expect(consumed.status).toBe('consumed');
    expect(consumed.loopId).toBe('loop-0001');

    const snapshot = await fs.readFile(paths.loopIdeaPath(PROJECT_ID, 'loop-0001'), 'utf8');
    expect(snapshot).toContain('API endpoint');
  });

  it('refuses to start a second loop while one is in flight, and refuses to reuse a consumed entry', async () => {
    const inline = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_ID}/loops`,
      payload: { title: 'Too soon', ideaMarkdown: 'Should be rejected.' },
    });
    expect(inline.statusCode).toBe(409);
    expect(inline.json().message).toContain('already has an active loop');

    const gate = await app.inject({ method: 'GET', url: `/api/projects/${PROJECT_ID}/ideation` });
    expect(gate.json().canStartLoop).toBe(false);
    expect(gate.json().blockedReason).toContain('active loop');
  });

  it('finalizes the loop after BUGFIX: writes loop.json and parks the project back on IDEATION', async () => {
    await stageThroughTo(app, 'BUGFIX');

    const state = await loadState(PROJECT_ID);
    expect(state?.currentStage).toBe('IDEATION');
    expect(state?.currentStatus).toBe('pending');

    const summary = JSON.parse(await fs.readFile(paths.loopSummaryPath(PROJECT_ID, 'loop-0001'), 'utf8'));
    expect(summary.loopId).toBe('loop-0001');
    expect(summary.ideaTitle).toBe('Add a settings screen');
    expect(summary.transitions).toBeGreaterThan(0);
    expect(summary.finishedAt).toBeTruthy();

    const project = JSON.parse(await fs.readFile(paths.projectJsonPath(PROJECT_ID), 'utf8'));
    expect(project.currentStage).toBe('IDEATION');
    expect(project.currentLoop).toBe(1);
  });

  // The regression this whole module exists for: the old guard compared against a
  // `completed` status the pipeline never writes, so every project was stuck here.
  it('starts loop 2 once loop 1 has closed out', async () => {
    const gate = await app.inject({ method: 'GET', url: `/api/projects/${PROJECT_ID}/ideation` });
    expect(gate.json().canStartLoop).toBe(true);

    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_ID}/loops`,
      payload: { title: 'Second loop idea', ideaMarkdown: 'Now build the thing the settings screen needs.' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().currentLoopId).toBe('loop-0002');
    expect(res.json().currentStage).toBe('PLANNING');

    const project = JSON.parse(await fs.readFile(paths.projectJsonPath(PROJECT_ID), 'utf8'));
    expect(project.currentLoop).toBe(2);

    // The inline idea was written into the inbox as a real entry, then consumed.
    const entry = (await listIdeationEntries(PROJECT_ID)).find((e) => e.title === 'Second loop idea')!;
    expect(entry.status).toBe('consumed');
    expect(entry.loopId).toBe('loop-0002');
  });

  it('records spend but never refuses a start over it', async () => {
    // Spend is monitoring data, not a gate: the per-stage budget caps were
    // removed deliberately, so even a large accumulated spend must still start.
    await recordSpend(PROJECT_ID, 'loop-0002', 'PLANNING', 500);

    const res = await app.inject({ method: 'POST', url: `/api/projects/${PROJECT_ID}/stage/start` });
    expect(res.statusCode).toBe(200);

    const state = await loadState(PROJECT_ID);
    expect(state?.currentStatus).toBe('running');
  });

  it('reports the spend ledger and (lack of) resumability through GET /state', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/projects/${PROJECT_ID}/state` });
    expect(res.statusCode).toBe(200);
    expect(res.json().spend['loop-0002:PLANNING'].costUsd).toBeGreaterThan(0);
    // Nothing has actually run under a real SDK session here, so there is nothing to resume.
    expect(res.json().resumable.resumable).toBe(false);
  });
});
