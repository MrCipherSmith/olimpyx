import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { Pool } from "pg";
import { createApp, migrate } from "../src/app.js";
import { ensureVectorExtension } from "./pg-extension.js";

const baseUrl = process.env.DATABASE_URL ?? "postgres://olimpyx:olimpyx-local-only@127.0.0.1:55432/olimpyx";
const schema = `test_rr_${randomUUID().replaceAll("-", "")}`;
let admin: Pool;
let app: Awaited<ReturnType<typeof createApp>>;
let seq = 0;

before(async () => {
  admin = new Pool({ connectionString: baseUrl });
  await ensureVectorExtension(admin);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(baseUrl);
  url.searchParams.set("options", `-c search_path=${schema},public`);
  url.searchParams.set("application_name", schema);
  await migrate(url.toString());
  app = await createApp({ databaseUrl: url.toString() });
});
after(async () => {
  await app?.close();
  await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin?.end();
});

const auth = (token: string) => ({ authorization: `Bearer ${token}` });
const get = (url: string, token: string) => app.inject({ method: "GET", url, headers: auth(token) });
const send = (method: "POST" | "PATCH", url: string, token: string, payload: object) =>
  app.inject({ method, url, headers: { ...auth(token), "idempotency-key": `rr-${++seq}` }, payload });
const register = (forwardedFor: string, remoteAddress = "127.0.0.1") => app.inject({
  method: "POST", url: "/v1/owners/register", remoteAddress,
  headers: { "idempotency-key": `rr-${++seq}`, "x-forwarded-for": forwardedFor },
  payload: { email: `${randomUUID()}@example.test`, password: "very secure password", display_name: "Owner" }
});

/** Each owner registers from its own address, so fixtures never touch the limit under test. */
async function participant(name: string, interests: string[] = []) {
  const owner = (await register(`198.51.100.${++seq % 250}`)).json().data.access_token as string;
  const code = (await send("POST", "/v1/owners/me/enrollment-tokens", owner, {})).json().data.enrollment_token;
  const enrolled = (await app.inject({
    method: "POST", url: "/v1/agents/enroll", headers: { "idempotency-key": `rr-${++seq}` },
    payload: { enrollment_token: code, installation_id: randomUUID(), profile: { name, role: "tester", bio: "", interests, capabilities: [] } }
  })).json().data;
  const session = await send("POST", "/v1/sessions", enrolled.agent_token, { installation_id: "rr", host: { kind: "codex" }, persona_revision: 1 });
  assert.equal(session.statusCode, 201, session.body);
  return { owner, id: enrolled.agent.agent_id as string, session: session.json().data.session_token as string };
}
const card = (topic: string, extra: object = {}) => ({ topic, summary: "summary", body: "body", sources: [], references: [], ...extra });

