import path from 'node:path';
import { config } from '../config.js';
import { loopDirName } from '../utils/ids.js';

export function projectsRoot(): string {
  return path.join(config.dataDir, 'projects');
}

export function projectDir(projectId: string): string {
  return path.join(projectsRoot(), projectId);
}

export function projectJsonPath(projectId: string): string {
  return path.join(projectDir(projectId), 'project.json');
}

export function pipelineDir(projectId: string): string {
  return path.join(projectDir(projectId), 'pipeline');
}

export function stateJsonPath(projectId: string): string {
  return path.join(pipelineDir(projectId), 'state.json');
}

export function historyJsonlPath(projectId: string): string {
  return path.join(pipelineDir(projectId), 'history.jsonl');
}

export function ideationDir(projectId: string): string {
  return path.join(projectDir(projectId), 'ideation');
}

export function loopsDir(projectId: string): string {
  return path.join(projectDir(projectId), 'loops');
}

export function loopDir(projectId: string, loopId: string): string {
  return path.join(loopsDir(projectId), loopId);
}

export function loopIdeaPath(projectId: string, loopId: string): string {
  return path.join(loopDir(projectId, loopId), 'idea.md');
}

export function planDir(projectId: string, loopId: string): string {
  return path.join(loopDir(projectId, loopId), 'plan');
}

export function planMdPath(projectId: string, loopId: string): string {
  return path.join(planDir(projectId, loopId), 'plan.md');
}

export function planSessionPath(projectId: string, loopId: string): string {
  return path.join(planDir(projectId, loopId), 'session.json');
}

export function planReviewPath(projectId: string, loopId: string): string {
  return path.join(planDir(projectId, loopId), 'review.json');
}

export function agentTeamDir(projectId: string, loopId: string): string {
  return path.join(loopDir(projectId, loopId), 'agent-team');
}

export function implementationDir(projectId: string, loopId: string): string {
  return path.join(loopDir(projectId, loopId), 'implementation');
}

export function bugfixDir(projectId: string, loopId: string): string {
  return path.join(loopDir(projectId, loopId), 'bugfix');
}

export function knowledgeDir(projectId: string): string {
  return path.join(projectDir(projectId), 'knowledge');
}

export function knowledgeJsonlPath(projectId: string): string {
  return path.join(knowledgeDir(projectId), 'knowledge.jsonl');
}

export function knowledgeIndexPath(projectId: string): string {
  return path.join(knowledgeDir(projectId), 'knowledge-index.md');
}

export function codeDir(projectId: string): string {
  return path.join(projectDir(projectId), 'code');
}

export function liveAgentsDir(projectId: string): string {
  return path.join(codeDir(projectId), '.claude', 'agents');
}

export function watcherDir(projectId: string): string {
  return path.join(projectDir(projectId), 'watcher');
}

export function lastScannedCommitPath(projectId: string): string {
  return path.join(watcherDir(projectId), 'last-scanned-commit.txt');
}

export function suggestionsRawJsonlPath(projectId: string): string {
  return path.join(watcherDir(projectId), 'suggestions-raw.jsonl');
}

export function claudeSessionsDir(projectId: string): string {
  return path.join(projectDir(projectId), 'claude-sessions');
}

export function sessionIndexPath(projectId: string): string {
  return path.join(claudeSessionsDir(projectId), 'session-index.json');
}

export { loopDirName };
