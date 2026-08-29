import fs from 'node:fs/promises';
import simpleGit from 'simple-git';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import { eventBus, type PipelineEvent } from '../src/events/bus.js';
import {
  configureAutoAdvance,
  registerStageHandler,
  startLoop,
  type StageRunResult,
} from '../src/orchestrator/orchestrator.js';
import * as paths from '../src/projects/paths.js';
import { waitForStatus } from './testHelpers.js';

// Route-level suite over the DELETE added to api/routes/projects.ts, driven
// through buildServer()/app.inject like remoteRoutes.integration.test.ts.
// This file owns its own project ids under test/.tmp-data and afterAll removes
// only those — never the shared DATA_DIR (vitest runs files in parallel).
//
// The point of most of these tests is the *refusals*: a delete is the only
// irreversible loss of user data in the app, so every guard has to be shown to
// actually leave the directory on disk.

const NAME_BASIC = 'Test Delete Basic';
const ID_BASIC = 'test-delete-basic';
const NAME_GIT = 'Test Delete Git';
const ID_GIT = 'test-delete-git';
const NAME_RUNNING = 'Test Delete Running';
const ID_RUNNING = 'test-delete-running';
const NAME_EVENTS = 'Test Delete Events';
const ID_EVENTS = 'test-delete-events';
const ALL_IDS = [ID_BASIC, ID_GIT, ID_RUNNING, ID_EVENTS];

async function createProject(app: FastifyInstance, name: string, id: string): Promise<void> {
  await fs.rm(paths.projectDir(id), { recursive: true, force: true });
  const res = await app.inject({
    method: 'POST',
    url: '/api/projects',
    payload: { name, description: 'delete fixture' },
  });
  expect(res.statusCode).toBe(201);
  expect(res.json().id).toBe(id);
}

async function exists(dir: string): Promise<boolean> {
  try {
    await fs.access(dir);
    return true;
  } catch {
    return false;
  }
}

let app: FastifyInstance;

describe('project delete: DELETE /api/projects/:id', () => {
  beforeEach(async () => {
    app = await buildServer();
  });

  afterAll(async () => {
    for (const id of ALL_IDS) {
      await fs.rm(paths.projectDir(id), { recursive: true, force: true });
    }
  });

  describe('refusals — nothing is removed', () => {
    it('404s an unknown project', async () => {
      const res = await app.inject({
        method: 'DELETE',
        url: '/api/projects/test-delete-nope',
        payload: { confirmName: 'whatever' },
      });
      expect(res.statusCode).toBe(404);
    });

    it('400s a traversal id without touching the filesystem', async () => {
      for (const bad of ['..', '%2e%2e', 'Foo', 'a_b']) {
        const res = await app.inject({
          method: 'DELETE',
          url: `/api/projects/${bad}`,
          payload: { confirmName: 'x' },
        });
        // Whatever the router does with the shape, it must never be a success.
        expect([400, 404]).toContain(res.statusCode);
      }
      // The data root is still there — the guard's whole purpose.
      expect(await exists(paths.projectsRoot())).toBe(true);
    });

    it('400s a confirmation that does not match, leaving the project intact', async () => {
      await createProject(app, NAME_BASIC, ID_BASIC);
      const res = await app.inject({
        method: 'DELETE',
        url: `/api/projects/${ID_BASIC}`,
        payload: { confirmName: 'Not The Name' },
      });
      expect(res.statusCode).toBe(400);
      expect(await exists(paths.projectDir(ID_BASIC))).toBe(true);
    });

    it('400s a missing confirmation body', async () => {
      await createProject(app, NAME_BASIC, ID_BASIC);
      const res = await app.inject({ method: 'DELETE', url: `/api/projects/${ID_BASIC}`, payload: {} });
      expect(res.statusCode).toBe(400);
      expect(await exists(paths.projectDir(ID_BASIC))).toBe(true);
    });

    it('409s while a stage is running, because that subprocess cannot be cancelled', async () => {
      await createProject(app, NAME_RUNNING, ID_RUNNING);

      // Hold the stage open so the project is genuinely `running` — the same
      // way autoAdvance.integration.test.ts drives a stage, rather than
      // hand-writing state.json.
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      configureAutoAdvance({ enabled: false, maxConcurrent: 2 });
      registerStageHandler('PLANNING', {
        async run(): Promise<StageRunResult> {
          await held;
          return { summary: 'done' };
        },
      });

      await startLoop(ID_RUNNING, { title: 'Idea', ideaMarkdown: '# Idea' });
      await app.inject({ method: 'POST', url: `/api/projects/${ID_RUNNING}/stage/start` });
      await waitForStatus(ID_RUNNING, (s) => s === 'running');

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/projects/${ID_RUNNING}`,
        payload: { confirmName: NAME_RUNNING },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().message).toMatch(/running/i);
      expect(await exists(paths.projectDir(ID_RUNNING))).toBe(true);

      release();
      await waitForStatus(ID_RUNNING, (s) => s !== 'running');
    });
  });

  describe('the delete itself', () => {
    it('removes the project and stops listing it', async () => {
      await createProject(app, NAME_BASIC, ID_BASIC);

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/projects/${ID_BASIC}`,
        payload: { confirmName: NAME_BASIC },
      });
      expect(res.statusCode).toBe(204);
      expect(await exists(paths.projectDir(ID_BASIC))).toBe(false);

      const listed = await app.inject({ method: 'GET', url: '/api/projects' });
      expect(listed.json().map((p: { id: string }) => p.id)).not.toContain(ID_BASIC);

      const fetched = await app.inject({ method: 'GET', url: `/api/projects/${ID_BASIC}` });
      expect(fetched.statusCode).toBe(404);
    });

    it('removes a code/ tree that is a real git repo with commits', async () => {
      // A path enumeration would leave .git behind; the recursive rm must not.
      await createProject(app, NAME_GIT, ID_GIT);
      const codeDir = paths.codeDir(ID_GIT);
      await fs.writeFile(`${codeDir}/file.txt`, 'hello', 'utf8');
      const git = simpleGit(codeDir);
      await git.add('.');
      await git.commit('seed');
      expect(await exists(`${codeDir}/.git`)).toBe(true);

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/projects/${ID_GIT}`,
        payload: { confirmName: NAME_GIT },
      });
      expect(res.statusCode).toBe(204);
      expect(await exists(paths.projectDir(ID_GIT))).toBe(false);
    });

    it('publishes project_deleted to still-attached subscribers, then drops them', async () => {
      await createProject(app, NAME_EVENTS, ID_EVENTS);

      const seen: PipelineEvent[] = [];
      eventBus.subscribe(ID_EVENTS, (e) => seen.push(e));
      expect(eventBus.listenerCount(ID_EVENTS)).toBeGreaterThan(0);

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/projects/${ID_EVENTS}`,
        payload: { confirmName: NAME_EVENTS },
      });
      expect(res.statusCode).toBe(204);

      // Published BEFORE the removal, while the subscriber was still attached —
      // publishing after removeAllListeners would mean nobody ever hears it.
      expect(seen.map((e) => e.type)).toContain('project_deleted');
      expect(eventBus.listenerCount(ID_EVENTS)).toBe(0);
    });

    it('404s the SSE stream for a deleted project so tabs stop reconnecting', async () => {
      const res = await app.inject({ method: 'GET', url: `/api/projects/${ID_EVENTS}/events` });
      expect(res.statusCode).toBe(404);
    });
  });
});
