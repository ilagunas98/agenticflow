import { STAGES, type Stage, type StageStatus } from '../api/client';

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

export function StageTimeline({ currentStage, currentStatus }: { currentStage: Stage; currentStatus: StageStatus }) {
  const currentIndex = STAGES.indexOf(currentStage);
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.25rem', alignItems: 'center' }}>
      {STAGES.map((stage, i) => {
        const isCurrent = stage === currentStage;
        const isPast = i < currentIndex || (currentStage === 'IDEATION' && currentIndex === 0 && i === STAGES.length - 1);
        return (
          <div key={stage} style={{ display: 'flex', alignItems: 'center', gap: '0.25rem' }}>
            <div
              title={`${LABELS[stage]}${isCurrent ? ` (${currentStatus})` : ''}`}
              style={{
                padding: '0.3em 0.6em',
                borderRadius: 6,
                fontSize: '0.75em',
                fontWeight: isCurrent ? 700 : 500,
                background: isCurrent ? '#2563eb' : isPast ? '#e5e7eb' : '#f3f4f6',
                color: isCurrent ? '#fff' : isPast ? '#111' : '#999',
                border: isCurrent ? '2px solid #1d4ed8' : '1px solid transparent',
              }}
            >
              {LABELS[stage]}
            </div>
            {i < STAGES.length - 1 && <span style={{ color: '#ccc' }}>&rarr;</span>}
          </div>
        );
      })}
    </div>
  );
}
