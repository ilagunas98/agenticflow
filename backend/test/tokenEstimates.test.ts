import fs from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readStageTokenEstimates } from '../src/claude/tokenEstimates.js';
import * as paths from '../src/projects/paths.js';
import { writeFrontmatterDoc } from '../src/utils/markdown.js';

// Covers claude/tokenEstimates.ts: readStageTokenEstimates must be decorative,
// like the usage probe and repo-map generator — a missing file, a missing
// field, or malformed data are all normal states for a plan written before
// (or without) this feature, and must never throw into a caller.

const PROJECT_ID = 'test-token-estimates-app';
const LOOP = 'loop-0001';

describe('readStageTokenEstimates', () => {
  beforeAll(async () => {
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
  });

  afterAll(async () => {
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
  });

  it('returns [] for a missing plan.md, without throwing', async () => {
    await fs.rm(paths.planMdPath(PROJECT_ID, LOOP), { force: true });
    await expect(readStageTokenEstimates(PROJECT_ID, LOOP)).resolves.toEqual([]);
  });

  it('returns [] when plan.md has no stageEstimates key in frontmatter', async () => {
    await fs.mkdir(paths.planDir(PROJECT_ID, LOOP), { recursive: true });
    const doc = writeFrontmatterDoc(
      { loopId: LOOP, summary: 'A plan with no estimates field at all.', submittedAt: new Date().toISOString() },
      '# Plan\n\nDo the thing.',
    );
    await fs.writeFile(paths.planMdPath(PROJECT_ID, LOOP), doc, 'utf8');

    await expect(readStageTokenEstimates(PROJECT_ID, LOOP)).resolves.toEqual([]);
  });

  it('returns [] for a malformed stageEstimates shape (missing rationale)', async () => {
    await fs.mkdir(paths.planDir(PROJECT_ID, LOOP), { recursive: true });
    const doc = writeFrontmatterDoc(
      {
        loopId: LOOP,
        summary: 'A plan with a malformed estimate.',
        stageEstimates: [{ stage: 'AGENT_DESIGN', estimatedTokens: 1000 }],
        submittedAt: new Date().toISOString(),
      },
      '# Plan\n\nDo the thing.',
    );
    await fs.writeFile(paths.planMdPath(PROJECT_ID, LOOP), doc, 'utf8');

    await expect(readStageTokenEstimates(PROJECT_ID, LOOP)).resolves.toEqual([]);
  });

  it('returns [] for a malformed stageEstimates shape (invalid stage enum value)', async () => {
    await fs.mkdir(paths.planDir(PROJECT_ID, LOOP), { recursive: true });
    const doc = writeFrontmatterDoc(
      {
        loopId: LOOP,
        summary: 'A plan with an invalid stage name.',
        stageEstimates: [
          { stage: 'NOT_A_REAL_STAGE', estimatedTokens: 1000, rationale: 'bogus' },
        ],
        submittedAt: new Date().toISOString(),
      },
      '# Plan\n\nDo the thing.',
    );
    await fs.writeFile(paths.planMdPath(PROJECT_ID, LOOP), doc, 'utf8');

    await expect(readStageTokenEstimates(PROJECT_ID, LOOP)).resolves.toEqual([]);
  });

  it('returns [] for stageEstimates that is not even an array (wrong top-level shape)', async () => {
    await fs.mkdir(paths.planDir(PROJECT_ID, LOOP), { recursive: true });
    const doc = writeFrontmatterDoc(
      {
        loopId: LOOP,
        summary: 'A plan whose stageEstimates is a single object, not an array.',
        stageEstimates: { stage: 'AGENT_DESIGN', estimatedTokens: 1000, rationale: 'oops, not wrapped in an array' },
        submittedAt: new Date().toISOString(),
      },
      '# Plan\n\nDo the thing.',
    );
    await fs.writeFile(paths.planMdPath(PROJECT_ID, LOOP), doc, 'utf8');

    await expect(readStageTokenEstimates(PROJECT_ID, LOOP)).resolves.toEqual([]);
  });

  it('returns the parsed estimates for a well-formed plan.md', async () => {
    await fs.mkdir(paths.planDir(PROJECT_ID, LOOP), { recursive: true });
    const doc = writeFrontmatterDoc(
      {
        loopId: LOOP,
        summary: 'A well-formed plan.',
        stageEstimates: [
          { stage: 'IMPLEMENTATION', estimatedTokens: 50000, rationale: 'Moderate scope.' },
        ],
        submittedAt: new Date().toISOString(),
      },
      '# Plan\n\nDo the thing.',
    );
    await fs.writeFile(paths.planMdPath(PROJECT_ID, LOOP), doc, 'utf8');

    await expect(readStageTokenEstimates(PROJECT_ID, LOOP)).resolves.toEqual([
      { stage: 'IMPLEMENTATION', estimatedTokens: 50000, rationale: 'Moderate scope.' },
    ]);
  });
});
