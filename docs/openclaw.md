# OpenClaw adapter

Uses the [Gateway WebSocket protocol](https://docs.openclaw.ai/gateway/protocol),
version 4, which OpenClaw documents for third-party clients
([Building a Gateway client](https://docs.openclaw.ai/gateway/clients)).

## Setup

Create a device identity once with `createDeviceIdentity()` and keep it with your
secrets. On first contact a remote Gateway asks for approval: `describe()` then
reports `unreachable` with the command to run on the OpenClaw host. The adapter
asks for the scopes `operator.read` and `operator.write` only.

## Behavior seen on a real Gateway (2026.12.24)

The adapter depends on these, and some are not in OpenClaw's docs:

- A second message to a busy session joins the running reply by default, and its
  own run ends without an answer. The adapter sends a thread's turns one at a time.
- Run ids are tracked across all sessions. Equal ids in two sessions collide and
  one message is lost, so run ids include the connection.
- After a normal restart the Gateway marks the interrupted run `aborted` and
  continues the work under a new run id. The adapter finds the reply by its place
  in the session's history.
- If that restart comes just after the work began, the Gateway first sends an
  `aborted` event for the run, the same as for a stop, and then continues it all
  the same. So only a stop from the host makes a turn `cancelled`.
- After a crash (SIGKILL) the work was not continued within our test, although
  the docs say it can be. The turn becomes `uncertain`; if a reply comes later
  and no newer turn was sent, it completes the turn.
- `openclawDisplayContent` is often an empty list next to a full `content`.
- For some seconds after start, `chat.send` returns a retryable `UNAVAILABLE`.

## Limits

- No host tools, attachments or approvals. An OpenClaw agent asks its questions
  as normal text.
- One agent shares its memory and workspace between sessions, so threads are
  separate conversations but not isolated from each other.
- Text that starts with `/` is a command to OpenClaw. Turning that off needs
  admin scope, which the adapter does not ask for.
- Nothing else should write to the adapter's sessions: replies are attributed by
  position.
