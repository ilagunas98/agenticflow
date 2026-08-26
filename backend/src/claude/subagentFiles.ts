import { subagentFrontmatterSchema, type SubagentFrontmatter } from '../projects/schemas.js';
import { readFrontmatterDoc, writeFrontmatterDoc } from '../utils/markdown.js';

export interface SubagentFileInput {
  name: string;
  description: string;
  systemPrompt: string;
  tools?: string[];
  model?: string;
  maxTurns?: number;
  permissionMode?: string;
  disallowedTools?: string[];
  effort?: string;
}

export interface ParsedSubagentFile {
  frontmatter: SubagentFrontmatter;
  systemPrompt: string;
}

/**
 * Renders a subagent into the exact standard Claude Code subagent file format:
 * YAML frontmatter + Markdown body (the body IS the subagent's system prompt).
 * This is the literal `.claude/agents/<name>.md` format Claude Code itself reads —
 * no bespoke spec.
 */
export function renderSubagentFile(agent: SubagentFileInput): string {
  const frontmatter: Record<string, unknown> = {
    name: agent.name,
    description: agent.description,
  };
  if (agent.tools?.length) frontmatter.tools = agent.tools;
  if (agent.model) frontmatter.model = agent.model;
  if (agent.maxTurns) frontmatter.maxTurns = agent.maxTurns;
  if (agent.permissionMode) frontmatter.permissionMode = agent.permissionMode;
  if (agent.disallowedTools?.length) frontmatter.disallowedTools = agent.disallowedTools;
  if (agent.effort) frontmatter.effort = agent.effort;
  return writeFrontmatterDoc(frontmatter, agent.systemPrompt);
}

/** Parses a `.claude/agents/*.md` file back into validated frontmatter + system prompt body. */
export function parseSubagentFile(raw: string): ParsedSubagentFile {
  const { data, content } = readFrontmatterDoc<Record<string, unknown>>(raw);
  return { frontmatter: subagentFrontmatterSchema.parse(data), systemPrompt: content };
}

export function subagentFileName(name: string): string {
  return `${name}.md`;
}
