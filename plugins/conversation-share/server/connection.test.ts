import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { Connection } from "./connection.ts";

test("configuration keeps the token private, persists it, and requires a new token for a new service", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "conversation-share-config-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "connection.json");
  const connection = new Connection(path);
  const token = "test-token-with-more-than-24-characters";
  assert.deepEqual(await connection.summary(), { url: "", hasToken: false });
  assert.deepEqual(
    await connection.save({ url: "https://share.example.com/", token }),
    { url: "https://share.example.com", hasToken: true },
  );
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const restarted = new Connection(path);
  await restarted.save({ url: "https://share.example.com", token: "" });
  assert.equal((await restarted.read()).token, token);
  await assert.rejects(
    restarted.save({ url: "https://different.example.com", token: "" }),
    /重新填写/,
  );
});

test("requests authenticate on the server and refuse redirects", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "conversation-share-http-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const token = "test-token-with-more-than-24-characters";
  let redirected = false;
  const server = createServer((req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    if (req.url === "/redirect") {
      res.writeHead(302, { Location: "/destination" });
      res.end();
      return;
    }
    if (req.url === "/destination") redirected = true;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ ok: true }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const connection = new Connection(join(dir, "connection.json"));
  await connection.save({ url: `http://127.0.0.1:${address.port}`, token });
  assert.deepEqual(await connection.request("/status"), { ok: true });
  await assert.rejects(connection.request("/redirect"), /无法连接/);
  assert.equal(redirected, false);
  connection.close();
});

test("unloading cancels an in-flight service request", { timeout: 2000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "conversation-share-abort-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const server = createServer(() => {});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const connection = new Connection(join(dir, "connection.json"));
  await connection.save({ url: `http://127.0.0.1:${address.port}`, token: "test-token-with-more-than-24-characters" });
  const arrived = once(server, "request");
  const pending = connection.request("/wait");
  await arrived;
  connection.close();
  await assert.rejects(pending, /无法连接/);
});
