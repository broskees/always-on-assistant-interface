# AAI

AAI (Always-on Assistant Interface) is a provider-neutral interface between an
app and assistants that run on their own: they have their own memory, tools and
schedule, and exist whether or not the app is open. It has no runtime
dependencies.

AAI covers identity, messages, turns, questions, stopping, and lending the app's
tools to an assistant. It does not schedule, trigger or orchestrate work; the
host app does that and sends an ordinary message.

> `aai` is a working name. The package is private and not published.

## Two ways to deliver a message

| | Inbox (`aai/inbox`) | Direct (`aai/adapters/openclaw`) |
|---|---|---|
| For | Assistants hosted by a provider, which call the app over MCP | Assistants the app can reach |
| Starting work | The app wakes the assistant if it can, and the assistant claims the turn | The app submits the turn |
| Threads | One per connection, or one per authenticated route | A session per thread |
| Stop | Refuses further calls; the assistant itself may go on | Stops the run, confirmed by the Gateway |

The host code is the same for both: `send`, `respond`, `events`, `cancel`,
`describe`, `disconnect`. `describe()` says what the connection can really do.

## Example

See [`examples/inbox.ts`](examples/inbox.ts). To serve a real assistant:

```ts
import { createMcpHandler } from "aai/inbox";

const handle = createMcpHandler(inbox.port);
// In your HTTP route: authenticate the request and check Origin first.
const response = await handle(request, { routeId });
```

## What a host must know

- **`uncertain` is a real answer.** The assistant took the turn and went silent,
  so it may have acted. AAI never sends such a turn again. A late reply still
  completes it. Ask the person before you repeat the request as a new turn.
- **Retry freely.** Repeating `send` with the same `messageId`, or `respond` with
  the same `responseKey`, does nothing new.
- **Save the event cursor with your own data.** After a restart, `events(cursor)`
  continues there.
- **The store is yours.** Implement `Store` on your database; its one method is
  an atomic transaction per connection. `MemoryStore` and `SqliteStore`
  (`aai/node`) are included. AAI deletes no history; retention is up to you.
- **An account-wide connector proves little.** With `callerAuth: "account_wide"`,
  any conversation in the provider account may be the caller. A claim limits what
  a call can do but does not prove who made it. Lend only low-risk tools there.
- **Tools are checked on every call.** AAI asks `HostTools.list` again before each
  call. Tools with `requiresApproval` are refused in this version.

## Status

| | State |
|---|---|
| Inbox and MCP endpoint | Tested with the official MCP client. No hosted assistant (ChatGPT Dots, Grok Bot, Claude Duet, Meta Muse) has been connected yet. |
| Wake-up | MCP Events (`aai/wake/mcp-events`) is tested with a simulated receiver, not yet with a real ChatGPT Dot. See [examples/dots](examples/dots/README.md). |
| OpenClaw | Tested against a real Gateway, version 2026.12.24, with a stub model. See [docs/openclaw.md](docs/openclaw.md). |
| Hermes, proactive messages, approvals, attachments | Not started. |

## Development

```bash
corepack pnpm@12.16.1 install
node --run gate      # codegen check, build, types, rules, tests, example
OPENCLAW_ENTRY=/path/to/node_modules/openclaw/openclaw.mjs node --run test:openclaw
```

The JSON Schemas in `spec/v1` are the source of truth. Edit them, then run
`node --run codegen`. A new adapter must pass every scenario in
`aai/conformance`.
