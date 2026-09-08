import { evaluateModelSupport, getModelCatalog } from '../claude/modelCatalog.js';
import { LOOP_MODEL_ALIASES } from '../projects/schemas.js';
import { logger } from '../utils/logger.js';
import { OrchestratorError } from './errors.js';
import { readLoopModel } from './loopModel.js';

/**
 * The single entry point between a loop's persisted model choice and the SDK
 * `Options.model` that `startStage` passes down. Both call sites — `startStage`
 * and (for the availability half only) `startLoop` — go through here and
 * nowhere else, so the rules below exist in exactly one place.
 *
 * `OrchestratorError` is imported from `./errors.js`, never from
 * `orchestrator.js`: that module imports this one, and errors.ts exists
 * precisely to break that cycle (the `registerStageStarter` precedent).
 *
 * Two refusals, and they are deliberately asymmetric:
 *
 *  - **Structural** (`model.json` exists but does not parse). Refuse. A typo'd
 *    alias silently falling back to the session default means a whole loop runs
 *    on a model the operator did not choose and is never told about.
 *  - **Availability** (the alias parses but this account cannot select it).
 *    Refuse only on a definite `unsupported`; `ok` and `unknown` both proceed.
 *
 * And one non-refusal, which matters more than either: an **absent**
 * `model.json` is the normal state of every loop that never picked a model, so
 * it resolves to `{}` — exactly as it did before this module existed. Treating
 * absent like invalid would refuse every ordinary loop.
 */

/** `model === undefined` means inherit: no `Options.model` is passed at all. */
export interface ResolvedLoopModel {
  model?: string;
}

function acceptedAliases(): string {
  return LOOP_MODEL_ALIASES.join(', ');
}

function modelFileLabel(loopId: string): string {
  return `loops/${loopId}/model.json`;
}

/**
 * Is `model` one this Claude session can actually select?
 *
 * **Fail-open is the rule, and it is deliberate.** With no probe registered
 * (the whole test suite, `dev:stub`, every seed script), with
 * `MODEL_CATALOG_ENABLED=false`, or on a probe timeout/spawn failure, the
 * catalog reports `available: false` and `evaluateModelSupport` answers
 * `unknown` — which must start the stage exactly as it does today. The pipeline
 * is never gated on a probe. `getModelCatalog()` never throws, but the
 * try/catch is here anyway: a catalog failure turning into a refusal would be
 * the exact inversion of this rule.
 */
export async function checkModelAvailability(
  model: string,
): Promise<{ ok: true } | { ok: false; alternatives: string[] }> {
  try {
    const catalog = await getModelCatalog();
    const verdict = evaluateModelSupport(model, catalog);
    if (verdict.verdict === 'unsupported') return { ok: false, alternatives: verdict.alternatives };
    return { ok: true };
  } catch (err) {
    logger.debug(
      { model, err: err instanceof Error ? err.message : String(err) },
      'model catalog check failed; proceeding (fail-open)',
    );
    return { ok: true };
  }
}

/**
 * Resolves the model a stage should run on, refusing rather than silently
 * inheriting when the loop's recorded choice is unreadable or unusable.
 */
export async function resolveAndValidateLoopModel(
  projectId: string,
  loopId: string | undefined | null,
): Promise<ResolvedLoopModel> {
  if (!loopId) return {};

  const read = await readLoopModel(projectId, loopId);

  // The load-bearing case: no file at all is the normal state of a loop that
  // never picked a model. Inherit, silently, exactly as before.
  if (read.kind === 'absent') return {};

  if (read.kind === 'invalid') {
    throw new OrchestratorError(
      `Loop ${loopId}'s model selection is unreadable (${modelFileLabel(loopId)}: ${read.reason}). ` +
        `Accepted values are: ${acceptedAliases()}. Fix or delete that file, then start the stage again.`,
      409,
    );
  }

  // 'inherit' is never persisted by setLoopModel, but a hand-written file may
  // carry it and it means the same thing as no file at all.
  if (read.state.model === 'inherit') return {};

  const availability = await checkModelAvailability(read.state.model);
  if (!availability.ok) {
    throw new OrchestratorError(
      `Loop ${loopId} is configured to run on model '${read.state.model}', which this Claude session ` +
        `does not offer. Available models: ${availability.alternatives.join(', ')}. Start a new loop ` +
        `with a different model, or delete ${modelFileLabel(loopId)} to fall back to the session default.`,
      409,
    );
  }

  return { model: read.state.model };
}
