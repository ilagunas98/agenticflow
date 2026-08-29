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

/**
 * Every key in the index, keyed by `{loopId, stage}` — used by retention's
 * preview to compute which keys *would* be removed without mutating anything.
 */
export async function listSessionKeys(projectId: string): Promise<string[]> {
  const index = await readIndex(projectId);
  return Object.keys(index);
}

/**
 * Removes every session entry whose loopId (the part of `${loopId}:${stage}`
 * before the colon) is in `loopIdsToRemove`. Only the *active* loop's session
 * is ever resumable (`orchestrator.ts` only looks up
 * `state.currentLoopId`/`state.currentStage`), so pruning any other loop's
 * keys is always safe for Resume. A no-op index (nothing to remove, or no
 * index file at all) writes nothing and returns an empty array.
 */
export async function pruneSessions(projectId: string, loopIdsToRemove: string[]): Promise<string[]> {
  if (loopIdsToRemove.length === 0) return [];
  const toRemove = new Set(loopIdsToRemove);
  const index = await readIndex(projectId);
  const removed: string[] = [];
  for (const k of Object.keys(index)) {
    const loopId = k.split(':')[0] ?? k;
    if (toRemove.has(loopId)) {
      delete index[k];
      removed.push(k);
    }
  }
  if (removed.length > 0) {
    await writeIndex(projectId, index);
  }
  return removed;
}
