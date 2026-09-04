import { motion } from 'framer-motion';
import { STAGES, type Stage, type StageStatus, type StageTokenEstimate } from '../api/client';
import { estimatesForLoop, formatTokens } from '../lib/pipelineMetrics';

const LABELS: Record<Stage, string> = {
  IDEATION: 'Ideation',
  PLANNING: 'Planning',
  PLAN_REVIEW: 'Plan Review',
  AGENT_DESIGN: 'Agent Design',
  AGENT_DESIGN_REVIEW: 'Team Review',
  IMPLEMENTATION: 'Implementation',
  IMPLEMENTATION_REVIEW: 'Impl. Review',
  BUGFIX: 'Bug Fix',
};

export function StageTimeline({
  currentStage,
  currentStatus,
  tokenEstimates,
  loopId,
}: {
  currentStage: Stage;
  currentStatus: StageStatus;
  /** Keyed `"<loopId>:<STAGE>"`, same as `StateAndHistory.tokenEstimates`. Optional and
   * backward compatible — omit both this and `loopId` to render exactly as before. */
  tokenEstimates?: Record<string, StageTokenEstimate>;
  loopId?: string;
}) {
  const currentIndex = STAGES.indexOf(currentStage);
  const isRunning = currentStatus === 'running';
  const isReview = currentStatus === 'awaiting_review';
  const loopEstimates = tokenEstimates && loopId ? estimatesForLoop(tokenEstimates, loopId) : {};

  return (
    <div style={{ display: 'flex', alignItems: 'center', width: '100%', overflowX: 'auto', paddingBottom: 4 }}>
      {STAGES.map((stage, i) => {
        const isCurrent = stage === currentStage;
        const isPast = i < currentIndex;
        const connectorFilled = i < currentIndex;
        const estimate = loopEstimates[stage];
        const estimateSuffix = estimate
          ? ` — est. ~${formatTokens(estimate.estimatedTokens)} tokens: ${estimate.rationale}`
          : '';

        return (
          <div key={stage} style={{ display: 'flex', alignItems: 'center', flex: i < STAGES.length - 1 ? 1 : undefined }}>
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, flexShrink: 0 }}>
              <motion.div
                title={`${LABELS[stage]}${isCurrent ? ` (${currentStatus})` : ''}${estimateSuffix}`}
                animate={
                  isCurrent && isRunning
                    ? // Literal rgb, not var(--accent-violet): framer-motion's box-shadow
                      // keyframe interpolation parses colour stops itself and doesn't resolve
                      // CSS custom properties, so this has to stay a literal — it is
                      // --accent-violet's rgb value (139, 92, 246).
                      { boxShadow: ['0 0 0 0 rgba(139,92,246,0.45)', '0 0 0 8px rgba(139,92,246,0)'] }
                    : {}
                }
                transition={isCurrent && isRunning ? { duration: 1.6, repeat: Infinity, ease: 'easeOut' } : {}}
                style={{
                  width: 12,
                  height: 12,
                  borderRadius: '50%',
                  background: isCurrent
                    ? isReview
                      ? 'var(--status-review)'
                      : 'var(--accent-gradient)'
                    : isPast
                      ? 'var(--status-success)'
                      : 'var(--bg-elevated)',
                  border: isCurrent || isPast ? 'none' : '2px solid var(--border-strong)',
                }}
              />
              <span
                style={{
                  fontSize: '0.68rem',
                  fontWeight: isCurrent ? 700 : 500,
                  color: isCurrent ? 'var(--text-primary)' : isPast ? 'var(--text-secondary)' : 'var(--text-tertiary)',
                  whiteSpace: 'nowrap',
                }}
              >
                {LABELS[stage]}
              </span>
            </div>
            {i < STAGES.length - 1 && (
              <div style={{ flex: 1, height: 2, minWidth: 20, margin: '0 4px', marginBottom: 18, background: 'var(--border)', position: 'relative', borderRadius: 1 }}>
                <motion.div
                  initial={false}
                  animate={{ width: connectorFilled ? '100%' : '0%' }}
                  transition={{ duration: 0.5, ease: 'easeOut' }}
                  style={{ position: 'absolute', inset: 0, background: 'var(--status-success)', borderRadius: 1 }}
                />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
