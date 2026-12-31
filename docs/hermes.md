# Hermes adapter

Uses the [Runs API](https://hermes-agent.nousresearch.com/docs/user-guide/features/api-server)
of the Hermes API server, which Hermes documents for outside clients. Needs
version 1.1.2 or later: the adapter checks that Hermes keeps its idempotency keys
on disk, and stays `unreachable` with the reason if not.

## Setup

In `~/.hermes/.env` of that Hermes set `API_SERVER_ENABLED=true` and an
`API_SERVER_KEY`, then restart its gateway. The key gives full access to the
agent, terminal included, so treat it like a password. The address is
`http://localhost:8642`, and ends in `/p/<profile>` for a named profile.

## Behavior seen on a real Hermes (1.1.2)

- Asking twice with one idempotency key returns the first run, also after a
  restart. Keys are kept for a day. Once a run has a name, the adapter only reads
  it; a request that never got one and is older becomes `uncertain`.
- A normal restart waits for the running turn, and its answer is there afterwards.
- After a crash the run is `unknown` and Hermes holds every later turn of that
  session. The adapter reports the turn as `uncertain` and tells Hermes to give the
  run up. That does not run it again; it lets the next turn start.
- From then on Hermes calls such a run `cancelled`, the same word as for a stop.
  So a run that ended without a stop from the host is reported as `uncertain`.
- No event says that a queued run started. The adapter also reads the status.
- Every reader of a run's events gets them from the first one.
- Command approvals and questions become `request.opened`, and the answer goes
  back to the run. The question tool (`clarify`) is not in the API server's default
  tools; add it to `platform_toolsets.api_server` in `config.yaml` to use it.

## Limits

- No host tools or attachments.
- One agent shares its memory and files between sessions, so threads are separate
  conversations but not isolated from each other.
- A question that allows several choices takes one option, or free text.
