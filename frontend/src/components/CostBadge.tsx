export function CostBadge({ costUsd, numTurns }: { costUsd?: number; numTurns?: number }) {
  if (costUsd === undefined) return null;
  return (
    <span className="mono muted">
      ${costUsd.toFixed(4)}
      {numTurns !== undefined ? ` · ${numTurns} turn${numTurns === 1 ? '' : 's'}` : ''}
    </span>
  );
}
