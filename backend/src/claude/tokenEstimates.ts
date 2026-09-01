import fs from 'node:fs/promises';
import { z } from 'zod';
import * as paths from '../projects/paths.js';
import { stageTokenEstimateSchema, type StageTokenEstimate } from '../projects/schemas.js';
import { readFrontmatterDoc } from '../utils/markdown.js';

const stageTokenEstimatesSchema = z.array(stageTokenEstimateSchema);

/**
 * Reads back the remaining-stage token estimates Planning submitted via
 * `submit_plan`'s `stageEstimates` field, from that loop's `plan.md`
 * frontmatter. Decorative, like the usage probe and the repo-map generator:
 * a missing file, a missing field, or malformed frontmatter data are all
 * normal states for a plan written before this feature existed (or one whose
 * frontmatter is otherwise unreadable) and must never throw into a caller.
 */
export async function readStageTokenEstimates(
  projectId: string,
  loopId: string,
): Promise<StageTokenEstimate[]> {
  try {
    const raw = await fs.readFile(paths.planMdPath(projectId, loopId), 'utf8');
    const { data } = readFrontmatterDoc(raw);
    const result = stageTokenEstimatesSchema.safeParse((data as Record<string, unknown>).stageEstimates);
    return result.success ? result.data : [];
  } catch {
    return [];
  }
}
