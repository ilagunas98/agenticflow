import fs from 'node:fs/promises';
import { SYSTEM_PROMPT_DYNAMIC_BOUNDARY } from '@anthropic-ai/claude-agent-sdk';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assembleAgentDesignContext,
  assembleBugfixContext,
  assembleImplementationContext,
  assemblePlanningContext,
} from '../src/claude/contextAssembly.js';
import {
  MAX_INLINE_DIFF_CHARS,
  MAX_INLINE_OPEN_BUGS_CHARS,
  MAX_OPEN_BUG_BODY_CHARS,
  MAX_OPEN_BUG_ENTRIES,
} from '../src/claude/promptBudget.js';
import {
  createIdeationEntry,
  listOpenBugEntries,
  updateIdeationEntry,
} from '../src/projects/ideationStore.js';
import * as paths from '../src/projects/paths.js';
import { createProject, getProject } from '../src/projects/projectStore.js';
import type { IdeationEntry, Project } from '../src/projects/schemas.js';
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

  /**
   * loop-0030: the Bug Fix stage now carries this project's *open bug reports*
   * — `status: 'pending'`, `kind: 'bug'` ideation entries, read through
   * ideationStore.ts's `listOpenBugEntries` and rendered by
   * promptSections.ts's `openBugReportsSection` — as its work queue.
   *
   * Three properties are contract rather than cosmetic, and each is pinned
   * below by a specific id or marker string rather than by a count or a length,
   * so a dropped filter clause, a lost cap or a moved section reddens:
   *
   *   - the section lands in the **user** prompt only. It is per-project,
   *     per-moment state; in front of the cache boundary it would poison the
   *     server-wide shared static prefix for every project on this server.
   *   - the filter is exactly pending-and-bug. A consumed entry is already
   *     being worked, an archived one has been dismissed by a human, and a
   *     feature request is not a bug — none of the three belongs in a Bug Fix
   *     work queue.
   *   - both caps mark their elision, and the count cap says so in the heading
   *     line: an unmarked elision would make the queue look complete to the
   *     one stage deciding what is left to do.
   *
   * Every case gets its own project, because the ideation inbox is
   * project-scoped state and these cases differ only in what is in it.
   */
  describe('open bug reports as the Bug Fix work queue', () => {
    const BUGS_HEADING = "## Open bug reports in this project's inbox";
    const CLOSING = 'Review the implementation and fix any bugs you find in it.';
    const DIFF_HEADING = '## Implementation diff for this loop';
    /** Sentinel at the very end of the oversized body, to prove it was cut. */
    const LONG_BODY_TAIL = 'Zircon tail sentinel for the oversized bug body.';

    const MIXED_ID = 'test-context-assembly-bugs';
    const EMPTY_ID = 'test-context-assembly-nobugs';
    const CAP_ID = 'test-context-assembly-bugcap';
    const LONG_BODY_ID = 'test-context-assembly-buglong';
    const LONG_LIST_ID = 'test-context-assembly-buglist';
    const READ_FAIL_ID = 'test-context-assembly-bugfail';
    const BUG_PROJECT_IDS = [MIXED_ID, EMPTY_ID, CAP_ID, LONG_BODY_ID, LONG_LIST_ID, READ_FAIL_ID];

    let mixedProject: Project;
    let emptyProject: Project;
    let capProject: Project;
    let longBodyProject: Project;
    let longListProject: Project;
    let readFailProject: Project;

    let openBugHunt: IdeationEntry;
    let openBugHuman: IdeationEntry;
    let consumedBug: IdeationEntry;
    let archivedBug: IdeationEntry;
    let pendingFeature: IdeationEntry;
    let capEntries: IdeationEntry[] = [];
    let longBodyEntry: IdeationEntry;
    let longListEntries: IdeationEntry[] = [];

    /**
     * `createProject` slugifies the name into the id, and these ids are already
     * slugs, so passing the id as the name keeps the two from drifting. Each
     * project also gets a small implementation diff, so every assertion below
     * is made against a prompt that has its *other* sections too.
     */
    async function freshBugProject(id: string): Promise<Project> {
      await fs.rm(paths.projectDir(id), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      await createProject({ name: id, description: `Fixture for ${id}.`, techStack: 'TypeScript' });
      await writeLoopFile(id, 'implementation/changes.diff', 'diff --git a/q b/q\n+one line\n');
      return getProject(id);
    }

    beforeAll(async () => {
      // A tuple rather than BUG_PROJECT_IDS.map, so each element is typed
      // Project rather than Project | undefined.
      [mixedProject, emptyProject, capProject, longBodyProject, longListProject, readFailProject] =
        await Promise.all([
          freshBugProject(MIXED_ID),
          freshBugProject(EMPTY_ID),
          freshBugProject(CAP_ID),
          freshBugProject(LONG_BODY_ID),
          freshBugProject(LONG_LIST_ID),
          freshBugProject(READ_FAIL_ID),
        ]);

      // The mixed inbox: two entries that must appear, three that must not.
      openBugHunt = await createIdeationEntry(MIXED_ID, {
        title: 'Export dialog crashes on an empty selection',
        body: "## What's the bug?\n\nIt throws.\n\n## What triggered it?\n\nExporting nothing.",
        kind: 'bug',
        source: 'bug_hunt',
      });
      openBugHuman = await createIdeationEntry(MIXED_ID, {
        title: 'Settings page loses focus after a save',
        body: 'Focus jumps to the top of the page.',
        kind: 'bug',
        source: 'human',
      });
      consumedBug = await createIdeationEntry(MIXED_ID, {
        title: 'Zircon consumed bug report',
        body: 'Already being worked in a loop.',
        kind: 'bug',
      });
      await updateIdeationEntry(MIXED_ID, consumedBug.id, { status: 'consumed', loopId: LOOP });
      archivedBug = await createIdeationEntry(MIXED_ID, {
        title: 'Zircon archived bug report',
        body: 'A human dismissed this one.',
        kind: 'bug',
      });
      await updateIdeationEntry(MIXED_ID, archivedBug.id, { status: 'archived' });
      pendingFeature = await createIdeationEntry(MIXED_ID, {
        title: 'Zircon pending feature request',
        body: 'Not a bug at all.',
        kind: 'feature',
      });

      // One more than the count cap can show, created oldest-first.
      capEntries = [];
      for (let n = 1; n <= MAX_OPEN_BUG_ENTRIES + 3; n += 1) {
        capEntries.push(
          await createIdeationEntry(CAP_ID, {
            title: `Queued bug number ${n}`,
            body: `Short body for queued bug ${n}.`,
            kind: 'bug',
            source: 'bug_hunt',
          }),
        );
      }

      longBodyEntry = await createIdeationEntry(LONG_BODY_ID, {
        title: 'One enormous bug report',
        // A unique tail sentinel, because the filler text repeats: asserting on
        // the last N characters of a repetitive body would find them again in
        // the part that survived the cap.
        body: `${'The export dialog crashes whenever the selection is empty. '.repeat(120)}${LONG_BODY_TAIL}`,
        kind: 'bug',
        source: 'bug_hunt',
      });

      longListEntries = [];
      for (let n = 1; n <= MAX_OPEN_BUG_ENTRIES; n += 1) {
        longListEntries.push(
          await createIdeationEntry(LONG_LIST_ID, {
            title: `Verbose bug number ${n}`,
            body: `Bug ${n} has a very long description. `.repeat(40),
            kind: 'bug',
            source: 'bug_hunt',
          }),
        );
      }

      // The read-failure fixture. Replacing the ideation *directory* with a
      // regular file is the least brittle way to make the read throw rather
      // than degrade: `listIdeationEntries` returns [] for a *missing* dir (so
      // deleting it proves nothing), and a chmod-based version is a no-op when
      // the suite happens to run as root. ENOTDIR out of readdir is
      // deterministic either way, and needs no module-graph surgery, so the
      // statically imported assembleBugfixContext above is the one under test.
      await fs.rm(paths.ideationDir(READ_FAIL_ID), { recursive: true, force: true });
      await fs.writeFile(paths.ideationDir(READ_FAIL_ID), 'not a directory', 'utf8');
    });

    afterAll(async () => {
      for (const id of BUG_PROJECT_IDS) {
        await fs.rm(paths.projectDir(id), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    });

    it("puts pending bug entries, with their ids, in Bug Fix's user prompt", async () => {
      const { userPrompt } = await assembleBugfixContext(mixedProject, LOOP);

      expect(userPrompt).toContain(BUGS_HEADING);
      expect(userPrompt).toContain('2 open bug reports (most recent first).');
      // The id is what `addressedBugIds` on the submission refers back to, so
      // it has to be rendered verbatim, not just implied by the title.
      expect(userPrompt).toContain(openBugHunt.id);
      expect(userPrompt).toContain(openBugHuman.id);
      expect(userPrompt).toContain(openBugHunt.title);
      expect(userPrompt).toContain(openBugHuman.title);
      // The whole entry heading, provenance included — a Bug Fix run weighing
      // which report to start with needs to know where it came from and when.
      expect(userPrompt).toContain(
        `### ${openBugHunt.id} — ${openBugHunt.title}   _(source: bug_hunt, filed ${openBugHunt.createdAt.slice(0, 10)})_`,
      );
      expect(userPrompt).toContain(
        `### ${openBugHuman.id} — ${openBugHuman.title}   _(source: human, filed ${openBugHuman.createdAt.slice(0, 10)})_`,
      );
      // Placement inside the user prompt: after the loop's artifacts, and
      // before the closing instruction that refers to it as "listed above".
      expect(userPrompt.indexOf(BUGS_HEADING)).toBeGreaterThan(userPrompt.indexOf(DIFF_HEADING));
      expect(userPrompt.indexOf(BUGS_HEADING)).toBeLessThan(userPrompt.indexOf(CLOSING));
    });

    it('keeps every one of those titles out of the system prompt, including its cacheable half', async () => {
      const { systemPrompt } = await assembleBugfixContext(mixedProject, LOOP);
      const joined = systemPrompt.join('');

      // This is the load-bearing placement case. The open-bug list is volatile
      // per-project state; anywhere in the system prompt it would stop the
      // shared static prefix matching for every project on this server, and a
      // later move upstream would not error — it would just silently cost.
      expect(joined).not.toContain(BUGS_HEADING);
      expect(joined).not.toContain(openBugHunt.title);
      expect(joined).not.toContain(openBugHuman.title);
      expect(staticPrefix(systemPrompt)).not.toContain(openBugHunt.title);
      expect(dynamicTail(systemPrompt)).not.toContain(openBugHunt.title);
    });

    it('excludes a consumed bug entry — it is already being worked', async () => {
      const { userPrompt } = await assembleBugfixContext(mixedProject, LOOP);
      expect(userPrompt).not.toContain(consumedBug.title);
      expect(userPrompt).not.toContain(consumedBug.id);
    });

    it('excludes an archived bug entry — a human has dismissed it', async () => {
      const { userPrompt } = await assembleBugfixContext(mixedProject, LOOP);
      expect(userPrompt).not.toContain(archivedBug.title);
      expect(userPrompt).not.toContain(archivedBug.id);
    });

    it("excludes a pending kind:'feature' entry — the queue is bugs only", async () => {
      const { userPrompt } = await assembleBugfixContext(mixedProject, LOOP);
      expect(userPrompt).not.toContain(pendingFeature.title);
      expect(userPrompt).not.toContain(pendingFeature.id);
    });

    it('omits the section entirely when there are no pending bug entries', async () => {
      const { userPrompt } = await assembleBugfixContext(emptyProject, LOOP);
      // Not an empty section joined in: the builder returns undefined, so no
      // heading and no count line exist at all.
      expect(userPrompt).not.toContain(BUGS_HEADING);
      expect(userPrompt).not.toContain('(most recent first)');
      // ...and the closing instruction still reads correctly without it.
      expect(userPrompt).toContain(CLOSING);
    });

    it('caps the list by count, says how many it is hiding, and shows the newest first', async () => {
      expect(capEntries).toHaveLength(MAX_OPEN_BUG_ENTRIES + 3);
      const { userPrompt } = await assembleBugfixContext(capProject, LOOP);

      expect(userPrompt).toContain(
        `Showing ${MAX_OPEN_BUG_ENTRIES} of ${MAX_OPEN_BUG_ENTRIES + 3} open bug reports (most recent first).`,
      );

      const newest = capEntries[capEntries.length - 1]!;
      const oldestShown = capEntries[capEntries.length - MAX_OPEN_BUG_ENTRIES]!;
      expect(userPrompt).toContain(newest.id);
      // The boundary entry — the MAX_OPEN_BUG_ENTRIES-th newest — is in.
      expect(userPrompt).toContain(oldestShown.id);
      // The three oldest are the ones dropped, which is what "most recent
      // first" buys: a queue truncated from the wrong end would hide the
      // reports most likely to concern this loop's own change.
      for (const dropped of capEntries.slice(0, 3)) {
        expect(userPrompt).not.toContain(dropped.id);
      }
      expect(userPrompt.indexOf(newest.id)).toBeLessThan(userPrompt.indexOf(oldestShown.id));
      // Only the count cap acted here; these bodies are tiny.
      expect(userPrompt).not.toContain('open bug reports truncated');
    });

    it('caps one oversized body and marks the elision, so the stage knows it is partial', async () => {
      expect(longBodyEntry.body.length).toBeGreaterThan(MAX_OPEN_BUG_BODY_CHARS);
      const { userPrompt } = await assembleBugfixContext(longBodyProject, LOOP);

      expect(userPrompt).toContain('bug report body truncated');
      expect(userPrompt).toContain('characters omitted');
      expect(userPrompt).toContain('1 open bug report (most recent first).');
      // The tail really is gone, and the whole prompt is smaller than the one
      // body it inlines.
      expect(userPrompt).not.toContain(LONG_BODY_TAIL);
      expect(userPrompt.length).toBeLessThan(longBodyEntry.body.length);
    });

    it('caps the whole list by dropping whole entries, never slicing one mid-heading', async () => {
      const rawChars = longListEntries.reduce((n, e) => n + e.body.length, 0);
      expect(rawChars).toBeGreaterThan(MAX_INLINE_OPEN_BUGS_CHARS + 3_000);

      const { userPrompt } = await assembleBugfixContext(longListProject, LOOP);

      // The char cap really bit: fewer than the count cap survived.
      const shownIds = longListEntries.filter((e) => userPrompt.includes(e.id)).map((e) => e.id);
      expect(shownIds.length).toBeGreaterThan(0);
      expect(shownIds.length).toBeLessThan(longListEntries.length);

      // ...and it elided by dropping entries whole, so there is no sliced
      // list marker and every id that IS present carries its complete heading
      // and the start of its body. A mid-entry cut could otherwise emit a
      // half-written `### idea-00…`, which is copyable into `addressedBugIds`,
      // or an entry heading whose body had vanished.
      expect(userPrompt).not.toContain('open bug reports truncated');
      for (const e of longListEntries.filter((x) => shownIds.includes(x.id))) {
        expect(userPrompt).toContain(
          `### ${e.id} — ${e.title}   _(source: ${e.source}, filed ${e.createdAt.slice(0, 10)})_`,
        );
        expect(userPrompt).toContain(`Bug ${e.title.split(' ').pop()} has a very long description.`);
      }

      // The heading line must name the elision this cap caused too — a count
      // line claiming all 12 over a body holding 8 is exactly the "partial
      // queue reads as the whole one" failure the section exists to avoid.
      expect(userPrompt).toContain(
        `Showing ${shownIds.length} of ${longListEntries.length} open bug reports (most recent first).`,
      );
      // The ones dropped are the oldest, same as under the count cap.
      for (const dropped of longListEntries.slice(0, longListEntries.length - shownIds.length)) {
        expect(shownIds).not.toContain(dropped.id);
      }
      expect(userPrompt.length).toBeLessThan(MAX_INLINE_OPEN_BUGS_CHARS + 3_000);
    });

    it('still assembles the prompt, diff included, when the open-bug read throws', async () => {
      // Non-vacuous: the read really does reject for this project, rather than
      // quietly returning [].
      await expect(listOpenBugEntries(READ_FAIL_ID)).rejects.toThrow();

      const { userPrompt } = await assembleBugfixContext(readFailProject, LOOP);
      expect(userPrompt).toContain(DIFF_HEADING);
      expect(userPrompt).toContain('+one line');
      expect(userPrompt).toContain(CLOSING);
      expect(userPrompt).not.toContain(BUGS_HEADING);
    });
  });
});
