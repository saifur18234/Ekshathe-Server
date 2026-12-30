// Backend integration tests (Phase 8.3) — isolated ekshathe_test only.
//
// Safety contract (fail-closed, evaluated BEFORE the server is spawned):
//  - Config is read ONLY from server/.env.test.local (plus explicit
//    process.env overrides, which the spawn step also uses).
//  - DB_NAME must be exactly "ekshathe_test".
//  - The MongoDB URI must not name any other database: its pathname is
//    either "/ekshathe_test" or "/" (no db pinned). The server always
//    selects the database via DB_NAME (server/index.js: client.db(DB_NAME)),
//    so a root pathname cannot silently select a different database.
//    Any other pathname aborts the run.
//  - The server is spawned from the workspace root so its dotenv/config
//    import finds no .env file; injected process env (from the test file)
//    takes precedence and is never overridden by dotenv.
//  - Tests are non-mutating: GETs plus unauthenticated/garbage-token
//    requests that the auth middleware rejects before any write.
//  - No secret values are ever printed (names/verdicts only).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const serverDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const rootDir = join(serverDir, "..");
const testEnvPath = join(serverDir, ".env.test.local");
const PORT = 8010;
const BASE = `http://127.0.0.1:${PORT}`;

function parseEnvFile(path) {
  const out = {};
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

// --- Fail-closed database guard (runs before any spawn/connect) ---
const fileEnv = parseEnvFile(testEnvPath);
const pick = (k) => (process.env[k] !== undefined ? process.env[k] : fileEnv[k]);

const DB_NAME = pick("DB_NAME");
const MONGODB_URI = pick("MONGODB_URI");
const CLIENT_URL = pick("CLIENT_URL");

assert.equal(DB_NAME, "ekshathe_test", "DB_NAME must be exactly ekshathe_test");
assert.ok(MONGODB_URI, "MONGODB_URI is missing in test configuration");
assert.ok(CLIENT_URL, "CLIENT_URL is missing in test configuration");

let uriPath;
try {
  uriPath = new URL(MONGODB_URI).pathname;
} catch {
  assert.fail("MONGODB_URI is not a valid URL");
}
assert.ok(
  uriPath === "/ekshathe_test" || uriPath === "/" || uriPath === "",
  "MONGODB_URI names a different database than ekshathe_test — refusing to run",
);

// --- Server lifecycle (spawned only after the guard passes) ---
let child;
let childLog = "";

async function waitForHealth(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`server exited early:\n${childLog.slice(-500)}`);
    }
    try {
      const r = await fetch(`${BASE}/`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`server did not become ready:\n${childLog.slice(-500)}`);
}

before(async () => {
  child = spawn(
    process.execPath,
    ["--env-file", testEnvPath, join(serverDir, "index.js")],
    {
      cwd: rootDir, // dotenv/config finds no .env here; test env wins
      env: {
        ...process.env,
        PORT: String(PORT),
        MONGODB_URI,
        DB_NAME,
        CLIENT_URL,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout.on("data", (d) => { childLog += d; });
  child.stderr.on("data", (d) => { childLog += d; });
  await waitForHealth();
});

after(async () => {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((r) => child.once("exit", r)),
    new Promise((r) => setTimeout(() => { child.kill("SIGKILL"); r(); }, 5000)),
  ]);
});

const get = (path, headers) => fetch(BASE + path, { headers });

test("health endpoint responds 200", async () => {
  const r = await get("/");
  assert.equal(r.status, 200);
  assert.match(await r.text(), /API is running/);
});

test("liveness endpoint returns minimal JSON", async () => {
  const r = await get("/health");
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true });
});

test("liveness endpoint does not depend on MongoDB", async () => {
  // Import the app in production mode (no listen-on-boot, no DB connect at
  // import) pointed at an unreachable MongoDB, then serve it ephemerally.
  // /health is registered before the DB-connect middleware, so it must
  // still answer 200 without any database connection being made.
  const prev = {
    MONGODB_URI: process.env.MONGODB_URI,
    CLIENT_URL: process.env.CLIENT_URL,
    NODE_ENV: process.env.NODE_ENV,
  };
  process.env.MONGODB_URI = "mongodb://127.0.0.1:1/ekshathe_test";
  process.env.CLIENT_URL = CLIENT_URL;
  process.env.NODE_ENV = "production";
  let srv;
  try {
    const mod = await import("../index.js");
    srv = mod.default.listen(0);
    await new Promise((resolve) => srv.once("listening", resolve));
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/health`);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ok: true });
  } finally {
    if (srv) await new Promise((r) => srv.close(r));
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("public events endpoint returns JSON list", async () => {
  const r = await get("/events");
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.ok(Array.isArray(body.events));
});

test("events limit is honoured and clamped safely", async () => {
  const six = await (await get("/events?limit=6")).json();
  assert.ok(six.events.length <= 6);

  const negative = await get("/events?limit=-5");
  assert.equal(negative.status, 200); // falls back to default, never a negative Mongo limit
  const negBody = await negative.json();
  assert.ok(Array.isArray(negBody.events));

  const garbage = await get("/events?limit=abc");
  assert.equal(garbage.status, 200);
});

test("invalid event id is rejected with 400", async () => {
  const r = await get("/events/not-an-object-id");
  assert.equal(r.status, 400);
});

test("nonexistent valid event id returns 404", async () => {
  const r = await get("/events/000000000000000000000000");
  assert.equal(r.status, 404);
});

test("protected endpoints reject unauthenticated requests", async () => {
  const post = await fetch(`${BASE}/events`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(post.status, 401);

  assert.equal((await get("/my-events")).status, 401);
  assert.equal((await get("/joined")).status, 401);
});

test("protected endpoints reject garbage bearer tokens", async () => {
  const r = await get("/my-events", { Authorization: "Bearer not-a-real-jwt" });
  assert.equal(r.status, 401);
});
