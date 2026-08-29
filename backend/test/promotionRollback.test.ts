import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { renderSubagentFile } from '../src/claude/subagentFiles.js';
import { isClean } from '../src/git/gitClient.js';
import { promoteAgentTeam } from '../src/orchestrator/agentTeamPromotion.js';
import * as paths from '../src/projects/paths.js';
import { createProject } from '../src/projects/projectStore.js';

// A promotion whose commit fails must not leave its own writes staged in code/.
// Observed in the wild: the commit died on a missing git identity, the new team
// stayed written and staged, and the clean-tree guard at the top of
// promoteAgentTeam then rejected every retry with a "dirty working tree" error
// that named nothing to do with the real cause.
//
// The commit is made to fail with a pre-commit hook rather than by breaking the
// identity, so the test stays honest if the identity handling changes again.
// This file owns its own project id.
const PROJECT_ID = 'test-promotion-rollback';

async function writeStagedAgent(loopId: string, name: string): Promise<void> {
  const dir = paths.agentTeamDir(PROJECT_ID, loopId);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    paths.agentTeamMdPath(PROJECT_ID, loopId, name),
    renderSubagentFile({
      name,
      description: `Fixture agent ${name}.`,
      systemPrompt: 'You are a fixture.',
    }),
    'utf8',
  );
}

async function setPreCommitHook(enabled: boolean): Promise<void> {
  const hook = path.join(paths.codeDir(PROJECT_ID), '.git', 'hooks', 'pre-commit');
  if (!enabled) {
    await fs.rm(hook, { force: true });
    return;
  }
  await fs.mkdir(path.dirname(hook), { recursive: true });
  await fs.writeFile(hook, '#!/bin/sh\nexit 1\n', 'utf8');
  await fs.chmod(hook, 0o755);
}

describe('agent team promotion rollback', () => {
  beforeAll(async () => {
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
    await createProject({ name: 'Test Promotion Rollback', description: 'Rollback fixture.' });
    await fs.mkdir(paths.loopDir(PROJECT_ID, 'loop-0001'), { recursive: true });
  });

  afterAll(async () => {
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
  });

  it('leaves code/ clean when the commit fails, so a retry can run', async () => {
    await writeStagedAgent('loop-0001', 'fixture-reviewer');
    await setPreCommitHook(true);

    await expect(promoteAgentTeam(PROJECT_ID, 'loop-0001')).rejects.toThrow();

    // The point of the rollback: the guard at the top of promoteAgentTeam must
    // not be the thing that blocks the next attempt.
    expect(await isClean(paths.codeDir(PROJECT_ID))).toBe(true);
  });

  it('succeeds on the retry once the cause is fixed', async () => {
    await setPreCommitHook(false);

    const result = await promoteAgentTeam(PROJECT_ID, 'loop-0001');
    expect(result.committed).toBe(true);
    expect(result.filesWritten).toContain('fixture-reviewer.md');
    expect(await isClean(paths.codeDir(PROJECT_ID))).toBe(true);
  });
});
