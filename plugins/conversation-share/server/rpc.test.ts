import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { setImmediate } from "node:timers/promises";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { ZodType } from "zod";
import contribute from "../index.server.ts";
import * as rpc from "../shared/contracts.ts";

test("publish accepts a saved trailing slash and retry refuses to send to a different service", { timeout: 5000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "share-rpc-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const requests: string[] = [];
  async function listen(name: string) {
    const server = createServer((req, res) => {
      requests.push(name);
      req.resume();
      res.writeHead(401).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.closeAllConnections(); server.close(); });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return `http://127.0.0.1:${address.port}`;
  }
  const token = "test-token-with-more-than-24-characters";
  const url = await listen("original");
  const configDir = join(dir, "conversation-share");
  await mkdir(configDir);
  await writeFile(join(configDir, "connection.json"), JSON.stringify({ url: url + "/", token }));
  const timeline = { refetch: async () => ({
    entries: [{ seqStart: 1, seqEnd: 1, item: { type: "user_message", text: "private snapshot" } }],
  }) };
  const context = { paseo: { agents: { ref: () => ({ timeline }) } } };
  type Handler = (input: unknown, context: unknown) => unknown;
  const handlers = new Map<string, Handler>();
  const originalHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  try {
    t.after(contribute({
      handle({ name }: { name: string }, handler: Handler) { handlers.set(name, handler); },
    } as unknown as PluginServerContext));
  } finally {
    if (originalHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = originalHome;
  }
  async function call<T>(method: { name: string; input: ZodType; output: ZodType<T> }, input: unknown) {
    return method.output.parse(await handlers.get(method.name)!(method.input.parse(input), context));
  }
  const { draftId } = await call(rpc.preview, { agentId: "a" });
  const { id } = await call(rpc.publish, { draftId, title: "demo", entryIds: ["1-1"], requestId: "request" });
  async function failure() {
    while (!t.signal.aborted) {
      const job = await call(rpc.publicationStatus, { id });
      if (job.phase === "failed") return job.error!;
      await setImmediate();
    }
    throw new Error("Upload did not fail");
  }
  assert.match(await failure(), /Token/);
  assert.equal((await call(rpc.saveConfig, { url: await listen("replacement"), token })).ok, true);
  await call(rpc.retryPublication, { id });
  assert.match(await failure(), /地址已更换/);
  assert.deepEqual(requests, ["original"]);
});
