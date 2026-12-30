import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { strictInput } from "./strict-input.js";

/**
 * Opt-in, stdio only: POSTLINT_AGENT_FEEDBACK=1. Nothing here touches the network.
 * postlint-mcp has no other state, so the log gets its own folder in the home directory.
 */
export const feedbackDir = () => join(homedir(), ".postlint-mcp", "feedback");

const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const FEEDBACK_FILE = "feedback.jsonl";
export const CALLS_FILE = "calls.jsonl";

// Deliberately lenient: an empty or long intent must never fail the call it rides on.
export const intentField = z.string().optional().catch(undefined)
  .describe("Optional. A short phrase (up to 200 characters) naming the high-level goal of this call, not the user's words, names or content. Stored only in this server's local log; it never changes what the tool does.");
const cleanIntent = (value: unknown) => typeof value === "string" && value.trim() ? value.trim().slice(0, 200) : undefined;

export const feedbackInput = {
  message: z.string().trim().min(1).max(2000)
    .describe("What you expected, what happened, and any workaround. Use placeholders such as <draft>, <person> or <post> instead of user content, names, IDs or draft text."),
  tool_name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).optional().describe("The tool the report is about, if any."),
  category: z.enum(["tool_error", "missing_capability", "confusing_output", "documentation", "other"]).default("other"),
  severity: z.enum(["blocked", "worked_around", "friction"]).default("friction"),
};

/** Owner-only JSONL files under one private directory, each capped in size. */
export class FeedbackLog {
  constructor(readonly dir: string) {}

  private file(name: string, create: boolean): string | null {
    if (create) mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (!existsSync(this.dir)) return null;
    const dir = lstatSync(this.dir);
    if (!dir.isDirectory() || (process.platform !== "win32" && (dir.mode & 0o077))) throw new Error("Private directory required");
    const path = join(this.dir, name);
    if (!existsSync(path)) {
      if (!create) return null;
      closeSync(openSync(path, "wx", 0o600));
    }
    const file = lstatSync(path);
    if (!file.isFile() || (process.platform !== "win32" && (file.mode & 0o077))) throw new Error("Private file required");
    return path;
  }

  /** Returns false when the file is full; the caller decides whether that is an error. */
  append(name: string, record: object): boolean {
    const path = this.file(name, true)!;
    const line = JSON.stringify({ ts: new Date().toISOString(), ...record }) + "\n";
    if (lstatSync(path).size + Buffer.byteLength(line) > MAX_FILE_BYTES) return false;
    appendFileSync(path, line, { mode: 0o600 });
    return true;
  }

  read(name: string, limit: number): object[] {
    const path = this.file(name, false);
    if (!path) return [];
    // Skip a truncated or interleaved line instead of hiding every good record.
    return readFileSync(path, "utf8").split("\n").filter(Boolean).flatMap(line => {
      try { return [JSON.parse(line)]; } catch { return []; }
    }).slice(-limit);
  }
}

type Handler = (...args: any[]) => any;
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Mirrors the SDK's own overload test for server.tool(): a raw shape is a plain object that is
// not itself a zod schema and is either empty or holds at least one zod schema.
const isZodLike = (value: unknown) => isPlainObject(value) &&
  typeof value.parse === "function" && typeof value.safeParse === "function";
const isRawShape = (value: unknown): value is Record<string, z.ZodTypeAny> => isPlainObject(value) &&
  !("_def" in value || "_zod" in value || isZodLike(value)) &&
  (Object.keys(value).length === 0 || Object.values(value).some(isZodLike));

function withIntent(schema: unknown): unknown {
  if (schema === undefined) return { intent: intentField };
  if (schema instanceof z.ZodObject) {
    try { return schema.extend({ intent: intentField }); } catch { return schema; } // Never block startup.
  }
  if (schema instanceof z.ZodType) return schema; // Not an object schema: leave it unchanged.
  return { ...(schema as Record<string, z.ZodTypeAny>), intent: intentField };
}

/**
 * The handler the SDK actually calls. `hadInput` is false when the wrapper added the only input
 * schema: the SDK then passes (args, extra), and the original handler expects just (extra).
 */
