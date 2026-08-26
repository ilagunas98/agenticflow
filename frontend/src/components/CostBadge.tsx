export function CostBadge({ costUsd, numTurns }: { costUsd?: number; numTurns?: number }) {
  if (costUsd === undefined) return null;
  return (
    <span style={{ fontSize: '0.85em', color: '#555' }}>
      ${costUsd.toFixed(4)}
      {numTurns !== undefined ? ` · ${numTurns} turn${numTurns === 1 ? '' : 's'}` : ''}
    </span>
  );
}
