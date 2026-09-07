import fs from 'node:fs/promises';
import { SYSTEM_PROMPT_DYNAMIC_BOUNDARY } from '@anthropic-ai/claude-agent-sdk';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assembleAgentDesignContext,
  assembleBugfixContext,
  assembleImplementationContext,
  assemblePlanningContext,
} from '../src/claude/contextAssembly.js';
import { MAX_INLINE_DIFF_CHARS } from '../src/claude/promptBudget.js';
import * as paths from '../src/projects/paths.js';
import { createProject, getProject } from '../src/projects/projectStore.js';
import type { Project } from '../src/projects/schemas.js';
import { writeFrontmatterDoc } from '../src/utils/markdown.js';

// Covers claude/contextAssembly.ts — the file that decides what every Claude
// stage in the pipeline is told, and therefore what each one costs. It was
// previously exercised only indirectly through fullLoop.integration.test.ts,
// so a prompt-shape regression could pass the suite unnoticed.
//
// Two properties here are load-bearing rather than cosmetic:
//   - the static prefix must be byte-identical across projects and loops, or
//     the cross-session cache prefix is poisoned for every project on the server;
//   - inlined artifacts must be capped, since a stage's diff is unbounded.

const PROJECT_ID = 'test-context-assembly-app';
const OTHER_PROJECT_ID = 'test-context-assembly-other';
const LOOP = 'loop-0001';

let project: Project;
let otherProject: Project;

/** The cacheable half: everything before the dynamic boundary marker. */
function staticPrefix(systemPrompt: string[]): string {
  const boundary = systemPrompt.indexOf(SYSTEM_PROMPT_DYNAMIC_BOUNDARY);
  return boundary === -1 ? systemPrompt.join('') : systemPrompt.slice(0, boundary).join('');
}

function dynamicTail(systemPrompt: string[]): string {
  const boundary = systemPrompt.indexOf(SYSTEM_PROMPT_DYNAMIC_BOUNDARY);
  return boundary === -1 ? '' : systemPrompt.slice(boundary + 1).join('');
}

async function writeLoopFile(projectId: string, relPath: string, body: string): Promise<void> {
  const full = `${paths.loopDir(projectId, LOOP)}/${relPath}`;
  await fs.mkdir(full.slice(0, full.lastIndexOf('/')), { recursive: true });
  await fs.writeFile(full, body, 'utf8');
}

