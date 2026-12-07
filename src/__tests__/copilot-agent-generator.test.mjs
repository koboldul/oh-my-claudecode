import { describe, expect, it } from 'vitest';
import { transformCopilotAgent } from '../../scripts/generate-copilot-agents.mjs';

const desktopTools = 'Artifact, ArtifactComments, ArtifactData, ArtifactCheck, mcp__ccd_turn__*, mcp__ccd_session__*, mcp__visualize__*, mcp__Claude_Browser__*';

function agentSource(disallowedTools) {
  return `---
name: executor
description: Implement code
model: sonnet
disallowedTools: ${disallowedTools}
---
Implement the task.
`;
}

describe('Copilot agent tool exclusions', () => {
  it('preserves read-only access when Claude Desktop exclusions are appended', () => {
    const output = transformCopilotAgent(agentSource(`Write, Edit, ${desktopTools}`));

    expect(output).toMatch(/^tools: \[execute, read, search, agent, web, todo\]$/m);
    expect(output).not.toMatch(/^disallowedTools:/m);
  });

  it('keeps editing available when only Claude Desktop tools are excluded', () => {
    const output = transformCopilotAgent(agentSource(desktopTools));

    expect(output).not.toMatch(/^tools:/m);
    expect(output).not.toMatch(/^disallowedTools:/m);
  });

  it('rejects unknown exclusions rather than silently dropping a restriction', () => {
    expect(() => transformCopilotAgent(agentSource('Write, Edit, UnknownTool')))
      .toThrow('unsupported disallowedTools');
  });
});
