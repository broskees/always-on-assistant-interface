// What the person does to connect an assistant, one step at a time. The menu
// names come from each provider's own documentation, except Muse's, which come
// from a guide by somebody else.

import type { ConnectionInfo } from "aai";
import type { Id } from "./assistants.ts";
import type { Result } from "./checks.ts";

export interface Step {
  title: string;
  done: boolean;
  text: string[];
  link?: { label: string; url: string };
  /** What to copy, and what it is for. */
  copy?: { label: string; text: string }[];
  /** Show the form for the address and the key. */
  form?: boolean;
  /** Show the button that tests again. */
  retry?: boolean;
}

export interface Progress {
  id: Id;
  base: string | undefined;
  signedIn: boolean;
  configured: boolean;
  setUp: boolean;
  connection: ConnectionInfo | undefined;
  answer: Result | undefined;
}

// Not "my inbox" alone: a real Dot took that for email.
const SAY = "Use the AAI testbed plugin (an MCP server, not email): call its set_up tool and do what it says.";
const ALLOW = "A sign-in page opens there. Come back here and press Allow.";

function add(id: Id, url: string): Pick<Step, "title" | "text" | "link" | "copy"> {
  const address = { label: "Copy address", text: url };
  switch (id) {
    case "dot":
      return { title: "Add the inbox to ChatGPT", text: ["Press the plus button, then Add custom MCP server. Name it AAI testbed, paste the address and choose OAuth.", ALLOW], link: { label: "Open ChatGPT plugins", url: "https://chatgpt.com/plugins" }, copy: [address] };
    case "duet":
      return { title: "Add the inbox to Claude", text: ["Press Add, then Add custom connector, and paste the address.", ALLOW], link: { label: "Open Claude connectors", url: "https://claude.ai/customize/connectors" }, copy: [address] };
    case "grok":
      return { title: "Add the inbox to your Bot", text: ["Send this message to your Bot.", ALLOW, "If the Bot cannot do it: Connect apps, Add a custom connector, Remote HTTPS, and paste the address."], copy: [{ label: "Copy message", text: `Add the MCP server ${url} with the name AAI testbed. It uses OAuth sign-in.` }, address] };
    default:
      return { title: "Add the inbox to Muse", text: ["Send this message to Muse.", ALLOW, "If Muse cannot do it: Settings, Connectors, Add custom connector, and paste the address."], copy: [{ label: "Copy message", text: `Create a custom connector for a new remote MCP server, then connect to it. Name: AAI testbed. Transport: remote streamable HTTP. URL: ${url}. Auth: OAuth.` }, address] };
  }
}

function test(ready: boolean, answer: Result | undefined, waiting: string): Step {
  const step = { title: "First test", done: answer?.status === "passed" };
  if (step.done) return { ...step, text: ["It took a message and answered it."] };
  if (answer?.status === "running") return { ...step, text: [waiting] };
  if (answer !== undefined) return { ...step, text: [answer.detail], retry: true };
  return { ...step, text: ["This runs by itself."], retry: ready };
}

export function connecting({ id, base, signedIn, configured, setUp, connection, answer }: Progress): Step[] {
  if (id === "openclaw" || id === "hermes") {
    const done = connection?.reachability === "reachable";
    const text =
      id === "openclaw"
        ? ["Enter the address and the token of your Gateway."]
        : ["In ~/.hermes/.env set API_SERVER_ENABLED=true and API_SERVER_KEY, then restart the Hermes gateway. Enter the address and the key here.", "For the question check, add clarify to platform_toolsets.api_server in ~/.hermes/config.yaml."];
    if (configured && !done) text.unshift(connection?.reason ?? "Connecting…");
    return [{ title: `Connect to ${id === "openclaw" ? "OpenClaw" : "Hermes"}`, done, text, form: true }, test(done, answer, "Waiting for its answer…")];
  }
  if (base === undefined) return [{ title: "Give the testbed a public address", done: false, text: ["This assistant calls the testbed. Start it with a public https address, as README.md says."] }];

  const wakes = connection?.pickup.mode === "notified" && connection.pickup.available === true;
  const first: Step = { ...add(id, `${base}/${id}/mcp`), done: signedIn };
  const say = { label: "Copy message", text: SAY };
  const finish: Step = { title: "Let it finish the setup", done: setUp && (wakes || id === "duet" || id === "muse"), text: ["Send it this message. It does the rest itself."], copy: [say] };
  // Adding it to ChatGPT does not give it to the Dot.
  if (id === "dot") finish.text = ["Click the Dot's name at the top of its chat, then Customize, Plugins, and install AAI testbed.", "Then send it this message."];
  if (id === "dot" && setUp && !wakes) finish.text = ["It has read what to do, and has not subscribed yet. If it stopped, send the message again."];
  const steps = [first, finish];
  if (id === "grok") {
    // The key must not go through the chat, so this part stays with the person.
    finish.done = setUp;
    steps.push({ title: "Give the testbed its webhook", done: configured, text: ["Open the routine that the Bot made in the Grok Bot desktop or phone app. The website does not show the key. Copy the URL and the key from its Webhook section. Do not paste them in a chat."], form: true });
  }
  const starts = id === "dot" || id === "grok" || wakes;
  steps.push(test(steps.every(({ done }) => done), answer, starts ? "The testbed woke it. Waiting for its answer…" : 'Waiting for it. If nothing happens, say "Check my inbox" to it.'));
  return steps;
}
