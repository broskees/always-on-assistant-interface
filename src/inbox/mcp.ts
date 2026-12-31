// The inbox as a stateless MCP server over Streamable HTTP. It answers every
// POST with one JSON body and opens no streams, so any instance of the host can
// serve any request.
//
// The host authenticates the request (OAuth, bearer token) and checks `Origin`
// before calling this, and passes what it proved as `caller`.

import { AaiError, toErrorData } from "../aai-error.ts";
import type { AssistantCaller, InboxPort } from "./connection.ts";

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];

const INSTRUCTIONS = [
  "This server is an inbox of requests from the user's own app.",
  "Call claim_next to take the next request, do the work with your own abilities, then call finish with the full answer.",
  "Pass the claimId from claim_next to every other tool.",
  "After finish, call claim_next again until it returns empty.",
].join(" ");

/**
 * What to tell an assistant so that it does the waiting work: as the instruction
 * of its routine, or pasted by a person when nothing can wake it. It holds
 * nothing about the request, which stays in the inbox until it is claimed.
 */
export const PICKUP_PROMPT =
  "Check my connected inbox: call claim_next. If it returns a request, do what the request asks and give the full answer with finish, then call claim_next again until it returns empty. If it is empty or busy at first, stop without a message.";

/** MCP Events methods. `createMcpEvents` in `aai/wake/mcp-events` implements them. */
export interface McpEvents {
  list(caller: AssistantCaller): Promise<object>;
  subscribe(caller: AssistantCaller, params: { [key: string]: unknown }): Promise<object>;
  unsubscribe(caller: AssistantCaller, params: { [key: string]: unknown }): Promise<object>;
}

/** What is left for the assistant to do before the inbox works. */
export interface SetupStep {
  status: "ready" | "incomplete";
  /** Written to the assistant, which follows it. */
  instructions: string;
}

export interface McpHandlerOptions {
  /** Lets the assistant subscribe to be woken. */
  events?: McpEvents;
  /**
   * Adds the tool `set_up`, so that the user can say "set up my inbox" instead
   * of copying instructions. Called each time; `setupStep` writes the answer.
   */
  setup?(caller: AssistantCaller): Promise<SetupStep>;
  /**
   * Adds the read-only tool `list_waiting`, for an assistant that watches its
   * connected apps and starts when a new item appears. `createCheckNotifier` in
   * `aai/wake/check` answers it.
   */
  waiting?(caller: AssistantCaller): Promise<{ items: { id: string }[] }>;
  serverInfo?: { name: string; version: string };
}

const SETUP_INSTRUCTIONS = " When the user asks to set up or finish connecting this inbox, call set_up and do what it returns.";

export type McpHandler = (request: Request, caller: AssistantCaller) => Promise<Response>;

type Json = { [key: string]: unknown };
interface McpTool {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: { [name: string]: Json }; required: string[] };
  annotations: { readOnlyHint: boolean };
  run(port: InboxPort, caller: AssistantCaller, args: never): Promise<unknown>;
}

const text = (description: string): Json => ({ type: "string", minLength: 1, description });
const CLAIM = text("The claimId from claim_next.");

function tool<A>(name: string, description: string, properties: { [name: string]: Json }, required: string[], readOnlyHint: boolean, run: (port: InboxPort, caller: AssistantCaller, args: A) => Promise<unknown>): McpTool {
  return { name, description, inputSchema: { type: "object", properties, required }, annotations: { readOnlyHint }, run: run as McpTool["run"] };
}

type Args<K extends keyof InboxPort> = InboxPort[K] extends (caller: AssistantCaller, input: infer A) => unknown ? A : never;

