# MCP server with a sandbox, not a CLI

Claude Code can already write and run scripts, so a small CLI plus a skill would save similar tokens with far less code. We chose an MCP server that runs scripts in a sandbox because scripts run through Bash could bypass the read-only guard, while sandboxed scripts can only reach Tencent through it.

## Consequences

The guard prevents mistakes, not a hostile agent: Claude's Bash tool runs as the same user who owns the key file. A Claude Code deny rule covers that file, but real enforcement needs a read-only key from the cloud admin.
