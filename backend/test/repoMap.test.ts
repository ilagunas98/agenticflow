import fs from 'node:fs/promises';
import path from 'node:path';
import simpleGit from 'simple-git';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeClient, type QueryFn } from '../src/claude/client.js';
import {
  formatRepoMap,
  refreshRepoMap,
  registerRepoMapGenerator,
  RepoMapGenerator,
} from '../src/claude/repoMapGenerator.js';
import { SUBMIT_REPO_MAP_MCP_NAME, SUBMIT_REPO_MAP_TOOL } from '../src/claude/tools/submissionTools.js';
import {
  buildMechanicalRepoMap,
  ensureRepoMap,
  isRepoMapStale,
  readRepoMap,
} from '../src/knowledge/repoMap.js';
import * as paths from '../src/projects/paths.js';
import { createProject } from '../src/projects/projectStore.js';

// Covers knowledge/repoMap.ts and claude/repoMapGenerator.ts. The map exists to
// stop each cold stage re-surveying code/, so the properties that matter are:
// it is always available (never blocks or fails a stage), it notices when the
// tree has moved on, and every generator failure lands on the mechanical map.
// Every Claude call is stubbed — this file never spawns a subprocess.

const PROJECT_ID = 'test-repo-map-app';

async function writeCodeFile(rel: string, body: string): Promise<void> {
  const full = path.join(paths.codeDir(PROJECT_ID), rel);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, body, 'utf8');
}

async function commitAll(message: string): Promise<void> {
  const git = simpleGit(paths.codeDir(PROJECT_ID));
  await git.add('.');
  await git.commit(message);
}

/** A stubbed run that calls submit_repo_map via the in-process MCP server. */
function generatorCalling(submission: Record<string, unknown>): RepoMapGenerator {
  const queryFn: QueryFn = async function* ({ options }) {
    // Same shape releaseNotes.test.ts uses to reach an in-process SDK MCP tool.
    const server = (options as any)?.mcpServers?.submissions;
    const registered = server?.instance?._registeredTools?.[SUBMIT_REPO_MAP_TOOL];
    if (!registered) throw new Error('test setup error: submit_repo_map not registered');
    await registered.handler(submission, {});
    yield {
      type: 'result',
      subtype: 'success',
      session_id: 'fake-repo-map',
      total_cost_usd: 0.001,
      num_turns: 1,
      result: 'done',
      usage: {},
      modelUsage: {},
    } as never;
  };
  return new RepoMapGenerator(new ClaudeClient(queryFn));
}

