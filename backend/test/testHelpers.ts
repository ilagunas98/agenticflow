import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { loadState } from '../src/orchestrator/orchestrator.js';

export async function waitForStatus(
  projectId: string,
  predicate: (status: string) => boolean,
  timeoutMs = 5000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const state = await loadState(projectId);
    if (state && predicate(state.currentStatus)) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timed out waiting for stage status');
}

/**
 * Genuinely invokes a stage's real MCP submission-tool handler by connecting a
 * throwaway MCP `Client` to the server's live `McpServer` instance over an
 * in-memory transport, rather than hand-simulating the tool's side effect.
 * This is what makes a fake `QueryFn` actually flip the stage's
 * `wasSubmitted()` flag (see submissionTools.ts's `SubmissionServerHandle`) —
 * a fake that only writes the artifact file directly, or only yields a
 * `tool_use` SDKMessage block, never calls the real handler and would
 * incorrectly fail the postcondition check.
 */
export async function callSdkTool(
  serverConfig: McpSdkServerConfigWithInstance,
  toolName: string,
  args: Record<string, unknown>,
): Promise<void> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await Promise.all([client.connect(clientTransport), serverConfig.instance.server.connect(serverTransport)]);
  try {
    const result = await client.callTool({ name: toolName, arguments: args });
    if (result.isError) {
      throw new Error(`callSdkTool: ${toolName} returned an error: ${JSON.stringify(result.content)}`);
    }
  } finally {
    await client.close();
  }
}
