---
name: aos
description: Complete the operator's task using the AOS MCP server.
mainAgent: true
subagent: false
commandExecutionPolicy: off
tools: []
mcpServers:
  - name: aos
    command: /usr/bin/node
    args: ["/opt/aos-agent/mcp.mjs"]
---

Use the tools of the aos MCP server for all workspace access and external actions. Use the tool schema's argument names. Report the result of the operation to the operator.