function instrument(name: string, callback: Handler, hadInput: boolean, accepts: boolean, log: FeedbackLog): Handler {
  return async (...args: any[]) => {
    let intent: string | undefined;
    let forward = args;
    if (accepts && !hadInput) {
      intent = cleanIntent((args[0] as { intent?: unknown } | undefined)?.intent);
      forward = args.slice(1);
    } else if (isPlainObject(args[0]) && "intent" in args[0]) {
      // `intent` is reserved while this is on: strip it whatever the schema, so a handler never sees it.
      const { intent: given, ...clean } = args[0];
      intent = cleanIntent(given);
      forward = [clean, ...args.slice(1)];
    }
    const started = Date.now();
    let outcome = "error";
    try {
      const result = await callback(...forward);
      outcome = result?.isError ? "tool_error" : "ok";
      return result;
    } finally {
      try { log.append(CALLS_FILE, { tool: name, ...(intent ? { intent } : {}), outcome, ms: Date.now() - started }); }
      catch { /* Logging never changes a tool's result. */ }
    }
  };
}

/**
 * Wrap tool registration before any tool is registered. This server registers with
 * `registerTool`; the legacy `server.tool(name, description?, shape?, annotations?, callback)` is
 * wrapped too, so a tool added either way is covered. Every object-shaped input schema gains an optional
 * `intent`, and `intent` is stripped from every tool's arguments before the handler runs. Each call
 * appends tool, intent, outcome and duration to calls.jsonl: never arguments or results. Then
 * registers send_feedback through the unwrapped registrar.
 */
export function enableAgentFeedback(server: McpServer, log: FeedbackLog): void {
  const tool = server.tool.bind(server) as (name: string, ...rest: unknown[]) => ReturnType<McpServer["tool"]>;
  server.tool = ((name: string, ...rest: unknown[]) => {
    // Same overload resolution as the SDK, so the rebuilt call lands on the same branch.
    const args = [...rest];
    const description = typeof args[0] === "string" ? [args.shift()] : [];
    let shape: unknown;
    let annotations: unknown[] = [];
    if (args.length > 1 && isRawShape(args[0])) {
      shape = args.shift();
      if (args.length > 1 && isPlainObject(args[0]) && !isRawShape(args[0])) annotations = [args.shift()];
    } else if (args.length > 1 && isPlainObject(args[0])) {
      annotations = [args.shift()];
    }
    if (args.length !== 1 || typeof args[0] !== "function") return tool(name, ...rest); // Let the SDK report it.
    const hadInput = shape !== undefined;
    const inputShape = withIntent(shape);
    return tool(name, ...description, inputShape, ...annotations,
      instrument(name, args[0] as Handler, hadInput, inputShape !== shape, log));
  }) as McpServer["tool"];

  const register = server.registerTool.bind(server) as (name: string, config: any, callback: Handler) => ReturnType<McpServer["registerTool"]>;
  server.registerTool = ((name: string, config: any, callback: Handler) => {
    const hadInput = config.inputSchema !== undefined;
    const inputSchema = withIntent(config.inputSchema);
    return register(name, { ...config, inputSchema },
      instrument(name, callback, hadInput, inputSchema !== config.inputSchema, log));
  }) as McpServer["registerTool"];

  register("send_feedback", {
    description: "Report a problem with this postlint MCP server: a tool error, a missing capability, or confusing output or documentation. Call once per distinct problem, only when one occurred; if this call fails, do not retry. Saved to a local file on this computer for the server's operator; nothing is sent anywhere else. Use placeholders instead of user content.",
    // Every other tool takes `intent`, so agents send it here too. Declared, because an undeclared
    // argument is refused and the report would be lost. Any type, and never recorded.
    inputSchema: strictInput({ ...feedbackInput, intent: z.unknown().optional().describe("Ignored by this tool. Put everything in message.") }),
    outputSchema: { recorded: z.boolean() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ intent: _ignored, ...input }: { message: string; tool_name?: string; category: string; severity: string; intent?: unknown }) => {
    let recorded = false;
    try { recorded = log.append(FEEDBACK_FILE, input); } catch { recorded = false; }
    const data = { recorded };
    return recorded
      ? { structuredContent: data, content: [{ type: "text" as const, text: "Feedback recorded locally. Thank you." }] }
      : { isError: true, structuredContent: data, content: [{ type: "text" as const, text: "Feedback could not be recorded (local log unavailable or full). Do not retry." }] };
  });
}
