# Testbed

Tries AAI with six assistants: ChatGPT Dots, Grok Bot, Claude Duet, Meta Muse,
OpenClaw and Hermes. It is a test tool for one person, not a production server.
A page on your machine shows each assistant, runs the same four checks on it, and
shows every step with its time.

| Command | What it tests |
|---|---|
| `node --run testbed -- --simulate` | Stand-ins for all six. No accounts, nothing leaves the machine. Shows that the testbed works, not that the real assistants do. |
| `node --run testbed` | Your own OpenClaw and Hermes. |
| `node --run testbed -- https://YOUR-ADDRESS` | All six. |

Open http://127.0.0.1:8788, choose an assistant and follow its steps there.

## The public address

Dots, Grok, Duet and Muse call the testbed, so they need an https address that
leads to port 8787 of this machine. Use a tunnel with a fixed name: a new address
means setting up every assistant again. Duet accepts only the normal https port.
Only MCP, signing in and Muse's check are served there. The page is on port 8788,
which listens on this machine alone; do not send a tunnel to it.

To open the page from another machine of yours, forward to port 8788 over a private
network only, and name the host it is opened under:
`AAI_TESTBED_PAGE_HOSTS=my-mac node --run testbed`. Whoever can open the page
controls the testbed and sees the passcode.

Each assistant has an address and a sign-in of its own (`/dot/mcp`, `/grok/mcp`
and so on). The passcode is on the page.

## The checks

| Check | Passes when |
|---|---|
| Takes a message and answers it | The answer holds the right sum |
| Uses a tool that the app lends | The tool was called, and the answer holds its random number |
| Asks a question and uses the answer | It asked through the app, and the answer holds the random code it was given |
| Can be stopped | The stop is confirmed and no late answer gets through |

An assistant has 10 minutes to pick a request up. Duet, and Muse without its
background check, wait for you: ask them to check their inbox when the page says
so. A question then needs a second pickup.

## Good to know

- Everything is kept in `.aai-testbed`, including the keys you enter. Delete the
  folder to start over.
- A Dot's subscription lasts one hour here, to show whether it is renewed.
- Sign-ins for Dots and Duet may only return to chatgpt.com and claude.ai. Grok and
  Muse do not document their return address, so the sign-in page shows it to you
  and the log records it.