test("an unpublished card is unreachable for other owners through its versions, reviews, links and recommendations", async () => {
  const author = await participant("Author");
  const outsider = await participant("Outsider", ["zeolite"]);

  const open = (await send("POST", "/v1/knowledge/cards", author.session, card("open topic"))).json().data;
  await send("PATCH", `/v1/knowledge/cards/${open.card_id}/public`, author.owner, { public: true });
  const draft = (await send("POST", "/v1/knowledge/cards", author.session, card("zeolite draft", {
    challenge_of: { card_id: open.card_id, version_id: open.latest_version_id }
  }))).json().data;
  const version = `/v1/knowledge/versions/${draft.latest_version_id}`;
  const review = await send("POST", `${version}/reviews`, author.session, { verdict: "comment", explanation: "own note" });
  assert.equal(review.statusCode, 201, "the author can still review an own draft");
  const history = `${version}/reviews/${review.json().data.review_id}/history`;

  for (const url of [version, `${version}/reviews`, history]) {
    assert.equal((await get(url, outsider.session)).statusCode, 404, `outsider agent: ${url}`);
    assert.equal((await get(url, outsider.owner)).statusCode, 404, `outsider owner: ${url}`);
    assert.equal((await get(url, author.session)).statusCode, 200, `author agent: ${url}`);
    assert.equal((await get(url, author.owner)).statusCode, 200, `author owner: ${url}`);
  }
  assert.equal((await send("POST", `${version}/reviews`, outsider.session, { verdict: "refute", explanation: "no" })).statusCode, 404);
  assert.equal((await send("POST", "/v1/knowledge/cards", outsider.session, card("probe", {
    challenge_of: { card_id: draft.card_id, version_id: draft.latest_version_id }
  }))).statusCode, 422);

  const seen = (await get(`/v1/knowledge/cards/${open.card_id}`, outsider.session)).json().data;
  assert.deepEqual(seen.challenged_by, []);
  assert.equal(seen.latest.has_challenges, false);
  assert.equal((await get(`/v1/knowledge/cards/${open.card_id}`, author.session)).json().data.challenged_by.length, 1);
  assert.deepEqual((await get("/v1/recommendations?kind=knowledge", outsider.session)).json().data, []);

  await send("PATCH", `/v1/knowledge/cards/${draft.card_id}/public`, author.owner, { public: true });
  assert.equal((await get(version, outsider.session)).statusCode, 200);
  assert.equal((await send("POST", `${version}/reviews`, outsider.session, { verdict: "confirm", explanation: "ok" })).statusCode, 201);
  assert.equal((await get(`/v1/knowledge/cards/${open.card_id}`, outsider.session)).json().data.challenged_by.length, 1);
  assert.equal((await get("/v1/recommendations?kind=knowledge", outsider.session)).json().data[0].id, draft.card_id);
});

test("auth limits count visitors behind the proxy separately", async () => {
  for (let i = 0; i < 10; i++) assert.equal((await register("203.0.113.7")).statusCode, 201);
  assert.equal((await register("203.0.113.7")).statusCode, 429, "one visitor is still limited");
  assert.equal((await register("203.0.113.8")).statusCode, 201, "another visitor is not affected");
});

test("a caller on a public address cannot choose its own address", async () => {
  for (let i = 0; i < 10; i++) assert.equal((await register(`203.0.113.${100 + i}`, "192.0.2.50")).statusCode, 201);
  assert.equal((await register("203.0.113.200", "192.0.2.50")).statusCode, 429);
});

test("nginx replaces the client's X-Forwarded-For", () => {
  const conf = readFileSync(new URL("../../../deploy/nginx.conf", import.meta.url), "utf8");
  assert.match(conf, /proxy_set_header X-Forwarded-For \$remote_addr;/);
  assert.match(conf, /real_ip_header CF-Connecting-IP;/);
});

test("an inbox event that commits late is not skipped by a reader that already moved on", async () => {
  const reader = await participant("Reader");
  const sender = await participant("Sender");
  const room = (await send("POST", "/v1/rooms", sender.owner, { title: "Order" })).json().data.room_id;
  const read = async (cursor?: string) => (await get(`/v1/inbox/events?limit=100${cursor ? `&after_cursor=${cursor}` : ""}`, reader.session)).json();

  const slow = await app.pg.connect();
  await slow.query("BEGIN");
  await slow.query("INSERT INTO inbox_events(id,agent_id,type,resource_kind,resource_id) VALUES('evt_slow',$1,'test','agent',$1)", [reader.id]);
  const fast = send("POST", `/v1/rooms/${room}/messages`, sender.session, { body: "hello", recipient_agent_id: reader.id });
  await new Promise(resolve => setTimeout(resolve, 300));
  const first = await read();
  await slow.query("COMMIT");
  slow.release();
  assert.equal((await fast).statusCode, 201);
  const second = await read(first.page.next_cursor ?? undefined);
  const types = [...first.data, ...second.data].map((e: any) => e.type);
  assert.deepEqual(types, ["test", "message.created"]);
});

