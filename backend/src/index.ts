import { buildServer } from './api/server.js';
import { config } from './config.js';
import { configureAutoAdvance, registerStageHandler, recoverAll } from './orchestrator/orchestrator.js';
import {
  CommitMessageGenerator,
  registerCommitMessageGenerator,
} from './claude/commitMessageGenerator.js';
import {
  registerReleaseNotesGenerator,
  ReleaseNotesGenerator,
} from './claude/releaseNotesGenerator.js';
import { registerRepoMapGenerator, RepoMapGenerator } from './claude/repoMapGenerator.js';
import { registerModelProbe } from './claude/modelCatalog.js';
import { ModelProbe } from './claude/modelProbe.js';
import { registerUsageProbe } from './claude/planUsageService.js';
import { UsageProbe } from './claude/usageProbe.js';
import { startScheduler } from './orchestrator/scheduler.js';
import { AgentDesignStageHandler } from './orchestrator/stages/agentDesign.js';
import { BugfixStageHandler } from './orchestrator/stages/bugfix.js';
import { ImplementationStageHandler } from './orchestrator/stages/implementation.js';
import { PlanningStageHandler } from './orchestrator/stages/planning.js';
import { listProjects } from './projects/projectStore.js';
import {
  registerSuggestionGenerator,
  SuggestionGenerator,
} from './watcher/suggestionGenerator.js';
import {
  BugHuntGeneratorImpl,
  registerBugHuntGenerator,
} from './watcher/bugHuntGenerator.js';
import { logger } from './utils/logger.js';

async function main(): Promise<void> {
  registerStageHandler('PLANNING', new PlanningStageHandler());
  registerStageHandler('AGENT_DESIGN', new AgentDesignStageHandler());
  registerStageHandler('IMPLEMENTATION', new ImplementationStageHandler());
  registerStageHandler('BUGFIX', new BugfixStageHandler());

  // Registered only here, never in tests — so the suite can never spawn a real
  // Claude subprocess for post-stage suggestion generation.
  if (config.suggestionsEnabled) {
    registerSuggestionGenerator(new SuggestionGenerator());
  }

  // On-demand, full-repo Bug Hunt scan — registered only here for the same
  // reason as the suggestion generator above, so the test suite and seed
  // scripts never spawn a real Claude subprocess for it.
  if (config.bugHuntEnabled) {
    registerBugHuntGenerator(new BugHuntGeneratorImpl());
  }

  // Same reasoning: unregistered everywhere else, so the auto-commit that runs
  // before a push always falls back to its mechanical summary in tests.
  if (config.autoCommitEnabled) {
    registerCommitMessageGenerator(new CommitMessageGenerator());
  }

  // Same reasoning again: unregistered everywhere else, so an update's patch
  // notes always fall back to the raw commit list in tests and seed scripts.
  if (config.updateEnabled) {
    registerReleaseNotesGenerator(new ReleaseNotesGenerator());
  }

  // And again: unregistered everywhere else, so tests and seed scripts always
  // get the deterministic mechanical repo map rather than a Claude call.
  if (config.repoMapEnabled) {
    registerRepoMapGenerator(new RepoMapGenerator());
  }

  // Same reasoning once more: unregistered everywhere else, so the usage route
  // is a plain `{available:false}` in tests and the suite can never spawn the
  // probe's CLI subprocess.
  if (config.usageBannerEnabled) {
    registerUsageProbe(new UsageProbe());
  }

  // And once more, for the same load-bearing reason: the model catalog probe
  // exists only here, so no test and no seed script can ever spawn its CLI
  // subprocess — they always see an unknown catalog, which fails open.
  if (config.modelCatalogEnabled) {
    registerModelProbe(new ModelProbe());
  }

  configureAutoAdvance({
    enabled: config.autoAdvance,
    maxConcurrent: config.maxConcurrentStageRuns,
  });

  // Background ticker for the Task Scheduler. Started only here, gated by its
  // own kill switch (the preview/create/cancel routes work regardless) — never
  // from a test file, exactly like the generators registered above.
  if (config.schedulerEnabled) {
    startScheduler(config.schedulerPollIntervalMs);
  }

  const projects = await listProjects();
  await recoverAll(projects.map((p) => p.id));

  const app = await buildServer();
  await app.listen({ port: config.port, host: '0.0.0.0' });
  logger.info({ port: config.port, projects: projects.length }, 'server started');
}

main().catch((err) => {
  logger.error(err, 'fatal startup error');
  process.exit(1);
});
