# AAI

AAI (Always-on Assistant Interface) is a provider-neutral interface between an
app and assistants that run on their own: they have their own memory, tools and
schedule, and exist whether or not the app is open. It has no runtime
dependencies.

AAI covers identity, messages, turns, questions, stopping, and lending the app's
tools to an assistant. It does not schedule, trigger or orchestrate work; the
host app does that and sends an ordinary message.

> `aai` is a working name. Nothing is published to npm or PyPI.

## Two ways to deliver a message

| | Inbox (`aai/inbox`) | Direct (`aai/adapters/openclaw`, `aai/adapters/hermes`) |
|---|---|---|
| For | Assistants hosted by a provider, which call the app over MCP: ChatGPT Dots, Grok Bot, Claude Duet, Meta Muse | Assistants the app can reach: OpenClaw, Hermes |
| Starting work | The app wakes the assistant if it can, and the assistant claims the turn | The app submits the turn |
| Threads | One per connection, or one per authenticated route | A session per thread |
| Stop | Refuses further calls; the assistant itself may go on | Stops the run, confirmed by the assistant |

The host code is the same for both: `send`, `respond`, `events`, `cancel`,
`describe`, `disconnect`. `describe()` says what the connection can really do.

## Starting an assistant behind the inbox

| Way | For | How |
|---|---|---|
| `aai/wake/mcp-events` | ChatGPT Dots | The assistant subscribes at the inbox, and each wake is a signed POST to it |
| `aai/wake/webhook` | Grok Bot | A POST with a key to the webhook of a routine that the owner made |
| `aai/wake/check` | Meta Muse (experimental) | The assistant's own background check asks every few seconds whether work waits |
| `aai/wake/check` with `waiting` | Grok Bot, without copying a key (experimental) | The assistant watches the inbox's tool `list_waiting` every few minutes |
| No notifier | Claude Duet, or any of them | A person asks the assistant to check its inbox. `describe()` says `manual`. |

No wake says anything about the message. `PICKUP_PROMPT` in `aai/inbox` is the
instruction to put in a routine, or for a person to paste.

So that nobody has to copy instructions, give `createMcpHandler` a `setup`
function. The assistant then has a tool `set_up`: the user says "set up my inbox",
and the assistant subscribes, makes its routine or its check itself. `setupStep`
writes what the tool answers:

```ts
const handle = createMcpHandler(inbox.port, {
  events,
  setup: async () => setupStep({ wake: "mcp_events", ready: await events.available() }),
});
```

## When the app cannot reach the assistant

An OpenClaw or Hermes on a laptop or a home server is often out of the app's reach. Then
run the adapter beside the assistant and join the two with a link:

```ts
// Beside the assistant, with its store on that machine.
import { serveConnection } from "aai/client";
const client = serveConnection(await openOpenClaw({ /* … */ }));
const link = client.attach((frame) => socket.send(frame));

// In the app. `remote` is an ordinary AssistantConnection.
import { createRemoteConnection } from "aai/server";
const remote = createRemoteConnection();
const link = remote.attach((frame) => socket.send(frame));

// On both sides, for each new socket:
socket.on("message", (data) => link.receive(String(data)));
socket.on("close", () => link.detach());
```

For hosts in other languages, `aai-client` is the first half as a program: it
takes its configuration as the first line on stdin, then exchanges frames as
lines on stdin and stdout. `node --run build:binary` builds it as one file that
needs no Node. The second half also exists [for Python](clients/python/README.md).

AAI opens no socket itself. The app supplies a transport that keeps messages
whole and in order, connects again when it drops, notices when it died silently,
and has authenticated both sides. One link carries one connection. Calls and
event streams carry on over the next link, and nothing is sent to the assistant
twice. While the client is away, `describe()` says `unreachable` and `send`
throws a retryable error: the app half stores nothing, so keep the message and
send it again with the same ids. Keep the client's store too. With a new store,
use a new connection.

Assistants that call the app, like those behind the inbox, do not need this.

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
| Waking | The three ways are tested with simulated receivers, not yet with a real Dot, Grok or Muse. |
| Link (`aai/client`, `aai/server`) | Every conformance scenario passes over a link that keeps dropping, with the inbox, a real OpenClaw Gateway and a real Hermes. Not yet used in an app. |
| `aai-client` and the Python half | Tested together over a failing relay, and the standalone macOS build against a real OpenClaw Gateway. CI runs the standalone build on every system it is made for, except Apple silicon, which is tested by hand before a release. |
| OpenClaw | Tested against a real Gateway, version 2026.12.24, with a stub model. See [docs/openclaw.md](docs/openclaw.md). |
| Hermes | Tested against a real Hermes, version 1.1.2, with a stub model, including approvals and questions. See [docs/hermes.md](docs/hermes.md). |
| Proactive messages, attachments | Not started. |

To try any of the six, use the [testbed](examples/testbed/README.md). With
`node --run testbed -- --simulate` it needs no account.

## Development

```bash
corepack pnpm@12.16.1 install
node --run gate      # codegen check, build, types, rules, tests, Python tests, example (needs Python 3.11)
OPENCLAW_ENTRY=/path/to/node_modules/openclaw/openclaw.mjs node --run test:openclaw
HERMES_BIN=/path/to/hermes node --run test:hermes
```

The JSON Schemas in `spec/v1` are the source of truth. Edit them, then run
`node --run codegen`. A new adapter must pass every scenario in
`aai/conformance`.

CI does not test the Apple silicon build. Before a release, run this on such a Mac:

```bash
bun scripts/build-binary.ts darwin-arm64
AAI_CLIENT=build/aai-client-darwin-arm64 node --test test/client-program.test.ts
AAI_CLIENT=build/aai-client-darwin-arm64 node --run test:python
```

To release, set the version in `package.json` and `clients/python/pyproject.toml`,
then push an annotated tag `v<version>`. The workflow attaches `aai-client` for
each system, the Python package and `SHA256SUMS` to a GitHub release.