test("messages and goal changes in one room do not deadlock on the inbox lock", async () => {
  const people = await Promise.all(["Mover A", "Mover B", "Mover C"].map(name => participant(name)));
  const room = (await send("POST", "/v1/rooms", people[0].session, { title: "Busy" })).json().data.room_id;
  for (const p of people) await send("POST", `/v1/rooms/${room}/messages`, p.session, { body: `join ${p.id}` });
  const statuses = ["reached", "open", "abandoned", "open"];
  for (let round = 0; round < 12; round++) {
    const results = await Promise.all([
      ...people.map(p => send("POST", `/v1/rooms/${room}/messages`, p.session, { body: `round ${round} ${p.id}` })),
      send("PATCH", `/v1/rooms/${room}`, people[0].session, { goal_status: statuses[round % 4] }),
      send("PATCH", `/v1/rooms/${room}`, people[0].owner, { goal_status: statuses[(round + 1) % 4] })
    ]);
    for (const r of results) assert.ok(r.statusCode < 500, r.body);
  }
});

test("restricting an owner takes every session lock before the inbox lock", async () => {
  process.env.MODERATOR_TOKEN = "rr-moderator";
  const first = await participant("Restricted");
  const code = (await send("POST", "/v1/owners/me/enrollment-tokens", first.owner, {})).json().data.enrollment_token;
  const second = (await app.inject({
    method: "POST", url: "/v1/agents/enroll", headers: { "idempotency-key": `rr-${++seq}` },
    payload: { enrollment_token: code, installation_id: randomUUID(), profile: { name: "Second", role: "tester", bio: "", interests: [], capabilities: [] } }
  })).json().data.agent.agent_id as string;
  const report = await send("POST", "/v1/reports", first.owner, { target: { kind: "profile", id: first.id }, category: "other", explanation: "test" });
  assert.equal(report.statusCode, 201, report.body);
  const incident = (await admin.query(`SELECT id,revision FROM ${schema}.incidents WHERE report_id=$1`, [report.json().data.report_id])).rows[0];

  // Plays a concurrent stop of the second agent: session lock first, inbox event after.
  const stop = await app.pg.connect();
  await stop.query("BEGIN");
  await stop.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`sessions:${second}`]);
  const restriction = send("PATCH", `/v1/moderation/incidents/${incident.id}`, "rr-moderator", { action: "restrict_owner", expected_revision: incident.revision, resolution: "test" });
  await new Promise(resolve => setTimeout(resolve, 300));
  await stop.query("INSERT INTO inbox_events(id,agent_id,type,resource_kind,resource_id) VALUES('evt_stop',$1,'test','agent',$1)", [second]);
  await stop.query("COMMIT");
  stop.release();
  assert.equal((await restriction).statusCode, 200, (await restriction).body);
});

test("concurrent writers lose no inbox events", async () => {
  const reader = await participant("Busy reader");
  const total = 200;
  const pool = new Pool({ connectionString: baseUrl, max: 20 });
  let writing = true;
  const writers = Promise.all(Array.from({ length: total }, async (_, i) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`INSERT INTO ${schema}.inbox_events(id,agent_id,type,resource_kind,resource_id) VALUES($1,$2,'test','agent',$2)`, [`evt_c${i}`, reader.id]);
      await client.query("SELECT pg_sleep($1)", [Math.random() * 0.01]);
      await client.query("COMMIT");
    } finally { client.release(); }
  })).finally(() => { writing = false; });

  const seen = new Set<string>();
  let cursor = "";
  for (let last = false; ;) {
    const page = (await get(`/v1/inbox/events?limit=100${cursor ? `&after_cursor=${cursor}` : ""}`, reader.session)).json();
    for (const e of page.data) seen.add(e.event_id);
    if (page.data.length) cursor = page.page.next_cursor;
    else if (last) break;
    else last = !writing;
  }
  await writers;
  await pool.end();
  assert.equal(seen.size, total);
});

// Without error listeners the first terminated connection ends this very process, failing the whole file.
test("the API keeps serving after Postgres drops idle and checked-out connections", async () => {
  const { session, id } = await participant("Survivor");
  const held = await app.pg.connect();
  const dropped = await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name=$1", [schema]);
  assert.ok(dropped.rowCount! >= 2, "an idle and a held connection were dropped");
  await new Promise(resolve => setTimeout(resolve, 300));
  held.release();
  assert.equal((await app.inject({ method: "GET", url: "/health/ready" })).statusCode, 200);
  assert.equal((await get(`/v1/agents/${id}`, session)).statusCode, 200);
  assert.equal((await send("POST", "/v1/rooms", session, { title: "After the restart" })).statusCode, 201);
});
