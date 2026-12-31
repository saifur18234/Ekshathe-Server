// Backend integration tests (Phases 8.3 / 8.5.1) — isolated ekshathe_test only.
//
// Safety contract (fail-closed, evaluated BEFORE the server is spawned):
//  - Config is read ONLY from server/.env.test.local (plus explicit
//    process.env overrides, which the spawn step also uses).
//  - DB_NAME must be exactly "ekshathe_test".
//  - The MongoDB URI pathname must be exactly "/ekshathe_test".
//    Any other pathname (including "/") aborts the run.
//  - The server is spawned from the workspace root so its dotenv/config
//    import finds no .env file; injected process env (from the test file)
//    takes precedence and is never overridden by dotenv.
//  - Mutating tests (event create/update/delete, join/leave) use synthetic
//    identities minted against a local stub JWKS server (test-only keypair,
//    issuer/audience = stub origin) so the backend's real JWKS verification
//    path is exercised without any real user accounts. Cleanup deletes only
//    events created by this run (tracked by ID, verified by ownership).
//  - No secret values are ever printed (names/verdicts only).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { MongoClient } from "mongodb";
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
assert.equal(
  uriPath,
  "/ekshathe_test",
  "MONGODB_URI pathname must be exactly /ekshathe_test — refusing to run",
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

// Test-only JWKS stub + minted identities (never leaves this process).
let stubServer;
let stubClientUrl;
let tokenA;
let tokenB;
let sharedEventId = null;

async function mintToken({ name, email }, privateKey, kid) {
  return await new SignJWT({ name, email })
    .setProtectedHeader({ alg: "EdDSA", kid })
    .setIssuer(stubClientUrl)
    .setAudience(stubClientUrl)
    .setSubject(email)
    .setExpirationTime("10m")
    .sign(privateKey);
}

before(async () => {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA");
  const kid = "phase851-test-key";
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: "EdDSA", use: "sig" };
  stubServer = createServer((req, res) => {
    if (req.url === "/api/auth/jwks") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ keys: [jwk] }));
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise((r) => stubServer.listen(0, "127.0.0.1", r));
  stubClientUrl = `http://127.0.0.1:${stubServer.address().port}`;

  tokenA = await mintToken({ name: "Phase851 Tester A", email: "phase851-a@test.local" }, privateKey, kid);
  tokenB = await mintToken({ name: "Phase851 Tester B", email: "phase851-b@test.local" }, privateKey, kid);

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
        CLIENT_URL: stubClientUrl, // JWKS + iss/aud point at the stub above
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout.on("data", (d) => { childLog += d; });
  child.stderr.on("data", (d) => { childLog += d; });
  await waitForHealth();
});

// Subscriber cleanup: deletes ONLY emails created by this run's newsletter
// tests (tracked below) from the isolated test database.
const createdSubscriberEmails = [];
async function cleanupSubscribers() {
  if (!createdSubscriberEmails.length) return;
  const mongo = new MongoClient(MONGODB_URI);
  try {
    await mongo.connect();
    await mongo.db(DB_NAME).collection("newsletter_subscribers").deleteMany({
      email: { $in: [...createdSubscriberEmails] },
    });
    createdSubscriberEmails.length = 0;
  } finally {
    await mongo.close();
  }
}

after(async () => {
  try {
    await cleanupSubscribers().catch(() => {});
    // Safety net: remove the shared-state event if a test failed mid-flight.
    if (sharedEventId && tokenA) {
      await fetch(`${BASE}/events/${sharedEventId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${tokenA}` },
      }).catch(() => {});
      sharedEventId = null;
    }
  } finally {
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await Promise.race([
        new Promise((r) => child.once("exit", r)),
        new Promise((r) => setTimeout(() => { child.kill("SIGKILL"); r(); }, 5000)),
      ]);
    }
    if (stubServer) await new Promise((r) => stubServer.close(r));
  }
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

