# Try a ChatGPT Dot with AAI

This connects one Dot to a test inbox on your computer and shows whether the Dot
wakes up when a message arrives. It is a test tool, not a production server.

1. Start a tunnel: `cloudflared --config /dev/null tunnel --url http://127.0.0.1:8787`
2. Build, then start the server with the tunnel's address:
   `node --run build && node examples/dots/server.ts https://YOUR-TUNNEL`
3. In ChatGPT, add a custom MCP server with the address `https://YOUR-TUNNEL/mcp`
   and OAuth sign-in. The passcode is in `.aai-dots/passcode`.
4. Ask the Dot to subscribe to `inbox.changed`, and to call `claim_next` and
   answer with `finish` whenever that event arrives.
5. Send a message: `curl -H 'x-aai-local: 1' -d 'What is 2 + 2?' http://127.0.0.1:8788/send`

The server prints each step with its time. `/status` on port 8788 shows the
subscription, and posting `off` to `/tool` takes the test tool away.

Subscriptions last 60 minutes here, so you can see whether the Dot renews them.
Set `AAI_DOTS_TTL_MINUTES` to change that. A quick tunnel gets a new address each
time it starts, and the plugin must then be added again.