const INBOX_TOOLS: McpTool[] = [
  tool<{ requestKey?: string }>(
    "claim_next",
    "Take the next request. Returns the messages and a claimId, or status empty or busy. A resumed request carries the answers to your earlier questions.",
    { requestKey: text("Optional. Any unique value; repeat it when retrying after an error to get the same claim.") },
    [],
    false,
    (port, caller, args) => port.claimNext(caller, args),
  ),
  tool<Args<"getContext">>("get_context", "Read the current request again, including new messages and answers.", { claimId: CLAIM }, ["claimId"], true, (port, caller, args) =>
    port.getContext(caller, args),
  ),
  tool<Args<"reportProgress">>(
    "report_progress",
    "Tell the user what you are doing. Use it during long work, at least every few minutes, to keep the claim. When unreadMessages is above zero, call get_context.",
    { claimId: CLAIM, text: text("A short status note.") },
    ["claimId", "text"],
    false,
    (port, caller, args) => port.reportProgress(caller, args),
  ),
  tool<Args<"requestInput">>(
    "request_input",
    "Ask the user one question. When the status is waiting, stop working: the answer comes with a later claim_next.",
    {
      claimId: CLAIM,
      requestKey: text("A unique value for this question. Repeat it to check for the answer."),
      question: text("The question."),
      options: {
        type: "array",
        description: "Optional suggested answers.",
        items: { type: "object", properties: { optionId: text("Id"), label: text("What the user sees") }, required: ["optionId", "label"] },
      },
    },
    ["claimId", "requestKey", "question"],
    false,
    (port, caller, args) => port.requestInput(caller, args),
  ),
  tool<Args<"finish">>(
    "finish",
    "Give the final answer and close the request. When it returns unread_messages, the user wrote more: take that into account and call finish again.",
    { claimId: CLAIM, text: { type: "string", description: "The complete answer." }, outcome: { type: "string", enum: ["completed", "failed"], description: "Defaults to completed." } },
    ["claimId", "text"],
    false,
    (port, caller, args) => port.finish(caller, args),
  ),
];

const HOST_TOOLS: McpTool[] = [
  tool<Args<"searchTools">>(
    "search_tools",
    "Find tools the user's app lends you for this request. The set can change at any time.",
    { claimId: CLAIM, query: { type: "string", description: "Words to look for. Leave out to list all." } },
    ["claimId"],
    true,
    async (port, caller, args) => ({ tools: await port.searchTools(caller, args) }),
  ),
  tool<Args<"getToolSchema">>("get_tool_schema", "Read a tool's description and argument schema.", { claimId: CLAIM, name: text("The tool's name.") }, ["claimId", "name"], true, (port, caller, args) =>
    port.getToolSchema(caller, args),
  ),
  tool<Args<"callTool">>(
    "call_tool",
    "Run one of the tools from search_tools.",
    {
      claimId: CLAIM,
      callKey: text("A unique value for this action. Repeat it only to retry the same call; the tool then runs once."),
      name: text("The tool's name."),
      args: { type: "object", description: "Arguments that match the tool's schema." },
    },
    ["claimId", "callKey", "name"],
    false,
    (port, caller, args) => port.callTool(caller, args),
  ),
];

