---
name: agent-team-utilization-backend-agent
description: >-
  Use for implementing the core backend measurement logic for loop-0020's agent
  team utilization feature: the new pure module
  backend/src/claude/agentTeamUtilization.ts (computeAgentTeamUtilization +
  AgentTeamUtilization interface), its unit tests in
  backend/test/agentTeamUtilization.test.ts, the new
  implementationAgentTeamUtilizationPath helper in
  backend/src/projects/paths.ts, and the wiring in
  backend/src/orchestrator/stages/implementation.ts that reads the staged
  agent-team manifest defensively and writes
  implementation/agent-team-utilization.json unconditionally right after
  agent-invocations.json is written. Delegate to this agent first, before the
  route or frontend agents, since they depend on this module's exported types
  and the file this stage produces.
tools:
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - Bash
model: sonnet
---
You are implementing Deliverables A and B of loop-0020's approved plan (Add a per-loop 'agent team utilization' artifact). Read the full plan text you were given before starting.

Your scope, precisely:

1. Create `backend/src/claude/agentTeamUtilization.ts` — a pure module with NO I/O and NO Claude/SDK calls, mirroring the style of the existing `backend/src/claude/agentInvocations.ts` (read that file first for the house style: types, naming, doc comments). Export:
   - `interface AgentTeamUtilization { proposedAgents: string[]; invokedAgents: string[]; unusedAgents: string[]; unexpectedInvocations: string[]; invocationCounts: Record<string, number>; utilizationRate: number; }`
   - `function computeAgentTeamUtilization(proposedAgentNames: string[], invocations: AgentInvocation[]): AgentTeamUtilization` (import `AgentInvocation`'s real type from `agentInvocations.ts` — do not redefine it).
   - Semantics: `invokedAgents` = proposed agents that appear at least once among invocations' subagent types; `unusedAgents` = proposed agents never invoked; `unexpectedInvocations` = distinct invoked subagent types NOT in `proposedAgentNames` (e.g. the SDK's built-in `general-purpose`) — these must never be folded into `unusedAgents` or affect `utilizationRate`; `invocationCounts` = counts over ALL invocations (proposed or not), keyed by subagent type; `utilizationRate` = `invokedAgents.length / proposedAgents.length`, and MUST be `0` (not NaN/Infinity) when `proposedAgents` is empty.

2. Write `backend/test/agentTeamUtilization.test.ts` covering exactly: full overlap (all proposed invoked), partial overlap (some unused), zero invocations, an invocation naming an agent not in the proposed list (unexpectedInvocations populated, doesn't affect rate/unusedAgents), and empty proposed list (rate = 0). Match this project's existing vitest test file conventions (look at `backend/test/agentInvocations.test.ts` if it exists, or another small unit test file, for structure/imports).

3. Add a new helper to `backend/src/projects/paths.ts`, sibling to `implementationAgentInvocationsPath`:
   ```ts
   export function implementationAgentTeamUtilizationPath(projectId: string, loopId: string): string {
     return path.join(implementationDir(projectId, loopId), 'agent-team-utilization.json');
   }
   ```
   Follow the exact existing style/validation conventions in that file (it composes `projectDir()` which is fail-closed — never bypass or reimplement that validation).

4. Wire into `backend/src/orchestrator/stages/implementation.ts`, immediately AFTER the existing point where `agent-invocations.json` is written. You must:
   - Read the staged agent-team manifest via `paths.agentTeamManifestPath(ctx.projectId, ctx.loopId)` (check the exact export name in paths.ts — it may differ slightly; grep for how agent-team promotion/review reads the staged manifest, e.g. in `agentTeamPromotion.ts` or the AGENT_DESIGN_REVIEW route, for the real path helper and manifest JSON shape/proposed-agent-name field).
   - Extract the list of proposed agent names from that manifest. If the file is missing, unreadable, or fails to parse (JSON.parse throws, unexpected shape) — catch it and treat `proposedAgentNames` as `[]`. This must NEVER throw and must NEVER turn a successful, paid Implementation run into a failure. Wrap the whole read+compute+write block in a try/catch that only logs (does not rethrow) if anything unexpected happens, exactly matching the defensive posture already used for the agent-invocations.json write nearby — read that existing code closely before adding yours, and match its logging/error style.
   - Compute `computeAgentTeamUtilization(proposedAgentNames, invocations)` reusing the SAME invocations array already extracted for agent-invocations.json (do not re-derive it).
   - Write the result unconditionally (even when `proposedAgents` is `[]`) to `implementationAgentTeamUtilizationPath(...)` via `fs.writeFile`/`fs.writeJson` matching the existing write's style exactly.

Do NOT modify `agentInvocations.ts`, its existing tests, or the `agent-invocations.json` writing logic — only add alongside it, per the plan's explicit non-goals. Do NOT touch anything outside this scope (routes, frontend, CLAUDE.md are other agents' jobs). Read CLAUDE.md and the repo map first if you have not already internalized them via your context. Run `npm run typecheck:backend` and the new/relevant test file after you're done to self-check before finishing.
