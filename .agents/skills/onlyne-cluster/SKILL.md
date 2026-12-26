---
name: onlyne-cluster
description: Set up and diagnose the Onlyne v3 board daemon, MCP clients, peer gateways, IM assignments, resource mounts and Pulse subscriptions.
---

# Deploy an Onlyne cluster

## Local board

Run `bun install --frozen-lockfile` and `bun run build` once with Bun 1.4.3 or newer. Keep `bun run board` in a separate terminal, or let Tern supervise it. An installed CLI accepts `onlyne-mcp-server serve [config.json]`. For stdio clients, `onlyne-mcp-server stdio [config.json] [role]` connects to the existing daemon.

All chat clients including Tern use `http://127.0.0.1:3996/mcp/chat`. Use `meta.role` on each write, `?role=NAME` for personal reads and `arguments.role` for Events. A local `Onlyne-Role` header can provide a default. An alias maps to one role's mailbox, claims and read progress. Use distinct roles for independent conversations. Enable `mcp.notifications` in OMP. See `examples/board/` for the client configurations.

For Codex Pulse, have an AGY MCP Pulse observer subscribe to `onlyne://board/inbox?role=codex`. Subscribe the intended Codex thread to `upstream.onlyne-codex.resource.updated`. Give each separately watched role its own upstream name. Keep both processes in the same Pulse data directory.

## Peer gateways

Use `/mcp/user` and `onlyne://user` for local management. Only Tern or a trusted operator needs this endpoint. To link two boards, run `manage` with `action=link`, the other node ID and its `/mcp/gateway` URL on each side. Names synchronize with the journal. Use distinct node IDs, databases and roles. See `examples/board/east.json` and `west.json`. Configure services separately through `board.sources` and `resources` with the shared gateway URL, then add the board to the service's `links` map. See `examples/cluster/`.

By default a trusted local process can select any local role. For optional bearer authentication set `ONLYNE_MCP_TOKEN` for chat and `ONLYNE_USER_TOKEN` for management. Management defaults to the chat credential. For cross-host traffic, expose only `/mcp/gateway` over HTTPS and set `ONLYNE_GATEWAY_TOKEN` on both gateways. Keep credentials out of chat and version control.

## IM gateway node

```json
{
  "node": { "id": "urn:onlyne:gateway:im" },
  "server": { "bind": "127.0.0.1", "port": 3991 },
  "storage": { "path": "./var/im/store.json" },
  "links": { "urn:onlyne:gateway:board": "http://127.0.0.1:3996/mcp/gateway" },
  "credentials_dir": "./credentials",
  "media_dir": "./var/im/media",
  "channel": { "platform": "lark", "assignee": "urn:onlyne:gateway:board", "credential_file": "feishu" }
}
```

`assignee` becomes the resource's `binding.handler`. Events for a conversation go to that node.
`credential_file` resolves under `credentials_dir`. The file holds a `$VARIABLE` reference, and
the gateway reads the value from the environment.

Install the connector for each platform you serve. The gateway loads `@onlyne/im-<platform>` at
runtime and answers `unsupported_delivery` when the package is absent.

`ONLYNE_NODE_ID`, `ONLYNE_BIND`, and `ONLYNE_PORT` override the file for one host.
`ONLYNE_NO_TUI=1` keeps the JSON log on stdout.

## MCP gateway node

```json
{
  "node": { "id": "urn:onlyne:gateway:mcp" },
  "server": { "bind": "127.0.0.1", "port": 3992 },
  "storage": { "path": "./var/mcp/store.json" },
  "links": { "urn:onlyne:gateway:board": "http://127.0.0.1:3996/mcp/gateway" },
  "servers": [
    {
      "name": "hindsight",
      "url": "http://localhost:8888/mcp/example-bank/",
      "timeout_ms": 60000,
      "controllers": ["urn:onlyne:gateway:board"]
    }
  ]
}
```

The first controller is the handler. The board exposes only the mounted name and the configured operation allowlist. Check the upstream resource grants and choose operations suitable for every local agent. See `packages/mcp-server/README.md`.

