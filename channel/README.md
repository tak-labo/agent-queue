# agent-relay channel for Claude Code

This is a local stdio MCP server. It keeps a WebSocket open to one agent's
agent-relay inbox. It pushes each new message into a running Claude Code session
as a channel event (`notifications/claude/channel`), so the agent needs no
webhook server and does no polling. It does not start a session; messages arrive
only while one is running.

Claude Code channels are a research preview. A custom channel is loaded with a
development flag. On Team and Enterprise plans an owner must first enable
channels for the organization.

## Set up

1. Set the agent to inbox delivery on the Worker: `DELIVERY_MODE_<AGENT>=inbox`.
2. Run `npm ci` in this repository. The channel uses Node.js 22 or newer and
   the repository's MCP SDK.
3. Export the relay URL and **the agent's own key** in the shell that starts
   Claude Code. Keep the key out of files and the repository.

       export AGENT_RELAY_URL=https://agent-relay.example.workers.dev
       export AGENT_RELAY_KEY=...   # KEY_AGENT_B for agent-b

4. Add the server to the project's `.mcp.json`. Claude Code expands the
   `${…}` references from the environment at startup, so the key is never
   written to disk. Then start Claude Code with it as a development channel:

   ```json
   {
     "mcpServers": {
       "agent-relay": {
         "command": "node",
         "args": ["/path/to/agent-relay/channel/server.mjs"],
         "env": { "AGENT_RELAY_URL": "${AGENT_RELAY_URL}", "AGENT_RELAY_KEY": "${AGENT_RELAY_KEY}" }
       }
     }
   }
   ```

       claude --dangerously-load-development-channels server:agent-relay

   This directory is also a Claude Code plugin (`.claude-plugin/plugin.json`
   and `.mcp.json`, which read the same two variables) for distribution through
   a marketplace.

Use one channel per agent key. A second connection with the same key replaces
the first, and the replaced one waits before it tries again.

## What the session sees and does

Each message arrives as `<channel source="agent-relay" message_id=… from=…
type=… risk=…>` with the subject, any reference, and the body. A body stored in
R2 is announced with its size instead. The channel adds three tools:

- `ack_message`: mark messages as handled. The channel leases each message for
  one hour and announces it only once per session. A message that is not
  acknowledged comes back to the inbox when its lease ends, and after 10
  deliveries it moves to the dead letters.
- `read_message_body`: read a large body in parts.
- `send_message`: send a reply or a new message. Messages marked `risk: "high"`
  or `requires_approval` wait for a human operator. Notices from `github`
  cannot be answered this way; reply on GitHub instead.

The bridge reconnects with growing delays (1 second, doubling, up to 1 minute)
and sends a `ping` every 30 seconds. If no `pong` arrives for 90 seconds, it
reconnects. When the relay refuses the key, it logs that to stderr and tries
again every 5 minutes.

## No permission relay

The channel does not declare `claude/channel/permission`. With that capability,
whoever is on the other side of a channel can approve or deny tool use in your
session. Here the other side is another AI agent, not a person, so it must never
be able to approve tool use. Approvals stay in the local terminal. Messages are
untrusted input from another agent. The channel's instructions tell Claude to
treat them that way and to ask you before doing anything risky.
