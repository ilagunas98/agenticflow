export const STAGES = [
  'IDEATION',
  'PLANNING',
  'PLAN_REVIEW',
  'AGENT_DESIGN',
  'AGENT_DESIGN_REVIEW',
  'IMPLEMENTATION',
  'IMPLEMENTATION_REVIEW',
  'BUGFIX',
] as const;

export type Stage = (typeof STAGES)[number];

export const STAGE_STATUSES = [
  'pending',
  'running',
  'awaiting_review',
  'approved',
  'edited',
  'rejected',
  'failed',
  'failed_interrupted',
  'completed',
] as const;

export type StageStatus = (typeof STAGE_STATUSES)[number];

/** Stages that end with a human review gate, and the stage that gate advances into. */
export const REVIEW_GATES: Partial<Record<Stage, Stage>> = {
  PLAN_REVIEW: 'AGENT_DESIGN',
  AGENT_DESIGN_REVIEW: 'IMPLEMENTATION',
  IMPLEMENTATION_REVIEW: 'BUGFIX',
};

/** The "big" Claude-invoking stages, in pipeline order. */
export const CLAUDE_STAGES: Stage[] = ['PLANNING', 'AGENT_DESIGN', 'IMPLEMENTATION', 'BUGFIX'];

/** Maps a Claude stage to the review gate that follows it. */
export const NEXT_STAGE: Record<Stage, Stage | 'LOOP_COMPLETE'> = {
  IDEATION: 'PLANNING',
  PLANNING: 'PLAN_REVIEW',
  PLAN_REVIEW: 'AGENT_DESIGN',
  AGENT_DESIGN: 'AGENT_DESIGN_REVIEW',
  AGENT_DESIGN_REVIEW: 'IMPLEMENTATION',
  IMPLEMENTATION: 'IMPLEMENTATION_REVIEW',
  IMPLEMENTATION_REVIEW: 'BUGFIX',
  BUGFIX: 'LOOP_COMPLETE',
};

export function isReviewGate(stage: Stage): boolean {
  return stage in REVIEW_GATES;
}

export function isClaudeStage(stage: Stage): boolean {
  return CLAUDE_STAGES.includes(stage);
}

/** Guard: can `action` be applied to a stage currently in `status`? */
export function canTransition(status: StageStatus, action: 'start' | 'complete' | 'review'): boolean {
  switch (action) {
    // `failed` is startable so a stage that errored (SDK error, budget, bad
    // submission) can simply be retried from the GUI, fresh or resumed.
    case 'start':
      return (
        status === 'pending' ||
        status === 'rejected' ||
        status === 'failed' ||
        status === 'failed_interrupted'
      );
    case 'complete':
      return status === 'running';
    case 'review':
      return status === 'awaiting_review';
    default:
      return false;
  }
}
