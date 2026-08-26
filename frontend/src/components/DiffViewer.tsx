// Renders a raw unified diff (as produced by `git diff`, e.g. implementation/changes.diff)
// with simple line-based coloring. `react-diff-viewer-continued` was evaluated but doesn't
// fit here: it diffs two full content blobs (oldValue/newValue) for a single file, whereas
// our backend already hands us a computed multi-file unified diff — reconstructing full
// before/after file content just to feed it back into a diffing engine would be redundant
// work for no benefit.
export function DiffViewer({ diff }: { diff: string }) {
  if (!diff.trim()) {
    return <p style={{ color: '#888' }}>No changes.</p>;
  }

  const lines = diff.split('\n');

  return (
    <pre
      style={{
        margin: 0,
        padding: '0.75rem',
        background: '#0d1117',
        color: '#c9d1d9',
        borderRadius: 6,
        overflowX: 'auto',
        fontSize: '0.85em',
        lineHeight: 1.5,
        fontFamily:
          'ui-monospace, SFMono-Regular, "SF Mono", Consolas, "Liberation Mono", Menlo, monospace',
      }}
    >
      {lines.map((line, i) => {
        let color = '#c9d1d9';
        let background: string | undefined;
        if (line.startsWith('+++') || line.startsWith('---')) {
          color = '#8b949e';
        } else if (line.startsWith('+')) {
          color = '#3fb950';
          background = 'rgba(63, 185, 80, 0.1)';
        } else if (line.startsWith('-')) {
          color = '#f85149';
          background = 'rgba(248, 81, 73, 0.1)';
        } else if (line.startsWith('@@')) {
          color = '#a5a5ff';
        } else if (line.startsWith('diff --git') || line.startsWith('index ')) {
          color = '#e3b341';
        }
        return (
          <div key={i} style={{ color, background, whiteSpace: 'pre' }}>
            {line.length ? line : ' '}
          </div>
        );
      })}
    </pre>
  );
}
