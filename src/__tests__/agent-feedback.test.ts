import { afterEach, describe, expect, it, vi } from "vitest";
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { createServer, TOOL_ANNOTATIONS } from "../server.js";
import { CALLS_FILE, enableAgentFeedback, FEEDBACK_FILE, FeedbackLog } from "../agent-feedback.js";

const dirs: string[] = [];
afterEach(() => { vi.unstubAllGlobals(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function tempDir() { const d = mkdtempSync(join(tmpdir(), "example-feedback-")); dirs.push(d); return join(d, "feedback"); }

async function connected(feedbackDirectory?: string, extra?: (server: McpServer) => void) {
  const log = feedbackDirectory ? new FeedbackLog(feedbackDirectory) : undefined;
  const server = createServer(log ? { beforeRegistration: s => enableAgentFeedback(s, log) } : {});
  extra?.(server);
  const client = new Client({ name: "example-feedback-test", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(ct), server.connect(st)]);
  return { client, close: async () => { await client.close(); await server.close(); } };
}
const lines = (path: string) => readFileSync(path, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l));
const ok = { content: [{ type: "text" as const, text: "ok" }] };
const noNetwork = () => vi.stubGlobal("fetch", vi.fn(() => { throw new Error("network call in a pure-compute test"); }));

describe("agent feedback is opt-in", () => {
  it("leaves the default catalog without intent or send_feedback", async () => {
    const c = await connected();
    try {
      const { tools } = await c.client.listTools();
      expect(tools.map(t => t.name).sort()).toEqual(["check_post", "check_post_all", "platform_limits"]);
      expect(tools.filter(t => "intent" in ((t.inputSchema.properties ?? {}) as object))).toEqual([]);
    } finally { await c.close(); }
  });
});

describe("agent feedback when enabled", () => {
  it("adds an optional intent to every tool and registers send_feedback", async () => {
    const c = await connected(tempDir());
    try {
      const { tools } = await c.client.listTools();
      expect(tools.map(t => t.name).sort()).toEqual(["check_post", "check_post_all", "platform_limits", "send_feedback"]);
      const feedback = tools.find(t => t.name === "send_feedback")!;
      expect(feedback.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
      expect(feedback.inputSchema.required).toEqual(["message"]);
      for (const tool of tools.filter(t => t.name !== "send_feedback")) {
        expect(tool.inputSchema.properties, tool.name).toHaveProperty("intent");
        expect((tool.inputSchema.properties as any).intent.type, tool.name).toBe("string");
        expect(tool.inputSchema.required ?? [], tool.name).not.toContain("intent");
        expect(tool.annotations, tool.name).toEqual(TOOL_ANNOTATIONS);
      }
    } finally { await c.close(); }
  });

  it("handles every server.tool overload: keeps description and annotations, adds intent", async () => {
    const seen: Record<string, unknown> = {};
    const record = (name: string) => async (...args: unknown[]) => {
      seen[name] = args.map(a => typeof a === "object" && a !== null && "signal" in a ? "extra" : a);
      return ok;
    };
    const hints = { readOnlyHint: true, openWorldHint: false };
    const c = await connected(tempDir(), server => {
      server.tool("example_bare", record("example_bare"));
      server.tool("example_described", "Described.", record("example_described"));
      server.tool("example_annotated", hints, record("example_annotated"));
      server.tool("example_described_annotated", "Described.", hints, record("example_described_annotated"));
      server.tool("example_empty_shape", {}, record("example_empty_shape"));
      server.tool("example_shape", { value: z.number() }, record("example_shape"));
      server.tool("example_shape_annotated", { value: z.number() }, hints, record("example_shape_annotated"));
      server.tool("example_full", "Described.", { value: z.number() }, hints, record("example_full"));
    });
    try {
      const { tools } = await c.client.listTools();
      const byName = Object.fromEntries(tools.map(t => [t.name, t]));
      for (const name of Object.keys(byName).filter(n => n.startsWith("example_"))) {
        expect(byName[name].inputSchema.properties, name).toHaveProperty("intent");
      }
      for (const name of ["example_described", "example_described_annotated", "example_full"]) expect(byName[name].description).toBe("Described.");
      for (const name of ["example_annotated", "example_described_annotated", "example_shape_annotated", "example_full"]) {
        expect(byName[name].annotations, name).toEqual(hints);
      }
      for (const name of Object.keys(byName).filter(n => n.startsWith("example_"))) {
        const args = name.includes("shape") || name === "example_full" ? { value: 1, intent: "check" } : { intent: "check" };
        const result = await c.client.callTool({ name, arguments: name === "example_empty_shape" ? { intent: "check" } : args });
        expect(result.isError, name).not.toBe(true);
      }
      expect(seen).toEqual({
        example_bare: ["extra"],
        example_described: ["extra"],
        example_annotated: ["extra"],
        example_described_annotated: ["extra"],
        example_empty_shape: [{}, "extra"],
        example_shape: [{ value: 1 }, "extra"],
        example_shape_annotated: [{ value: 1 }, "extra"],
        example_full: [{ value: 1 }, "extra"],
      });
    } finally { await c.close(); }
  });

  it("a real tool called with intent returns what it returns without it, and logs no arguments", async () => {
    noNetwork();
    const dir = tempDir();
    const text = "example private draft text https://example.com/a";
    const off = await connected();
    const on = await connected(dir);
    try {
      for (const [name, args] of [
        ["check_post", { text, platform: "x" }],
        ["check_post_all", { text }],
        ["platform_limits", { platform: "bluesky" }],
      ] as const) {
        const plain = await off.client.callTool({ name, arguments: args });
        const withIntent = await on.client.callTool({ name, arguments: { ...args, intent: "check a launch post" } });
        expect(withIntent, name).toEqual(plain);
        expect(JSON.stringify(withIntent)).not.toContain("check a launch post");
      }
      const calls = lines(join(dir, CALLS_FILE));
      expect(calls.map(c => c.tool)).toEqual(["check_post", "check_post_all", "platform_limits"]);
      for (const call of calls) {
        expect(call).toMatchObject({ intent: "check a launch post", outcome: "ok" });
        expect(Object.keys(call).sort()).toEqual(["intent", "ms", "outcome", "tool", "ts"]);
        expect(JSON.stringify(call)).not.toContain("example private draft text");
      }
    } finally { await off.close(); await on.close(); }
  });

  it("logs a tool error as tool_error", async () => {
    const dir = tempDir();
    const c = await connected(dir, server => server.tool("example_fails", async () => ({ ...ok, isError: true })));
    try {
      await c.client.callTool({ name: "example_fails", arguments: {} });
      expect(lines(join(dir, CALLS_FILE))[0]).toMatchObject({ tool: "example_fails", outcome: "tool_error" });
    } finally { await c.close(); }
  });

  it("never passes intent to a handler, with or without an input schema", async () => {
    const seen: unknown[] = [];
    const push = async (...args: unknown[]) => {
      seen.push(typeof args[0] === "object" && args[0] !== null && "signal" in args[0] ? "extra" : args[0]);
      return ok;
    };
    const c = await connected(tempDir(), server => {
      // server.tool only accepts raw shapes in this SDK, so the strict and union probes use registerTool, which is wrapped too.
      server.registerTool("example_probe", { inputSchema: z.object({ value: z.number() }).strict() }, push);
      // Not a ZodObject, and lets unknown keys through: the wrapper cannot extend it but still strips.
      server.registerTool("example_union", { inputSchema: z.union([z.object({ value: z.number() }).passthrough(), z.object({ other: z.string() })]) }, push);
      server.tool("example_shape", { value: z.number() }, push);
      server.tool("example_bare", push);
      server.registerTool("example_bare_config", {}, push);
    });
    try {
      await c.client.callTool({ name: "example_probe", arguments: { value: 1, intent: "check" } });
      await c.client.callTool({ name: "example_union", arguments: { value: 2, intent: "check" } });
      await c.client.callTool({ name: "example_shape", arguments: { value: 3, intent: "check" } });
      await c.client.callTool({ name: "example_bare", arguments: { intent: "check" } });
      await c.client.callTool({ name: "example_bare_config", arguments: { intent: "check" } });
      expect(seen).toEqual([{ value: 1 }, { value: 2 }, { value: 3 }, "extra", "extra"]);
    } finally { await c.close(); }
  });

  it("never fails a call because of its intent, and truncates what it logs", async () => {
    noNetwork();
    const dir = tempDir();
    const c = await connected(dir);
    try {
      for (const intent of ["", "   ", null, 123, { goal: "x" }, "y".repeat(5000)]) {
        const result = await c.client.callTool({ name: "check_post", arguments: { text: "Hello world", platform: "bluesky", intent } });
        expect(result.isError, JSON.stringify(intent).slice(0, 20)).not.toBe(true);
        expect(JSON.parse((result.content as any)[0].text).length).toBe(11);
      }
      const calls = lines(join(dir, CALLS_FILE));
      expect(calls).toHaveLength(6);
      expect(calls.slice(0, 5).every(call => !("intent" in call))).toBe(true);
      expect(calls[5].intent).toBe("y".repeat(200));
    } finally { await c.close(); }
  });

  it("records feedback in an owner-only local file and reads it back", async () => {
    const dir = tempDir();
    const c = await connected(dir);
    try {
      const result = await c.client.callTool({ name: "send_feedback", arguments: {
        message: "Expected <post> to fit at 280; got over by 3. Worked around by trimming a link.",
        tool_name: "check_post", category: "confusing_output", severity: "worked_around" } });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual({ recorded: true });
      expect(JSON.stringify(result)).not.toContain(dir);
      const [report] = lines(join(dir, FEEDBACK_FILE));
      expect(report).toMatchObject({ tool_name: "check_post", category: "confusing_output", severity: "worked_around" });
      if (process.platform !== "win32") {
        expect(statSync(dir).mode & 0o777).toBe(0o700);
        expect(statSync(join(dir, FEEDBACK_FILE)).mode & 0o777).toBe(0o600);
      }
      expect(new FeedbackLog(dir).read(FEEDBACK_FILE, 10)).toEqual([report]);
    } finally { await c.close(); }
  });

  it("records a report that carries an intent of any type, without storing the intent", async () => {
    const dir = tempDir();
    const c = await connected(dir);
    const intents = ["report a bug", "", null, 7, true, ["a"], { goal: "x" }];
    try {
      for (const [i, intent] of intents.entries()) {
        const result = await c.client.callTool({ name: "send_feedback", arguments: { message: `report ${i}`, intent } });
        expect(result.structuredContent, JSON.stringify(intent)).toEqual({ recorded: true });
      }
      const reports = lines(join(dir, FEEDBACK_FILE));
      expect(reports.map(r => r.message)).toEqual(intents.map((_, i) => `report ${i}`));
      for (const report of reports) expect(report).not.toHaveProperty("intent");
    } finally { await c.close(); }
  });

  it("rejects empty or oversized reports before writing", async () => {
    const dir = tempDir();
    const c = await connected(dir);
    try {
      for (const message of ["", "   ", "x".repeat(2001)]) {
        const result = await c.client.callTool({ name: "send_feedback", arguments: { message } });
        expect(result.isError).toBe(true);
      }
      expect(new FeedbackLog(dir).read(FEEDBACK_FILE, 10)).toEqual([]);
    } finally { await c.close(); }
  });

  it("skips a corrupt line, and the read limit counts only good records", () => {
    const dir = tempDir();
    const log = new FeedbackLog(dir);
    log.append(FEEDBACK_FILE, { message: "first" });
    appendFileSync(join(dir, FEEDBACK_FILE), "{\"truncated\n");
    log.append(FEEDBACK_FILE, { message: "second" });
    expect(log.read(FEEDBACK_FILE, 10).map((r: any) => r.message)).toEqual(["first", "second"]);
    expect(log.read(FEEDBACK_FILE, 2).map((r: any) => r.message)).toEqual(["first", "second"]);
  });

  it.skipIf(process.platform === "win32")("refuses a group-readable directory", () => {
    const dir = tempDir();
    const log = new FeedbackLog(dir);
    log.append(FEEDBACK_FILE, { message: "first" });
    chmodSync(dir, 0o755);
    expect(() => log.read(FEEDBACK_FILE, 10)).toThrow("Private directory required");
  });

  it.skipIf(process.platform === "win32")("refuses a symlinked log file", () => {
    const dir = tempDir();
    const log = new FeedbackLog(dir);
    log.append(CALLS_FILE, { tool: "x" });
    const target = join(dir, "..", "elsewhere.jsonl");
    writeFileSync(target, "", { mode: 0o600 });
    symlinkSync(target, join(dir, FEEDBACK_FILE));
    expect(() => log.append(FEEDBACK_FILE, { message: "x" })).toThrow("Private file required");
  });
});
