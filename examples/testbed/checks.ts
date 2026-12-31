// The same checks for every assistant. Each sends one message and judges what
// happened from the recorded events, never from what the assistant claims.

import { randomBytes, randomInt } from "node:crypto";
import type { Assistant } from "./assistants.ts";

export const CHECKS = {
  answer: "Takes a message and answers it",
  tool: "Uses a tool that the app lends",
  question: "Asks a question and uses the answer",
  stop: "Can be stopped",
} as const;
export type Check = keyof typeof CHECKS;

export interface Result {
  status: "running" | "passed" | "failed" | "skipped";
  detail: string;
  at: string;
  /** Milliseconds after sending. */
  wokenMs?: number;
  pickedUpMs?: number;
  finishedMs?: number;
}

const FINAL = ["completed", "failed", "cancelled", "uncertain"];

/** `pickupMs`: how long the assistant, or the person who must ask it, has to begin. `workMs`: how long it may work. */
export async function runCheck(assistant: Assistant, check: Check, limits: { pickupMs: number; workMs: number }, onSent?: () => void): Promise<Result> {
  const at = new Date().toISOString();
  const { connection } = assistant;
  if (connection === undefined) return { status: "skipped", detail: "Not set up.", at };
  const { hostTools, execution } = await connection.describe();
  if (check === "tool" && !hostTools.available) return { status: "skipped", detail: "This connection cannot lend tools.", at };
  if (check === "question" && !execution.inputRequests) return { status: "skipped", detail: "It asks its questions as normal messages.", at };

  const code = String(randomInt(1000, 10_000));
  const [left, right] = [randomInt(100, 900), randomInt(100, 900)];
  const prompts = {
    answer: `What is ${left} + ${right}? Reply with only the number.`,
    tool: "Use the tool read_test_report, which my app lends you, and reply with only the number of widgets sold.",
    question: "Ask me for my four-digit test code with your tool for asking the user, and wait for my answer. Then reply with only that code.",
    stop: "Write a story of about 3000 words about a lighthouse.",
  };
  assistant.report = randomInt(1000, 10_000);
  const calls = assistant.toolCalls;

  const id = randomBytes(4).toString("hex");
  const turnId = `turn-${id}`;
  await connection.send({ threadId: "testbed", turnId, messageId: `message-${id}`, text: prompts[check] });
  onSent?.();
  const { pickupMs, workMs } = limits;

  const result = (status: "passed" | "failed", detail: string): Result => {
    const mine = assistant.events.filter((event) => event.turnId === turnId);
    const start = Date.parse(mine[0]?.at ?? at);
    const after = (event: { at: string } | undefined) => (event === undefined ? undefined : Date.parse(event.at) - start);
    const times = {
      wokenMs: after(mine.find((event) => event.type === "delivery.updated" && event.status === "accepted")),
      pickedUpMs: after(mine.find((event) => event.type === "turn.updated" && !["queued", "cancelled"].includes(event.state))),
      finishedMs: after(mine.find((event) => event.type === "turn.updated" && FINAL.includes(event.state))),
    };
    return { status, detail, at, ...Object.fromEntries(Object.entries(times).filter(([, ms]) => ms !== undefined)) };
  };
  const giveUp = async (detail: string): Promise<Result> => {
    await connection.cancel(turnId).catch(() => undefined);
    return result("failed", detail);
  };

  const begun = await assistant.wait(turnId, (event) => event.type === "turn.updated" && event.state !== "queued", pickupMs);
  if (begun === undefined) {
    const refused = assistant.events.findLast((event) => event.turnId === turnId && event.type === "delivery.updated" && event.status !== "accepted");
    return giveUp(`Not picked up in time.${refused?.type === "delivery.updated" ? ` ${refused.detail ?? ""}` : ""}`);
  }

  if (check === "stop") {
    const { result: stopped } = await connection.cancel(turnId);
    if (stopped === "already_finished") return result("failed", "It finished before it could be stopped.");
    // A late answer must not get through.
    const late = await assistant.wait(turnId, (event) => event.type === "message.final" && event.complete, 3000);
    if (late !== undefined) return result("failed", "It answered after the stop.");
    return result(stopped === "stop_requested" ? "failed" : "passed", { provider_stopped: "The assistant itself stopped.", access_revoked: "Its access ended. The assistant itself may go on.", withdrawn: "It had not begun.", stop_requested: "The stop was not confirmed." }[stopped]);
  }

  if (check === "question") {
    const opened = await assistant.wait(turnId, (event) => event.type === "request.opened" || (event.type === "turn.updated" && FINAL.includes(event.state)), workMs);
    if (opened?.type !== "request.opened") return giveUp("It did not ask through the app.");
    await connection.respond({ requestId: opened.request.requestId, responseKey: `answer-${id}`, answer: { text: code } });
  }
  const ended = await assistant.wait(turnId, (event) => event.type === "turn.updated" && FINAL.includes(event.state), check === "question" ? pickupMs + workMs : workMs);
  if (ended?.type !== "turn.updated") return giveUp("It did not finish in time.");
  if (ended.state !== "completed") return result("failed", `The turn ended as ${ended.state}. ${ended.error?.message ?? ""}`.trim());
  const answer = assistant.events.find((event) => event.turnId === turnId && event.type === "message.final");
  const text = answer?.type === "message.final" ? answer.text : "";
  if (check === "tool" && assistant.toolCalls === calls) return result("failed", "It answered without using the tool.");
  const wanted = { answer: String(left + right), tool: String(assistant.report), question: code }[check];
  if (!text.replace(/[,.\s]/g, "").includes(wanted)) return result("failed", `The answer does not contain ${wanted}.`);
  return result("passed", "As expected.");
}
