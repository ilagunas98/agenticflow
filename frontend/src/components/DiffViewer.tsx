// Renders a raw unified diff (as produced by `git diff`, e.g. implementation/changes.diff)
// with simple line-based coloring. `react-diff-viewer-continued` was evaluated but doesn't
// fit here: it diffs two full content blobs (oldValue/newValue) for a single file, whereas
// our backend already hands us a computed multi-file unified diff — reconstructing full
// before/after file content just to feed it back into a diffing engine would be redundant
// work for no benefit.
export function DiffViewer({ diff }: { diff: string }) {
  if (!diff.trim()) {
    return <p className="muted">No changes.</p>;
  }

  const lines = diff.split('\n');

  return (
    <pre
      style={{
        margin: 0,
        padding: 'var(--space-4)',
        background: 'var(--bg-inset)',
        border: '1px solid var(--border)',
        color: 'var(--text-secondary)',
        borderRadius: 'var(--radius-md)',
        overflowX: 'auto',
        fontSize: '0.82rem',
        lineHeight: 1.6,
        fontFamily: 'var(--font-mono)',
      }}
    >
      {lines.map((line, i) => {
        let color = 'var(--text-secondary)';
        let background: string | undefined;
        if (line.startsWith('+++') || line.startsWith('---')) {
          color = 'var(--text-tertiary)';
        } else if (line.startsWith('+')) {
          color = 'var(--diff-add)';
          background = 'var(--diff-add-bg)';
        } else if (line.startsWith('-')) {
          color = 'var(--diff-del)';
          background = 'var(--diff-del-bg)';
        } else if (line.startsWith('@@')) {
          color = 'var(--diff-hunk)';
        } else if (line.startsWith('diff --git') || line.startsWith('index ')) {
          color = 'var(--diff-meta)';
        }
        return (
          <div key={i} style={{ color, background, whiteSpace: 'pre', padding: '0 0.3em', margin: '0 -0.3em' }}>
            {line.length ? line : ' '}
          </div>
        );
      })}
    </pre>
  );
}
