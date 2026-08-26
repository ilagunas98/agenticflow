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
    <div style={{ border: '1px solid #ddd', borderRadius: 8, padding: '0.9rem', marginBottom: '0.75rem' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
        <h4 style={{ margin: 0, fontFamily: 'monospace' }}>{agent.name}</h4>
        {editable && !editing && (
          <button type="button" onClick={() => setEditing(true)}>
            Edit
          </button>
        )}
      </div>

      {!editing ? (
        <>
          <p style={{ margin: '0.4rem 0' }}>{agent.description}</p>
          <p style={{ fontSize: '0.85em', color: '#666' }}>
            <strong>Tools:</strong> {agent.tools?.join(', ') || 'inherits all'}
            {agent.model ? ` · Model: ${agent.model}` : ''}
            {agent.maxTurns ? ` · Max turns: ${agent.maxTurns}` : ''}
          </p>
          <details>
            <summary style={{ cursor: 'pointer', fontSize: '0.9em' }}>System prompt</summary>
            <pre style={{ whiteSpace: 'pre-wrap', fontSize: '0.85em', background: '#f7f7f7', padding: '0.5rem', borderRadius: 4 }}>
              {agent.systemPrompt}
            </pre>
          </details>
          <p style={{ fontSize: '0.85em', color: '#888', fontStyle: 'italic', marginTop: '0.5rem' }}>
            Why: {agent.rationale}
          </p>
        </>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', marginTop: '0.5rem' }}>
          <label>
            Description
            <textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2} style={{ width: '100%' }} />
          </label>
          <label>
            System prompt
            <textarea value={systemPrompt} onChange={(e) => setSystemPrompt(e.target.value)} rows={6} style={{ width: '100%', fontFamily: 'monospace' }} />
          </label>
          <div>
            <div style={{ fontSize: '0.85em', marginBottom: '0.25rem' }}>Tools</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem' }}>
              {KNOWN_TOOLS.map((tool) => (
                <label key={tool} style={{ fontSize: '0.85em' }}>
                  <input type="checkbox" checked={tools.includes(tool)} onChange={() => toggleTool(tool)} /> {tool}
                </label>
              ))}
            </div>
          </div>
          <div style={{ display: 'flex', gap: '0.75rem' }}>
            <label style={{ flex: 1 }}>
              Model
              <input value={model} onChange={(e) => setModel(e.target.value)} placeholder="inherit" style={{ width: '100%' }} />
            </label>
            <label style={{ flex: 1 }}>
              Max turns
              <input value={maxTurns} onChange={(e) => setMaxTurns(e.target.value)} placeholder="none" style={{ width: '100%' }} />
            </label>
          </div>
          <div style={{ display: 'flex', gap: '0.5rem' }}>
            <button type="button" onClick={() => save.mutate()} disabled={save.isPending}>
              {save.isPending ? 'Saving…' : 'Save'}
            </button>
            <button type="button" onClick={() => setEditing(false)} disabled={save.isPending}>
              Cancel
            </button>
          </div>
          {save.isError && <p style={{ color: 'crimson' }}>{(save.error as Error).message}</p>}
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
        <p style={{ background: '#eff6ff', padding: '0.6rem', borderRadius: 6, fontSize: '0.9em' }}>
          <strong>Orchestration notes:</strong> {team.orchestrationNotes}
        </p>
      )}
      {team.agents.map((agent) => (
        <AgentCard key={agent.name} agent={agent} projectId={projectId} loopId={loopId} editable={editable} />
      ))}
    </div>
  );
}
