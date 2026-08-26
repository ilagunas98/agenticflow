import fs from 'node:fs/promises';
import simpleGit from 'simple-git';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { promoteAgentTeam, PromotionError } from '../src/orchestrator/agentTeamPromotion.js';
import { createProject } from '../src/projects/projectStore.js';
import * as paths from '../src/projects/paths.js';
import { renderSubagentFile } from '../src/claude/subagentFiles.js';
import { agentTeamManifestSchema } from '../src/projects/schemas.js';

const PROJECT_ID = 'test-promotion-app';

async function writeStagedAgent(
  loopId: string,
  agent: { name: string; description: string; systemPrompt: string; tools?: string[] },
): Promise<void> {
  const dir = paths.agentTeamDir(PROJECT_ID, loopId);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(paths.agentTeamMdPath(PROJECT_ID, loopId, agent.name), renderSubagentFile(agent), 'utf8');
}

async function writeManifest(loopId: string, agents: Array<{ name: string; description: string; rationale: string }>): Promise<void> {
  const manifest = agentTeamManifestSchema.parse({ orchestrationNotes: 'Delegate reviews to code-reviewer.', agents });
  await fs.writeFile(paths.agentTeamManifestPath(PROJECT_ID, loopId), JSON.stringify(manifest, null, 2), 'utf8');
}

describe('agent team promotion', () => {
  beforeAll(async () => {
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
    await createProject({ name: 'Test Promotion App', description: 'Promotion test fixture.' });
    await fs.mkdir(paths.loopDir(PROJECT_ID, 'loop-0001'), { recursive: true });
  });

  afterAll(async () => {
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
  });

  it('throws if there is nothing staged yet', async () => {
    await expect(promoteAgentTeam(PROJECT_ID, 'loop-0001')).rejects.toBeInstanceOf(PromotionError);
  });

  it('writes staged files into code/.claude/agents/ and commits', async () => {
    await writeStagedAgent('loop-0001', {
      name: 'code-reviewer',
      description: 'Reviews code changes for correctness and style.',
      systemPrompt: 'You are a meticulous code reviewer.',
      tools: ['Read', 'Grep', 'Glob'],
    });
    await writeStagedAgent('loop-0001', {
      name: 'test-runner',
      description: 'Runs the test suite and reports failures.',
      systemPrompt: 'You run tests and summarize failures.',
      tools: ['Bash', 'Read'],
    });
    await writeManifest('loop-0001', [
      { name: 'code-reviewer', description: 'Reviews code changes for correctness and style.', rationale: 'Keep quality high.' },
      { name: 'test-runner', description: 'Runs the test suite and reports failures.', rationale: 'Automate verification.' },
    ]);

    const result = await promoteAgentTeam(PROJECT_ID, 'loop-0001');
    expect(result.committed).toBe(true);
    expect(result.filesWritten.sort()).toEqual(['code-reviewer.md', 'test-runner.md']);

    const liveDir = paths.liveAgentsDir(PROJECT_ID);
    const reviewerRaw = await fs.readFile(`${liveDir}/code-reviewer.md`, 'utf8');
    expect(reviewerRaw).toContain('name: code-reviewer');
    expect(reviewerRaw).toContain('You are a meticulous code reviewer.');

    const git = simpleGit(paths.codeDir(PROJECT_ID));
    const log = await git.log({ maxCount: 1 });
    expect(log.latest?.message).toBe('chore: update agent team for loop 1');
  });

  it('is a no-op (no commit) if promoted again with identical content', async () => {
    const result = await promoteAgentTeam(PROJECT_ID, 'loop-0001');
    expect(result.committed).toBe(false);
  });

  it('removes a subagent file that is no longer in a later loop\'s staged team', async () => {
    await fs.mkdir(paths.loopDir(PROJECT_ID, 'loop-0002'), { recursive: true });
    // loop-0002 only re-proposes test-runner, dropping code-reviewer.
    await writeStagedAgent('loop-0002', {
      name: 'test-runner',
      description: 'Runs the test suite and reports failures, now with coverage.',
      systemPrompt: 'You run tests, report failures, and track coverage.',
      tools: ['Bash', 'Read'],
    });
    await writeManifest('loop-0002', [
      { name: 'test-runner', description: 'Runs the test suite and reports failures, now with coverage.', rationale: 'Automate verification.' },
    ]);

    const result = await promoteAgentTeam(PROJECT_ID, 'loop-0002');
    expect(result.committed).toBe(true);
    expect(result.filesRemoved).toEqual(['code-reviewer.md']);

    const liveDir = paths.liveAgentsDir(PROJECT_ID);
    await expect(fs.access(`${liveDir}/code-reviewer.md`)).rejects.toThrow();
    const testRunnerRaw = await fs.readFile(`${liveDir}/test-runner.md`, 'utf8');
    expect(testRunnerRaw).toContain('track coverage');
  });

  it('refuses to promote onto a dirty working tree', async () => {
    await fs.writeFile(`${paths.codeDir(PROJECT_ID)}/scratch.txt`, 'uncommitted', 'utf8');
    await fs.mkdir(paths.loopDir(PROJECT_ID, 'loop-0003'), { recursive: true });
    await writeStagedAgent('loop-0003', {
      name: 'test-runner',
      description: 'Runs tests.',
      systemPrompt: 'You run tests.',
    });
    await writeManifest('loop-0003', [{ name: 'test-runner', description: 'Runs tests.', rationale: 'r' }]);

    await expect(promoteAgentTeam(PROJECT_ID, 'loop-0003')).rejects.toBeInstanceOf(PromotionError);

    await fs.rm(`${paths.codeDir(PROJECT_ID)}/scratch.txt`);
  });
});