describe('context assembly: claude/contextAssembly.ts', () => {
  beforeAll(async () => {
    for (const id of [PROJECT_ID, OTHER_PROJECT_ID]) {
      await fs.rm(paths.projectDir(id), { recursive: true, force: true });
    }
    await createProject({
      name: 'Test Context Assembly App',
      description: 'Fixture for prompt assembly.',
      techStack: 'TypeScript',
    });
    await createProject({
      name: 'Test Context Assembly Other',
      description: 'A different project entirely.',
      techStack: 'Python',
    });
    project = await getProject(PROJECT_ID);
    otherProject = await getProject(OTHER_PROJECT_ID);

    await writeLoopFile(PROJECT_ID, 'idea.md', '# Add a widget\n\nMake it good.');
    await writeLoopFile(PROJECT_ID, 'plan/plan.md', '# Plan\n\nStep one. Step two.');
  });

  afterAll(async () => {
    for (const id of [PROJECT_ID, OTHER_PROJECT_ID]) {
      await fs.rm(paths.projectDir(id), { recursive: true, force: true });
    }
  });

  describe('the cacheable static prefix', () => {
    it('is byte-identical across different projects, which is what makes it cacheable', async () => {
      const [a, b] = await Promise.all([
        assemblePlanningContext(project, LOOP),
        assemblePlanningContext(otherProject, LOOP),
      ]);
      expect(staticPrefix(a.systemPrompt)).toBe(staticPrefix(b.systemPrompt));
      // ...while the projects genuinely differ, so this isn't vacuously true.
      expect(dynamicTail(a.systemPrompt)).not.toBe(dynamicTail(b.systemPrompt));
    });

    it('carries no project-specific text, the thing that would silently poison it', async () => {
      const { systemPrompt } = await assemblePlanningContext(project, LOOP);
      const prefix = staticPrefix(systemPrompt);
      expect(prefix).not.toContain(project.name);
      expect(prefix).not.toContain(project.description);
      expect(prefix).not.toContain(LOOP);
    });

    it('marks the boundary exactly once per stage', async () => {
      const planning = await assemblePlanningContext(project, LOOP);
      const agentDesign = await assembleAgentDesignContext(project, LOOP);
      const bugfix = await assembleBugfixContext(project, LOOP);
      for (const { systemPrompt } of [planning, agentDesign, bugfix]) {
        expect(systemPrompt.filter((b) => b === SYSTEM_PROMPT_DYNAMIC_BOUNDARY)).toHaveLength(1);
      }
    });
  });

  describe('repo map orientation', () => {
    it('reaches every stage, so none of them re-survey the tree from scratch', async () => {
      const planning = await assemblePlanningContext(project, LOOP);
      const agentDesign = await assembleAgentDesignContext(project, LOOP);
      const implementation = await assembleImplementationContext(project, LOOP);
      const bugfix = await assembleBugfixContext(project, LOOP);

      expect(planning.systemPrompt.join('')).toContain('## Repository map');
      expect(agentDesign.systemPrompt.join('')).toContain('## Repository map');
      expect(implementation.systemPromptAppend).toContain('## Repository map');
      expect(bugfix.systemPrompt.join('')).toContain('## Repository map');
    });

    it('tells the model to start from the map instead of enumerating the repo', async () => {
      const { systemPrompt } = await assemblePlanningContext(project, LOOP);
      const prefix = staticPrefix(systemPrompt);
      expect(prefix).toContain('Start from it');
      expect(prefix).toContain('Do not enumerate the repository from scratch');
      // The instruction it replaced must be gone, or the model gets both.
      expect(systemPrompt.join('')).not.toContain(
        'read-only access to the project codebase to understand its current state',
      );
    });
  });

  /**
   * loop-0005's Implementation stage launched Part A and Part B via the Agent
   * tool, announced it would wait for their notifications, and ended its turn —
   * twice, for two 0-byte diffs. A stage is one non-interactive query(), so the
   * run ends with the turn and the notification can never arrive.
   *
   * Both calls passed only description/subagent_type/prompt: the model never
   * asked for background execution. `AgentInput.run_in_background` *defaults*
   * to true. So the instruction has to name the parameter — an instruction to
   * avoid background agents, given a tool that backgrounds by default, is not
   * actionable.
   */
  describe('single-turn delegation', () => {
    it('tells both writing stages that ending a turn ends the run', async () => {
      const implementation = await assembleImplementationContext(project, LOOP);
      const bugfix = await assembleBugfixContext(project, LOOP);

      for (const prompt of [implementation.systemPromptAppend, bugfix.systemPrompt.join('')]) {
        expect(prompt).toContain('You get exactly one turn');
        // Naming the parameter is the load-bearing half: it defaults to true.
        expect(prompt).toContain('`run_in_background: false`');
        expect(prompt).toContain('Never end your turn to wait for a notification');
      }
    });

    it('keeps it in the cacheable half for Bug Fix, since it never varies', async () => {
      const { systemPrompt } = await assembleBugfixContext(project, LOOP);
      expect(staticPrefix(systemPrompt)).toContain('You get exactly one turn');
    });
  });

  describe('bounded artifacts', () => {
    it('truncates an oversized diff and says so, so the model knows it is partial', async () => {
      const huge = `diff --git a/x b/x\n${'+line of noise\n'.repeat(4000)}`;
      expect(huge.length).toBeGreaterThan(MAX_INLINE_DIFF_CHARS);
      await writeLoopFile(PROJECT_ID, 'implementation/changes.diff', huge);

      const { userPrompt } = await assembleBugfixContext(project, LOOP);
      expect(userPrompt).toContain('diff truncated');
      expect(userPrompt).toContain('characters omitted');
      expect(userPrompt.length).toBeLessThan(huge.length);
    });

    it('leaves a diff that already fits completely untouched', async () => {
      await writeLoopFile(PROJECT_ID, 'implementation/changes.diff', 'diff --git a/y b/y\n+one line\n');
      const { userPrompt } = await assembleBugfixContext(project, LOOP);
      expect(userPrompt).toContain('+one line');
      expect(userPrompt).not.toContain('truncated');
    });
  });

  describe('feeding artifacts forward', () => {
    it("gives Bug Fix what Implementation reported rather than making it re-derive it", async () => {
      await writeLoopFile(
        PROJECT_ID,
        'implementation/completion.json',
        JSON.stringify({
          summary: 'Added the widget module.',
          knownIssues: ['No tests for the error path.'],
          filesTouched: ['src/widget.ts'],
          submittedAt: new Date().toISOString(),
        }),
      );
      await writeLoopFile(PROJECT_ID, 'implementation/changes.stat', ' src/widget.ts | 12 ++++++');

      const { userPrompt } = await assembleBugfixContext(project, LOOP);
      expect(userPrompt).toContain('## What the Implementation stage reported');
      expect(userPrompt).toContain('Added the widget module.');
      expect(userPrompt).toContain('No tests for the error path.');
      expect(userPrompt).toContain('## Files changed');
      expect(userPrompt).toContain('src/widget.ts | 12');
    });

    it('degrades to the diff alone when no completion report was written', async () => {
      await fs.rm(paths.implementationCompletionPath(PROJECT_ID, LOOP), { force: true });
      const { userPrompt } = await assembleBugfixContext(project, LOOP);
      expect(userPrompt).not.toContain('## What the Implementation stage reported');
      expect(userPrompt).toContain('submit_learnings');
    });

    it('gives Implementation the knowledge digest it used to be the only stage to miss', async () => {
      await fs.writeFile(
        paths.knowledgeIndexPath(PROJECT_ID),
        '# Knowledge Index\n\n- **Prefer small modules** — keeps context small.',
        'utf8',
      );
      const { systemPromptAppend } = await assembleImplementationContext(project, LOOP);
      expect(systemPromptAppend).toContain('## Accumulated knowledge from prior loops');
      expect(systemPromptAppend).toContain('Prefer small modules');
    });
  });

  describe('resumed rejection retries', () => {
    it('sends only the reviewer feedback, since the session already holds the rest', async () => {
      const { userPrompt, systemPrompt } = await assemblePlanningContext(project, LOOP, {
        rejectionNotes: 'Scope is too broad.',
        resumed: true,
      });

      expect(userPrompt).toContain('Scope is too broad.');
      expect(userPrompt).toContain('submit_plan');
      // The idea is already in the resumed conversation; re-sending it is the
      // cost this whole path exists to avoid.
      expect(userPrompt).not.toContain('Make it good.');
      // ...and the notes are not also pinned into the system prompt.
      expect(systemPrompt.join('')).not.toContain('Scope is too broad.');
    });

    it('sends the full artifact on a cold retry, where nothing is in context yet', async () => {
      const { userPrompt, systemPrompt } = await assemblePlanningContext(project, LOOP, {
        rejectionNotes: 'Scope is too broad.',
        resumed: false,
      });

      expect(userPrompt).toContain('Make it good.');
      expect(systemPrompt.join('')).toContain('Scope is too broad.');
    });

    it('does the same for Agent Design, the other resumable gate', async () => {
      const { userPrompt } = await assembleAgentDesignContext(project, LOOP, {
        rejectionNotes: 'Too many agents.',
        resumed: true,
      });
      expect(userPrompt).toContain('Too many agents.');
      expect(userPrompt).toContain('submit_agent_team');
      expect(userPrompt).not.toContain('Step one. Step two.');
    });
  });

  describe('historical token usage (tokenHistorySection)', () => {
    it('is absent entirely — not merely an empty string — when the spend ledger has no history', async () => {
      // The fresh project has never recorded any spend, so pipeline/spend.json
      // does not exist and the ledger reads back as {}.
      await fs.rm(paths.spendJsonPath(PROJECT_ID), { force: true });
      const { systemPrompt } = await assemblePlanningContext(project, LOOP);
      const joined = systemPrompt.join('');
      expect(joined).not.toContain('## Historical token usage');
      // Not just "empty" — the section builder returns undefined here, so no
      // block for it exists in the array at all rather than a blank string.
      expect(systemPrompt.every((block) => block.length > 0)).toBe(true);
    });

    it('lands strictly after SYSTEM_PROMPT_DYNAMIC_BOUNDARY when the ledger has history', async () => {
      const { recordSpend } = await import('../src/claude/spendLedger.js');
      await recordSpend(PROJECT_ID, 'loop-0001', 'AGENT_DESIGN', 0.1, {
        inputTokens: 4000,
        outputTokens: 800,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      });

      const { systemPrompt } = await assemblePlanningContext(project, LOOP);
      const boundaryIndex = systemPrompt.indexOf(SYSTEM_PROMPT_DYNAMIC_BOUNDARY);
      expect(boundaryIndex).toBeGreaterThanOrEqual(0);

      const sectionIndex = systemPrompt.findIndex((block) => block.includes('## Historical token usage'));
      expect(sectionIndex).toBeGreaterThan(boundaryIndex);

      // The static, cacheable prefix must never carry this per-project data.
      expect(staticPrefix(systemPrompt)).not.toContain('## Historical token usage');
      expect(dynamicTail(systemPrompt)).toContain('## Historical token usage');
      expect(dynamicTail(systemPrompt)).toContain('AGENT_DESIGN');

      // Clean up so this doesn't leak into other tests in this file/suite.
      await fs.rm(paths.spendJsonPath(PROJECT_ID), { force: true });
    });
  });

  describe('agent delegations summary (agentInvocationsSummary)', () => {
    afterAll(async () => {
      await fs.rm(paths.implementationCompletionPath(PROJECT_ID, LOOP), { force: true });
    });

    it('adds an "Agent delegations" line when the summary is present with count > 0', async () => {
      await writeLoopFile(
        PROJECT_ID,
        'implementation/completion.json',
        JSON.stringify({
          summary: 'Added the widget module.',
          knownIssues: [],
          filesTouched: [],
          agentInvocationsSummary: { count: 2, subagents: ['test-writer', 'code-reviewer'] },
        }),
      );

      const { userPrompt } = await assembleBugfixContext(project, LOOP);
      expect(userPrompt).toContain('**Agent delegations:**');
      expect(userPrompt).toContain('2 invocation(s)');
      expect(userPrompt).toContain('test-writer, code-reviewer');
    });

    it('omits the line entirely when agentInvocationsSummary is absent', async () => {
      await writeLoopFile(
        PROJECT_ID,
        'implementation/completion.json',
        JSON.stringify({
          summary: 'Added the widget module.',
          knownIssues: [],
          filesTouched: [],
        }),
      );

      const { userPrompt } = await assembleBugfixContext(project, LOOP);
      expect(userPrompt).toContain('## What the Implementation stage reported');
      expect(userPrompt).not.toContain('Agent delegations');
    });

    it('omits the line when agentInvocationsSummary.count is 0, so it never shows a zero', async () => {
      await writeLoopFile(
        PROJECT_ID,
        'implementation/completion.json',
        JSON.stringify({
          summary: 'Added the widget module.',
          knownIssues: [],
          filesTouched: [],
          agentInvocationsSummary: { count: 0, subagents: [] },
        }),
      );

      const { userPrompt } = await assembleBugfixContext(project, LOOP);
      expect(userPrompt).toContain('## What the Implementation stage reported');
      expect(userPrompt).not.toContain('Agent delegations');
    });
  });

  /**
   * loop-0022's addition: a bug-vs-feature hint derived from the loop's own
   * `idea.md` frontmatter `kind` field (see loopLifecycle.ts's
   * readLoopIdeaSnapshot). This must land entirely in the dynamic half — a
   * `kind: 'bug'` loop's hint is by definition loop-specific, and slipping it
   * before the cache boundary would poison the shared static prefix (see the
   * 'cacheable static prefix' describe block above, which this loop's own
   * idea.md must not break).
   */
  describe("bug-report hint (loop idea's kind)", () => {
    const BUG_LOOP = 'loop-0002';
    const FEATURE_LOOP = 'loop-0003';

    beforeAll(async () => {
      await fs.mkdir(paths.loopDir(PROJECT_ID, BUG_LOOP), { recursive: true });
      await fs.mkdir(paths.loopDir(PROJECT_ID, FEATURE_LOOP), { recursive: true });
      await fs.writeFile(
        paths.loopIdeaPath(PROJECT_ID, BUG_LOOP),
        writeFrontmatterDoc({ id: 'idea-0002', kind: 'bug' }, '# The export button is broken\n\nFix it.'),
        'utf8',
      );
      await fs.writeFile(
        paths.loopIdeaPath(PROJECT_ID, FEATURE_LOOP),
        writeFrontmatterDoc({ id: 'idea-0003', kind: 'feature' }, '# Add a settings screen\n\nBuild it.'),
        'utf8',
      );
    });

    it("adds the bug-report hint to the dynamic half when the loop's idea kind is 'bug'", async () => {
      const { systemPrompt } = await assemblePlanningContext(project, BUG_LOOP);
      expect(dynamicTail(systemPrompt)).toContain('bug report');
      expect(staticPrefix(systemPrompt)).not.toContain('bug report');
    });

    it("omits the hint when the loop's idea kind is 'feature'", async () => {
      const { systemPrompt } = await assemblePlanningContext(project, FEATURE_LOOP);
      expect(systemPrompt.join('')).not.toContain('bug report');
    });

    it('omits the hint for a loop with no idea.md at all (pre-existing loops, or a missing snapshot)', async () => {
      const { systemPrompt } = await assemblePlanningContext(project, LOOP);
      expect(systemPrompt.join('')).not.toContain('bug report');
    });

    it("does not disturb the byte-identical static prefix across two different projects' bug loops", async () => {
      await fs.mkdir(paths.loopDir(OTHER_PROJECT_ID, BUG_LOOP), { recursive: true });
      await fs.writeFile(
        paths.loopIdeaPath(OTHER_PROJECT_ID, BUG_LOOP),
        writeFrontmatterDoc({ id: 'idea-0002', kind: 'bug' }, '# A different bug\n\nFix that one too.'),
        'utf8',
      );
      const [a, b] = await Promise.all([
        assemblePlanningContext(project, BUG_LOOP),
        assemblePlanningContext(otherProject, BUG_LOOP),
      ]);
      expect(staticPrefix(a.systemPrompt)).toBe(staticPrefix(b.systemPrompt));
    });
  });
});
