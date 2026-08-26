import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, type AgentTeamArtifact, type AgentTeamMember } from '../api/client';

const KNOWN_TOOLS = ['Read', 'Write', 'Edit', 'Bash', 'Grep', 'Glob', 'Agent', 'NotebookEdit', 'WebFetch', 'WebSearch'];

function AgentCard({
  agent,
  projectId,
  loopId,
  editable,
}: {
  agent: AgentTeamMember;
  projectId: string;
  loopId: string;
  editable: boolean;
}) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [description, setDescription] = useState(agent.description);
  const [systemPrompt, setSystemPrompt] = useState(agent.systemPrompt);
  const [tools, setTools] = useState<string[]>(agent.tools ?? []);
  const [model, setModel] = useState(agent.model ?? '');
  const [maxTurns, setMaxTurns] = useState(agent.maxTurns?.toString() ?? '');

  const save = useMutation({
    mutationFn: () =>
      api.updateAgentTeamMember(projectId, loopId, agent.name, {
        description,
        systemPrompt,
        tools: tools.length ? tools : undefined,
        model: model || undefined,
        maxTurns: maxTurns ? Number(maxTurns) : undefined,
        permissionMode: agent.permissionMode,
        rationale: agent.rationale,
      }),
    onSuccess: () => {
      setEditing(false);
      void queryClient.invalidateQueries({ queryKey: ['agent-team', projectId, loopId] });
    },
  });

  const toggleTool = (tool: string) => {
    setTools((prev) => (prev.includes(tool) ? prev.filter((t) => t !== tool) : [...prev, tool]));
  };

  return (
    <div className="card card-tight" style={{ marginBottom: 'var(--space-3)' }}>
      <div className="spread">
        <h4 className="mono" style={{ color: 'var(--accent-cyan)' }}>
          {agent.name}
        </h4>
        {editable && !editing && (
          <button type="button" className="btn btn-sm" onClick={() => setEditing(true)}>
            Edit
          </button>
        )}
      </div>

      {!editing ? (
        <>
          <p style={{ margin: '0.5rem 0' }}>{agent.description}</p>
          <div className="row muted" style={{ fontSize: '0.8rem', gap: 6 }}>
            <span>
              <strong style={{ color: 'var(--text-secondary)' }}>Tools:</strong> {agent.tools?.join(', ') || 'inherits all'}
            </span>
            {agent.model && <span>· Model: {agent.model}</span>}
            {agent.maxTurns && <span>· Max turns: {agent.maxTurns}</span>}
          </div>
          <details style={{ marginTop: 'var(--space-2)' }}>
            <summary style={{ cursor: 'pointer', fontSize: '0.85rem', color: 'var(--text-secondary)' }}>System prompt</summary>
            <pre
              className="mono"
              style={{
                whiteSpace: 'pre-wrap',
                fontSize: '0.8rem',
                background: 'var(--bg-inset)',
                border: '1px solid var(--border)',
                padding: 'var(--space-3)',
                borderRadius: 'var(--radius-sm)',
                marginTop: '0.4rem',
                color: 'var(--text-secondary)',
              }}
            >
              {agent.systemPrompt}
            </pre>
          </details>
          <p className="muted" style={{ fontStyle: 'italic', marginTop: 'var(--space-3)', fontSize: '0.8rem' }}>
            Why: {agent.rationale}
          </p>
        </>
      ) : (
        <div className="stack" style={{ marginTop: 'var(--space-3)' }}>
          <label className="field">
            <span className="field-label">Description</span>
            <textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2} />
          </label>
          <label className="field">
            <span className="field-label">System prompt</span>
            <textarea value={systemPrompt} onChange={(e) => setSystemPrompt(e.target.value)} rows={6} />
          </label>
          <div>
            <div className="field-label" style={{ marginBottom: 6 }}>
              Tools
            </div>
            <div className="row" style={{ gap: 6 }}>
              {KNOWN_TOOLS.map((tool) => {
                const checked = tools.includes(tool);
                return (
                  <label key={tool} className={`checkbox-pill${checked ? ' checked' : ''}`}>
                    <input type="checkbox" checked={checked} onChange={() => toggleTool(tool)} /> {tool}
                  </label>
                );
              })}
            </div>
          </div>
          <div className="row" style={{ gap: 12 }}>
            <label className="field" style={{ flex: 1 }}>
              <span className="field-label">Model</span>
              <input value={model} onChange={(e) => setModel(e.target.value)} placeholder="inherit" />
            </label>
            <label className="field" style={{ flex: 1 }}>
              <span className="field-label">Max turns</span>
              <input value={maxTurns} onChange={(e) => setMaxTurns(e.target.value)} placeholder="none" />
            </label>
          </div>
          <div className="row">
            <button type="button" className="btn btn-primary btn-sm" onClick={() => save.mutate()} disabled={save.isPending}>
              {save.isPending ? 'Saving…' : 'Save'}
            </button>
            <button type="button" className="btn btn-sm" onClick={() => setEditing(false)} disabled={save.isPending}>
              Cancel
            </button>
          </div>
          {save.isError && <p className="callout-error">{(save.error as Error).message}</p>}
        </div>
      )}
    </div>
  );
}

export function AgentTeamEditor({
  team,
  projectId,
  loopId,
  editable,
}: {
  team: AgentTeamArtifact;
  projectId: string;
  loopId: string;
  editable: boolean;
}) {
  return (
    <div>
      {team.orchestrationNotes && (
        <p className="callout-info" style={{ marginBottom: 'var(--space-4)' }}>
          <strong style={{ color: 'var(--text-primary)' }}>Orchestration notes:</strong> {team.orchestrationNotes}
        </p>
      )}
      {team.agents.map((agent) => (
        <AgentCard key={agent.name} agent={agent} projectId={projectId} loopId={loopId} editable={editable} />
      ))}
    </div>
  );
}
