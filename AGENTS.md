# Working in this repository

- AAI defines an interface. Scheduling, triggers, recurring work, delegation
  policy and approvals policy belong to the host app. Do not add them.
- Nothing that ships names a host product (`check:rules` enforces it).
- `spec/v1` is authoritative. `src/generated` and `json-schema` are generated.
- Change turn state only through `Journal.write`, so a state change and its
  event are stored together.
- Never resend a turn whose outcome is unknown. Report `uncertain`.
- A capability in `describe()` is a promise. Declare it only when a test proves it.
- Reach a provider only through an interface it documents for outside clients.
- A fake is not evidence about a provider. When you change the OpenClaw adapter,
  run `test:openclaw` too, and copy what the real Gateway did into
  `test/fake-gateway.ts`. The same goes for Hermes, with `test:hermes` and
  `test/fake-hermes.ts`.
- `node --run gate` runs every check. Use pnpm through corepack, 12.16.1.
