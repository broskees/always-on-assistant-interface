// A host sends a message, an assistant picks it up from the inbox and answers.
// Here the assistant is a few lines of code. A real one makes the same calls
// through MCP: serve `createMcpHandler(inbox.port)` and connect the assistant to it.

import { MemoryStore } from "aai";
import { openInbox } from "aai/inbox";

const inbox = await openInbox({ connectionId: "my-assistant", store: new MemoryStore() });
await inbox.send({ threadId: "chat-1", turnId: "turn-1", messageId: "message-1", text: "What is on my calendar?" });

const work = await inbox.port.claimNext({});
if (work.status !== "claimed") throw new Error("Nothing to do.");
await inbox.port.finish({}, { claimId: work.claimId, text: "You have one meeting, at noon." });

for await (const event of inbox.events()) {
  console.log(event.type, "state" in event ? event.state : "text" in event ? event.text : "");
  if (event.type === "turn.updated" && event.state === "completed") break;
}
await inbox.close();