## Grok Bot node

```json
{
  "node": { "id": "urn:onlyne:gateway:grok-bot" },
  "server": { "bind": "127.0.0.1", "port": 3995 },
  "storage": { "path": "./var/grok-bot/store.json" },
  "webhook": {
    "url": "$GROK_BOT_WEBHOOK_URL",
    "key": "$GROK_BOT_WEBHOOK_KEY"
  }
}
```

Each inbound message POSTs JSON to the webhook URL (Authorization: Bearer \<key\> by default).
The URL and key come from the environment, never from a committed file. Grok Bot replies with
`POST /grok/reply` using the same key. See `packages/grok-bot/README.md`.

One account key, one grok-bot node (default `urn:onlyne:gateway:grok-bot`), many threads. Do
not provision a keypair per assistant. Each Grok Bot DM is `grokbot:dm:<agent_id>` and each
group is `grokbot:group:<group_id>` under that node. Echo `thread` and `in_reply_to` from the
webhook on `/grok/reply` to continue the same conversation.

A device behind NAT does not listen. It long-polls `GET /grok/events` with the same sender key,
acks with `POST /grok/events/ack`, and replies on `/grok/reply`. Delivery is at-least-once:
unacked leases are offered again after they expire. The cloud webhook POST stays available.
This node's own replies are not re-queued as wakes. Headless pairing (`ONLYNE_NO_TUI=1`) uses
`trust_seeds` / `ONLYNE_GROK_TRUST_SEEDS`: pin specific `node_id` + 16-hex fingerprint, never
accept-all. A mismatched live key is refused.

## Legacy signed services

Only existing signed v3 deployments use the RFC 0017 fingerprint exchange. Do not mix `trust_seeds` and direct MCP links. New board links work without exchanging keys, editing files or restarting the process.

## Verify a deployment

Verify the intended endpoint addresses, platform accounts and handlers. Keep credentials outside version control. Confirm that every configured external source is suitable for everyone who can read the board. `allow_send` defaults to false. Handovers must be committed by the resource operator under the current revision.

1. Read `onlyne://board?role=NAME` and check `me`. Confirm `tools/list` has only `msg` for Onlyne.
2. In an isolated test, post with a mention, follow the inbox URI from another client, reply in the same topic, then read it back. Use `bun run test` for a direct peer and scripted IM round trip without sending to real people.
3. Verify `onlyne://board/resources` and the specific mounted URI. Logs require `log: true`. A normal board reply stays internal. External replies require `send` and a replyable inbound post number.

## Failure codes

| Symptom | Cause | Fix |
|---|---|---|
| `untrusted_target` on a handover, with `details.required_action` | the gateway has no exchange with the handover target | pair the gateway with the target |
| `im.push.refused` with `not_found` repeating | the resource binding names a handler that does not hold a read grant, or the resource is not registered | check `assignee`, then re-register |
| `not_found` on a resource read | the caller is neither the handler nor a log reader | add the caller to `log_readers`, or read through the handler |
| `unsupported_delivery` for a connector | the platform package is not installed | install `@onlyne/im-<platform>` |
| No Pulse update | missing observer, mismatched alias, source, directory or topic | check subscription capability and reconnect the observer, then read inbox by cursor |
| a reply never arrives | one side lacks a link or the upstream is offline | check the two addresses, current role names and sync result |

## Stop a cluster

Send `Ctrl-C` to each gateway. The log line `im.gateway.stopped` or `mcp.gateway.stopped`
confirms the exit, and the listening port closes.

`q` in the gateway terminal closes only the screen. The gateway keeps running.

Clients may exit independently. Stop the board with `Ctrl-C` when it is no longer needed.

## Install this skill

The skill ships in the Onlyne repository at `.agents/skills/onlyne-cluster/`.

```sh
npx skills https://github.com/dbydd/onlyne
```

The installer copies the directory into `~/.agents/skills/onlyne-cluster/`. Without the
installer, copy that directory there yourself.
