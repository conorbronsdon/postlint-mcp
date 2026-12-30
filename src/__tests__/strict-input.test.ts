import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../server.js";
import { enableAgentFeedback, FeedbackLog } from "../agent-feedback.js";

/** A valid call for every tool. A tool added without an entry here fails the suite. */
const VALID: Record<string, Record<string, unknown>> = {
  check_post: { text: "hi", platform: "x" },
  check_post_all: { text: "hi" },
  platform_limits: {},
  send_feedback: { message: "example report" },
};

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

async function connect(flag: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "example-strict-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const server = createServer(
    flag ? { beforeRegistration: (s) => enableAgentFeedback(s, new FeedbackLog(join(dir, "log"))) } : {},
  );
  const client = new Client({ name: "strict-input-test", version: "0.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  cleanups.push(() => client.close());
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    return { isError: r.isError === true, text: (r.content as { text: string }[])[0]!.text };
  };
  return { dir, call, tools: (await client.listTools()).tools };
}

describe.each([false, true])("unknown arguments, agent feedback %s", (flag) => {
  it("advertises additionalProperties: false on every tool", async () => {
    const { tools } = await connect(flag);
    expect(tools.map((t) => t.name).sort()).toEqual(
      Object.keys(VALID).filter((n) => flag || n !== "send_feedback").sort(),
    );
    for (const t of tools) expect(t.inputSchema.additionalProperties, t.name).toBe(false);
  });

  it("refuses an unknown argument on every tool, naming it and every valid one", async () => {
    const { tools, call, dir } = await connect(flag);
    for (const { name, inputSchema } of tools) {
      const valid = Object.keys(inputSchema.properties ?? {}).join(", ");
      const r = await call(name, { ...VALID[name], max_length: 5 });
      expect(r.isError, name).toBe(true);
      expect(r.text, name).toContain(`Unknown argument: "max_length". Valid arguments: ${valid}.`);
      expect((await call(name, VALID[name]!)).isError, name).toBe(false);
      if (name !== "send_feedback") expect(valid.includes("intent"), name).toBe(flag);
    }
    if (!flag) expect(readdirSync(dir)).toEqual([]);
  });

  it("names every unknown argument, and a bad known one alongside", async () => {
    const { call } = await connect(flag);
    const r = await call("check_post", { txt: "hi", platfrom: "x", platform: "x" });
    expect(r.text).toContain('Unknown arguments: "txt", "platfrom"');
    expect(r.text).toContain("expected string, received undefined");
  });
});

describe("intent with strict inputs", () => {
  it("never fails a call when the flag is on, whatever its value", async () => {
    const { call } = await connect(true);
    for (const name of ["check_post", "check_post_all", "platform_limits"]) {
      for (const intent of ["check a post", "", null, 7, { a: 1 }, "y".repeat(5000)]) {
        expect((await call(name, { ...VALID[name], intent })).isError, name).toBe(false);
      }
    }
  });

  it("is an unknown argument like any other when the flag is off", async () => {
    const { call } = await connect(false);
    expect((await call("check_post_all", { text: "hi", intent: "x" })).text).toContain(
      'Unknown argument: "intent". Valid arguments: text.',
    );
  });

  it("does no work on a refused send_feedback", async () => {
    const { call, dir } = await connect(true);
    await call("send_feedback", { message: "example", severty: "blocked" });
    expect(readdirSync(dir)).toEqual([]);
  });
});