describe('repo map: knowledge/repoMap.ts + claude/repoMapGenerator.ts', () => {
  beforeAll(async () => {
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
    await createProject({ name: 'Test Repo Map App', description: 'Repo map fixture.' });
    await writeCodeFile('package.json', JSON.stringify({ name: 'fixture', scripts: { test: 'vitest' } }));
    await writeCodeFile('src/index.ts', 'export const main = () => 1;\n');
    await writeCodeFile('src/widget.ts', `export const widget = () => {\n${'  // body\n'.repeat(40)}};\n`);
    await commitAll('initial');
  });

  afterAll(async () => {
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
  });

  beforeEach(() => {
    // Each test decides for itself whether a generator is registered.
    registerRepoMapGenerator(undefined as unknown as RepoMapGenerator);
  });

  describe('the mechanical map', () => {
    it('describes the tree from git alone, with no model call', async () => {
      const map = await buildMechanicalRepoMap(PROJECT_ID);
      expect(map).toContain('# Repository map');
      expect(map).toContain('## Layout');
      expect(map).toContain('`src/`');
      expect(map).toContain('package.json');
      expect(map).toContain('src/widget.ts');
    });

    it('reports tracked files, not just uncommitted ones', async () => {
      // The whole checked-in tree is the point: after a stage commits its work,
      // a map built from uncommitted paths alone would be empty.
      const map = await buildMechanicalRepoMap(PROJECT_ID);
      expect(map).toContain('src/index.ts');
      expect(map).toMatch(/\d+ tracked files/);
    });

    it('surfaces the package scripts a contributor needs', async () => {
      const map = await buildMechanicalRepoMap(PROJECT_ID);
      expect(map).toContain('`test`');
    });
  });

  describe('staleness', () => {
    it('is fresh immediately after a refresh', async () => {
      await refreshRepoMap(PROJECT_ID);
      expect(await isRepoMapStale(PROJECT_ID)).toBe(false);
    });

    it('goes stale when a commit lands', async () => {
      await refreshRepoMap(PROJECT_ID);
      await writeCodeFile('src/extra.ts', 'export const extra = 2;\n');
      await commitAll('add extra');
      expect(await isRepoMapStale(PROJECT_ID)).toBe(true);
    });

    it('goes stale on a merely dirty tree, since a stage leaves work uncommitted', async () => {
      await refreshRepoMap(PROJECT_ID);
      expect(await isRepoMapStale(PROJECT_ID)).toBe(false);
      await writeCodeFile('src/uncommitted.ts', 'export const u = 3;\n');
      expect(await isRepoMapStale(PROJECT_ID)).toBe(true);
      await commitAll('commit the uncommitted');
    });
  });

  describe('refreshRepoMap', () => {
    it('falls back to the mechanical map when no generator is registered', async () => {
      await refreshRepoMap(PROJECT_ID);
      const stored = await readRepoMap(PROJECT_ID);
      expect(stored?.meta.generated).toBe(false);
      expect(stored?.markdown).toContain('## Layout');
    });

    it('stores the generated map when the call succeeds', async () => {
      registerRepoMapGenerator(
        generatorCalling({
          overview: 'A fixture package with one widget.',
          modules: [{ path: 'src/widget.ts', purpose: 'The widget.' }],
          entryPoints: ['src/index.ts'],
          conventions: ['Tests live beside the code.'],
          gotchas: [],
        }),
      );
      await writeCodeFile('src/trigger-refresh.ts', 'export const t = 1;\n');
      await commitAll('trigger refresh');

      expect(await refreshRepoMap(PROJECT_ID)).toBe(true);
      const stored = await readRepoMap(PROJECT_ID);
      expect(stored?.meta.generated).toBe(true);
      expect(stored?.markdown).toContain('A fixture package with one widget.');
      expect(stored?.markdown).toContain('Tests live beside the code.');
    });

    it('falls back to the mechanical map when the generator throws', async () => {
      const exploding: QueryFn = async function* () {
        throw new Error('SDK blew up');
      };
      registerRepoMapGenerator(new RepoMapGenerator(new ClaudeClient(exploding)));
      await writeCodeFile('src/after-throw.ts', 'export const a = 1;\n');
      await commitAll('after throw');

      expect(await refreshRepoMap(PROJECT_ID)).toBe(true);
      const stored = await readRepoMap(PROJECT_ID);
      expect(stored?.meta.generated).toBe(false);
      expect(stored?.markdown).toContain('## Layout');
    });

    it('falls back when the generator never calls submit_repo_map', async () => {
      const silent: QueryFn = async function* () {
        yield {
          type: 'result',
          subtype: 'success',
          session_id: 'no-tool',
          total_cost_usd: 0.001,
          num_turns: 1,
          result: 'done',
          usage: {},
          modelUsage: {},
        } as never;
      };
      registerRepoMapGenerator(new RepoMapGenerator(new ClaudeClient(silent)));
      await writeCodeFile('src/after-silence.ts', 'export const s = 1;\n');
      await commitAll('after silence');

      expect(await refreshRepoMap(PROJECT_ID)).toBe(true);
      expect((await readRepoMap(PROJECT_ID))?.meta.generated).toBe(false);
    });

    it('does nothing when the tree has not moved', async () => {
      await refreshRepoMap(PROJECT_ID);
      expect(await refreshRepoMap(PROJECT_ID)).toBe(false);
    });
  });

  describe('ensureRepoMap', () => {
    it('always returns something a stage prompt can use', async () => {
      const map = await ensureRepoMap(PROJECT_ID);
      expect(map).toBeTruthy();
      expect(map).toContain('Repository map');
    });

    it('rebuilds a stale mechanical map rather than serving an outdated one', async () => {
      registerRepoMapGenerator(undefined as unknown as RepoMapGenerator);
      await refreshRepoMap(PROJECT_ID);
      await writeCodeFile('src/brand-new-file.ts', 'export const n = 1;\n');
      await commitAll('brand new file');

      const map = await ensureRepoMap(PROJECT_ID);
      expect(map).toContain('src/brand-new-file.ts');
    });
  });

  describe('formatRepoMap', () => {
    it('omits the sections the model left empty', () => {
      const rendered = formatRepoMap({
        overview: 'Just an overview.',
        modules: [],
        entryPoints: [],
        conventions: [],
        gotchas: [],
      });
      expect(rendered).toContain('Just an overview.');
      expect(rendered).not.toContain('## Modules');
      expect(rendered).not.toContain('## Gotchas');
    });
  });

  it('exposes the submit tool under the namespaced MCP name the stage allowlists', () => {
    expect(SUBMIT_REPO_MAP_MCP_NAME).toBe('mcp__submissions__submit_repo_map');
  });
});
