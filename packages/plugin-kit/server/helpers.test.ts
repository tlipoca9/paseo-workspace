import assert from "node:assert/strict";
import { test } from "node:test";
import { createProviderModelCache, wrapRpc } from "@paseo-ws/kit/server";

test("models share in-flight requests, expire from resolution and support forced refresh", async () => {
  let time = 0;
  let calls = 0;
  const cache = createProviderModelCache({
    async listModels(provider) {
      await Promise.resolve();
      return { models: [{ id: provider, generation: ++calls, thinkingOptions: ["low"] }] };
    },
  }, { ttlMs: 50, now: () => time });
  const first = cache.get("a");
  const duplicate = cache.get("a");
  time = 100;
  assert.equal(await first, await duplicate);
  time = 149;
  assert.equal(await cache.get("a"), await first);
  assert.equal((await cache.get("b"))[0]?.id, "b");
  time = 150;
  assert.equal((await cache.get("a"))[0]?.generation, 3);
  assert.equal((await cache.get("a", true))[0]?.generation, 4);
});

test("model cache evicts the oldest successful fetch at capacity", async () => {
  let count = 0;
  const cache = createProviderModelCache({
    async listModels() { return { models: [++count] }; },
  }, { now: () => 0, maxEntries: 2 });
  await cache.get("a");
  await cache.get("b");
  await cache.get("c");
  assert.deepEqual(await cache.get("b"), [2]);
  assert.deepEqual(await cache.get("a"), [4]);
});

test("failed lookups preserve stale models without caching failures", async () => {
  let attempts = 0;
  const cache = createProviderModelCache({
    listModels() {
      attempts++;
      if (attempts === 1) throw new Error("cold");
      if (attempts === 3) return Promise.reject("offline");
      return Promise.resolve({ models: [attempts] });
    },
  }, { ttlMs: 0 });
  assert.deepEqual(await cache.get("x"), []);
  assert.deepEqual(await cache.get("x"), [2]);
  assert.deepEqual(await cache.get("x"), [2]);
  assert.deepEqual(await cache.get("x"), [4]);
});

test("RPC forwards input and context, normalizes throws and rejections", async () => {
  const add = wrapRpc((input: number, ctx: { n: number }) => input + ctx.n);
  assert.deepEqual(await add(2, { n: 3 }), { ok: true, data: 5, error: null });
  const fail = wrapRpc(() => { throw new Error("invalid"); });
  assert.deepEqual(await fail(), { ok: false, data: null, error: "invalid" });
  assert.deepEqual(await wrapRpc(async () => Promise.reject("offline"))(),
    { ok: false, data: null, error: "offline" });
});