test("upcoming events follow Asia/Dhaka boundaries: yesterday excluded, today included", async () => {
  // Compute the Dhaka calendar date independently of the server timezone.
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Dhaka", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date());
  const byType = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const base = new Date(Date.UTC(+byType.year, +byType.month - 1, +byType.day, 12));
  const fmt = (dt) => dt.toISOString().slice(0, 10);
  const yesterday = fmt(new Date(base.getTime() - 86400000));
  const today = fmt(base);
  const tomorrow = fmt(new Date(base.getTime() + 86400000));

  const stamp = Date.now();
  const createdIds = [];
  try {
    // Yesterday cannot even be created (create-side Dhaka boundary, 400).
    const past = await authFetch("POST", "/events", tokenA, validPayload({
      title: `Phase818 Yesterday ${stamp}`,
      eventDate: yesterday,
    }));
    assert.equal(past.status, 400, "past (Dhaka) date must be rejected on create");

    for (const [label, date] of [["Today", today], ["Tomorrow", tomorrow]]) {
      const r = await authFetch("POST", "/events", tokenA, validPayload({
        title: `Phase818 ${label} ${stamp}`,
        eventDate: date,
      }));
      assert.equal(r.status, 201, `${label} (${date}) must be creatable`);
      createdIds.push((await r.json()).insertedId);
    }

    const body = await (await get(`/events?search=${encodeURIComponent(`${stamp}`)}`)).json();
    const titles = body.events.map((e) => e.title);
    assert.ok(titles.some((t) => t.includes("Today")), "today's event must be listed");
    assert.ok(titles.some((t) => t.includes("Tomorrow")), "tomorrow's event must be listed");
    assert.ok(!titles.some((t) => t.includes("Yesterday")), "yesterday must never appear");
    assert.ok(body.events.every((e) => e.eventDate >= today), "no past-dated event may be returned");
  } finally {
    for (const id of createdIds) {
      await authFetch("DELETE", `/events/${id}`, tokenA).catch(() => {});
    }
  }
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

// --- Phase 8.5.1: authentication edge cases, validation, ownership, join ---

const authFetch = (method, path, token, body) => fetch(BASE + path, {
  method,
  headers: {
    "Content-Type": "application/json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  },
  body: body ? JSON.stringify(body) : undefined,
});

const futureDate = () => new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
const validPayload = (overrides = {}) => ({
  title: "Phase851 Test Event",
  description: "Synthetic temporary event for Phase 8.5.1 isolated backend tests.",
  eventType: "Cleanup",
  thumbnail: "https://images.unsplash.com/photo-1618477461853-cf6ed80faba5?auto=format&fit=crop&w=800&q=80",
  location: "Phase851 Test Area",
  eventDate: futureDate(),
  ...overrides,
});

test("malformed authorization headers are rejected with 401", async () => {
  for (const header of ["Bearer", "Token abc123", "Bearer "]) {
    const r = await get("/my-events", { Authorization: header });
    assert.equal(r.status, 401, `header ${JSON.stringify(header)} must be 401`);
  }
});

test("forged structured JWT is rejected with 401", async () => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const forged = `${b64({ alg: "EdDSA", kid: "phase851-test-key", typ: "JWT" })}.${b64({ email: "phase851-a@test.local", iss: stubClientUrl, aud: stubClientUrl })}.forgedsignature`;
  const r = await get("/my-events", { Authorization: `Bearer ${forged}` });
  assert.equal(r.status, 401);
});

test("event validation rejects bad payloads with 400 (never 500)", async () => {
  const cases = [
    ["missing title", (() => { const p = validPayload(); delete p.title; return p; })()],
    ["invalid event type", validPayload({ eventType: "Nonsense" })],
    ["past date", validPayload({ eventDate: "2020-01-01" })],
    ["impossible calendar date", validPayload({ eventDate: "2027-02-30" })],
    ["numeric title (type confusion)", validPayload({ title: 12345 })],
  ];
  for (const [label, payload] of cases) {
    const r = await authFetch("POST", "/events", tokenA, payload);
    assert.equal(r.status, 400, `${label} must be 400, got ${r.status}`);
  }
});

test("ownership authorization and join lifecycle (with cleanup)", async (t) => {
  let eventId = null;
  try {
    // Create as owner A.
    const created = await authFetch("POST", "/events", tokenA, validPayload());
    assert.equal(created.status, 201);
    eventId = (await created.json()).insertedId;
    assert.ok(eventId, "created event id present");
    sharedEventId = eventId;

    // B cannot update or delete; event remains unmodified.
    const upd = validPayload({ title: "Hijacked Title" });
    assert.equal((await authFetch("PUT", `/events/${eventId}`, tokenB, upd)).status, 403);
    assert.equal((await authFetch("DELETE", `/events/${eventId}`, tokenB)).status, 403);
    const afterB = await (await get(`/events/${eventId}`)).json();
    assert.equal(afterB.event.title, "Phase851 Test Event");

    // Owner A can update.
    const updA = validPayload({ title: "Phase851 Test Event Updated" });
    assert.equal((await authFetch("PUT", `/events/${eventId}`, tokenA, updA)).status, 200);
    const afterA = await (await get(`/events/${eventId}`)).json();
    assert.equal(afterA.event.title, "Phase851 Test Event Updated");

    // Join lifecycle: anon 401, B joins, duplicate 409, status reflects it.
    assert.equal((await authFetch("POST", `/events/${eventId}/join`, null)).status, 401);
    assert.equal((await authFetch("POST", `/events/${eventId}/join`, tokenB)).status, 201);
    assert.equal((await authFetch("POST", `/events/${eventId}/join`, tokenB)).status, 409);

    const statusB = await (await authFetch("GET", `/events/${eventId}/joined`, tokenB)).json();
    assert.equal(statusB.joined, true);
    const statusA = await (await authFetch("GET", `/events/${eventId}/joined`, tokenA)).json();
    assert.equal(statusA.joined, false);

    const joinedB = await (await authFetch("GET", "/joined", tokenB)).json();
    assert.ok(joinedB.events.some((e) => e._id === eventId));

    // Leave succeeds and state clears.
    assert.equal((await authFetch("DELETE", `/events/${eventId}/join`, tokenB)).status, 200);
    const statusAfterLeave = await (await authFetch("GET", `/events/${eventId}/joined`, tokenB)).json();
    assert.equal(statusAfterLeave.joined, false);
    const joinedAfter = await (await authFetch("GET", "/joined", tokenB)).json();
    assert.ok(!joinedAfter.events.some((e) => e._id === eventId));
  } finally {
    // Cleanup: delete ONLY the event created by this test, as its owner.
    if (eventId) {
      const del = await authFetch("DELETE", `/events/${eventId}`, tokenA).catch(() => null);
      assert.equal(del?.status, 200, "cleanup delete must succeed");
      const gone = await get(`/events/${eventId}`);
      assert.equal(gone.status, 404, "cleaned event must be gone");
      sharedEventId = null;
    }
  }
});

// --- Phase 8.5.2: baseline security headers ---

function assertSecurityHeaders(res) {
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  assert.equal(res.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
  assert.equal(res.headers.get("x-xss-protection"), "0");
  assert.equal(res.headers.get("cross-origin-resource-policy"), "cross-origin");
  assert.equal(res.headers.get("x-powered-by"), null);
}

test("security headers present on liveness and list responses", async () => {
  assertSecurityHeaders(await get("/health"));
  assertSecurityHeaders(await get("/events"));
  assertSecurityHeaders(await get("/"));
});

test("security headers present on error responses", async () => {
  const r = await get("/events/not-an-object-id");
  assert.equal(r.status, 400);
  assertSecurityHeaders(r);
});

test("CORS preflight behaviour is unchanged with security headers", async () => {
  const r = await fetch(`${BASE}/events`, {
    method: "OPTIONS",
    headers: {
      Origin: stubClientUrl,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "authorization,content-type",
    },
  });
  assert.equal(r.headers.get("access-control-allow-origin"), stubClientUrl);
  assert.equal(r.headers.get("access-control-allow-credentials"), "true");
  assert.match(r.headers.get("access-control-allow-methods") || "", /POST/);
  assertSecurityHeaders(r);
});

// --- Phase 8.8.13: newsletter subscription ---

const subscribe = (email) => authFetch("POST", "/newsletter/subscribe", null, { email });

test("newsletter: valid new email subscribes with 201", async () => {
  const email = `phase813-${Date.now()}@test.local`;
  createdSubscriberEmails.push(email);
  const r = await subscribe(email);
  assert.equal(r.status, 201);
  const body = await r.json();
  assert.equal(typeof body.message, "string");
});

test("newsletter: email is normalized (trim + lowercase) and duplicates get 409", async () => {
  const stamp = Date.now();
  const normalized = `phase813norm-${stamp}@test.local`;
  createdSubscriberEmails.push(normalized);
  const first = await subscribe(`  PHASE813NORM-${stamp}@TEST.LOCAL  `);
  assert.equal(first.status, 201);
  // Same address, already normalized -> duplicate proves stored form matches.
  assert.equal((await subscribe(normalized)).status, 409);
  assert.equal((await subscribe(`Phase813Norm-${stamp}@Test.Local`)).status, 409);
});

test("newsletter: missing, empty, malformed, oversized and non-string emails get 400", async () => {
  const bodies = [
    {},
    { email: "" },
    { email: "   " },
    { email: "not-an-email" },
    { email: "missing-dot@localhost" },
    { email: `${"a".repeat(250)}@example.com` },
    { email: 12345 },
    { email: null },
  ];
  for (const body of bodies) {
    const r = await authFetch("POST", "/newsletter/subscribe", null, body);
    assert.equal(r.status, 400, `payload ${JSON.stringify(Object.keys(body))} must be 400, got ${r.status}`);
  }
});

test("newsletter: subscriber list is not exposed publicly", async () => {
  assert.equal((await get("/newsletter/subscribers")).status, 404);
  assert.equal((await get("/newsletter")).status, 404);
});
