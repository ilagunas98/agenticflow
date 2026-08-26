import { loadState } from '../src/orchestrator/orchestrator.js';

export async function waitForStatus(
  projectId: string,
  predicate: (status: string) => boolean,
  timeoutMs = 5000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const state = await loadState(projectId);
    if (state && predicate(state.currentStatus)) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timed out waiting for stage status');
}
