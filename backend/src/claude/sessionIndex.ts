import fs from 'node:fs/promises';
import * as paths from '../projects/paths.js';
import type { Stage } from '../orchestrator/stateMachine.js';

export interface SessionIndexEntry {
  sdkSessionId: string;
  cwd: string;
  updatedAt: string;
}

type SessionIndex = Record<string, SessionIndexEntry>;

function key(loopId: string, stage: Stage): string {
  return `${loopId}:${stage}`;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function readIndex(projectId: string): Promise<SessionIndex> {
  const p = paths.sessionIndexPath(projectId);
  if (!(await pathExists(p))) return {};
  return JSON.parse(await fs.readFile(p, 'utf8')) as SessionIndex;
}

async function writeIndex(projectId: string, index: SessionIndex): Promise<void> {
  await fs.mkdir(paths.claudeSessionsDir(projectId), { recursive: true });
  await fs.writeFile(paths.sessionIndexPath(projectId), JSON.stringify(index, null, 2), 'utf8');
}

export async function recordSession(
  projectId: string,
  loopId: string,
  stage: Stage,
  sdkSessionId: string,
  cwd: string,
): Promise<void> {
  const index = await readIndex(projectId);
  index[key(loopId, stage)] = { sdkSessionId, cwd, updatedAt: new Date().toISOString() };
  await writeIndex(projectId, index);
}

export async function getSession(
  projectId: string,
  loopId: string,
  stage: Stage,
): Promise<SessionIndexEntry | undefined> {
  const index = await readIndex(projectId);
  return index[key(loopId, stage)];
}