export function createMcpHandler(port: InboxPort, options: McpHandlerOptions = {}): McpHandler {
  const serverInfo = options.serverInfo ?? { name: "aai-inbox", version: "0.1.0" };
  const { events } = options;
  const setup = options.setup?.bind(options);
  const instructions = setup === undefined ? INSTRUCTIONS : INSTRUCTIONS + SETUP_INSTRUCTIONS;
  // The same list for every caller and every moment. Which host tools exist is
  // answered by search_tools, per turn.
  const tools = [...INBOX_TOOLS, ...(port.hasTools ? HOST_TOOLS : [])];
  const waiting = options.waiting?.bind(options);
  if (waiting !== undefined) {
    tools.push(tool("list_waiting", "List what waits in the inbox, without taking it. An item with a new id means that there is something new to take with claim_next.", {}, [], true, (_port, caller) => waiting(caller)));
  }
  if (setup !== undefined) {
    tools.push(tool("set_up", "Finish connecting this inbox. Call it when the user asks to set up the inbox, then do what the instructions say.", {}, [], false, (_port, caller) => setup(caller)));
  }

  const dispatch = async (method: string, params: Json, caller: AssistantCaller): Promise<unknown> => {
    switch (method) {
      case "initialize": {
        const requested = params.protocolVersion;
        const protocolVersion = typeof requested === "string" && VERSIONS.includes(requested) ? requested : VERSIONS[0];
        return { protocolVersion, capabilities: { tools: {}, ...(events === undefined ? {} : { events: {} }) }, serverInfo, instructions };
      }
      case "ping":
        return {};
      case "tools/list":
        return { tools: tools.map(({ run: _run, ...definition }) => definition) };
      case "tools/call": {
        const found = tools.find((candidate) => candidate.name === params.name);
        if (found === undefined) throw new McpRpcError(-32602, `Unknown tool: ${String(params.name)}`);
        const args = params.arguments ?? {};
        const problem = checkArguments(found, args);
        if (problem !== undefined) return toolResult({ code: "validation", message: problem }, true);
        try {
          return toolResult(await found.run(port, caller, args as never), false);
        } catch (error) {
          return toolResult(toErrorData(error), true);
        }
      }
      case "events/list":
      case "events/subscribe":
      case "events/unsubscribe":
        if (events === undefined) throw new McpRpcError(-32601, `Method not found: ${method}`);
        if (method === "events/list") return events.list(caller);
        return method === "events/subscribe" ? events.subscribe(caller, params) : events.unsubscribe(caller, params);
      default:
        throw new McpRpcError(-32601, `Method not found: ${method}`);
    }
  };

  return async (request, caller) => {
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
    const version = request.headers.get("mcp-protocol-version");
    if (version !== null && !VERSIONS.includes(version)) return rpcResponse(400, null, { error: { code: -32600, message: "Unsupported MCP protocol version." } });
    let message: unknown;
    try {
      message = await request.json();
    } catch {
      return rpcResponse(400, null, { error: { code: -32700, message: "Parse error." } });
    }
    if (!isObject(message) || message.jsonrpc !== "2.0") return rpcResponse(400, null, { error: { code: -32600, message: "Send one JSON-RPC 2.0 message." } });
    // Notifications and responses need no answer.
    if (typeof message.method !== "string" || message.id === undefined) return new Response(null, { status: 202 });
    try {
      return rpcResponse(200, message.id, { result: await dispatch(message.method, isObject(message.params) ? message.params : {}, caller) });
    } catch (error) {
      if (error instanceof McpRpcError) return rpcResponse(200, message.id, { error: { code: error.code, message: error.message, ...(error.data === undefined ? {} : { data: error.data }) } });
      return rpcResponse(200, message.id, { error: { code: -32603, message: error instanceof AaiError ? error.message : "Internal error." } });
    }
  };
}

/** An error answered as a JSON-RPC error rather than as a tool result. */
export class McpRpcError extends Error {
  readonly code: number;
  readonly data: object | undefined;
  constructor(code: number, message: string, data?: object) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

function rpcResponse(status: number, id: unknown, body: Json): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, ...body }), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

function toolResult(value: unknown, isError: boolean): Json {
  return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value, isError };
}

/** Checks the shapes used above: strings, enums, arrays and objects. Nested values are checked by the inbox. */
function checkArguments({ inputSchema }: McpTool, args: unknown): string | undefined {
  if (!isObject(args)) return "Arguments must be an object.";
  for (const name of inputSchema.required) if (args[name] === undefined) return `"${name}" is required.`;
  for (const [name, schema] of Object.entries(inputSchema.properties)) {
    const value = args[name];
    if (value === undefined) continue;
    const type = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
    if (type !== schema.type) return `"${name}" must be a value of type ${String(schema.type)}.`;
    if (schema.minLength !== undefined && value === "") return `"${name}" must not be empty.`;
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return `"${name}" must be one of: ${schema.enum.join(", ")}.`;
  }
  return undefined;
}

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
