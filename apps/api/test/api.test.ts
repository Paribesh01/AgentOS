import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { INestApplication } from "@nestjs/common";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { Worker, defineWorkflow } from "@agentos/engine";
import { startDb, waitFor, quietLogger } from "../../../packages/engine/test/helpers.js";
import { createApp } from "../src/app.js";
import { closeDeps, createDeps, type Deps } from "../src/deps.js";

let container: StartedPostgreSqlContainer;
let deps: Deps;
let app: INestApplication;
let http: ReturnType<typeof request>;
const auth = { authorization: "Bearer test-key" };

beforeAll(async () => {
  process.env.AGENTOS_API_KEY = "test-key";
  process.env.ENCRYPTION_KEY = "test-encryption-key-123456";
  const db = await startDb();
  container = db.container;
  await db.pool.end();
  deps = await createDeps({ databaseUrl: db.url, redis: false });
  app = await createApp(deps, { logger: false });
  await app.init();
  http = request(app.getHttpServer());
});

afterAll(async () => {
  await app?.close();
  if (deps) await closeDeps(deps);
  await container?.stop();
});

describe("auth", () => {
  it("rejects missing and wrong keys, allows /health and /metrics", async () => {
    await http.get("/runs").expect(401);
    await http.get("/runs").set({ authorization: "Bearer nope" }).expect(401);
    await http.get("/health").expect(200);
    const m = await http.get("/metrics").expect(200);
    expect(m.text).toContain("agentos_queue_depth");
  });
});

describe("agents", () => {
  it("creates versions only when the definition changes", async () => {
    const body = { name: "api-agent", model: "claude-opus-5-5", tools: [{ kind: "builtin", name: "web_search" }] };
    const a = await http.post("/agents").set(auth).send(body).expect(201);
    const b = await http.post("/agents").set(auth).send(body).expect(201);
    const c = await http.post("/agents").set(auth).send({ ...body, maxSteps: 5 }).expect(201);
    expect([a.body.version, b.body.created, c.body.version]).toEqual([1, false, 2]);
    const got = await http.get(`/agents/${a.body.id}`).set(auth).expect(200);
    expect(got.body.versions.map((v: { version: number }) => v.version)).toEqual([2, 1]);
    await http.post("/agents").set(auth).send({ name: "bad name!" }).expect(400);
  });

  it("puts runs on the agent's queue", async () => {
    const { body: agent } = await http.post("/agents").set(auth).send({ name: "queued-agent", queue: "support" }).expect(201);
    expect(agent.queue).toBe("support");
    const { body: run } = await http.post(`/agents/${agent.id}/runs`).set(auth).send({ prompt: "hi" }).expect(201);
    expect(run.queue).toBe("support");
    const { body: wf } = await http.post("/runs").set(auth).send({ workflow: "jobs", queue: "billing" }).expect(201);
    expect(wf.queue).toBe("billing");
    const { body: dflt } = await http.post("/runs").set(auth).send({ workflow: "jobs" }).expect(201);
    expect(dflt.queue).toBe("default");
    await http.post("/agents").set(auth).send({ name: "bad-queue", queue: "no spaces" }).expect(400);
  });

  it("starts runs on the latest version and honours Idempotency-Key", async () => {
    const { body: v1 } = await http.post("/agents").set(auth).send({ name: "idem-agent" }).expect(201);
    await http.post("/agents").set(auth).send({ name: "idem-agent", systemPrompt: "v2" }).expect(201);
    const r1 = await http.post(`/agents/${v1.id}/runs`).set(auth).set("idempotency-key", "k1").send({ prompt: "hi" }).expect(201);
    const r2 = await http.post(`/agents/${v1.id}/runs`).set(auth).set("idempotency-key", "k1").send({ prompt: "hi" }).expect(201);
    expect(r2.body.id).toBe(r1.body.id);
    expect(r1.body.agent_version).toBe(2);
    await http.post(`/agents/${v1.id}/runs`).set(auth).send({}).expect(400);
  });
});

describe("runs", () => {
  it("lists with cursor pagination and filters", async () => {
    for (let i = 0; i < 5; i++) await http.post("/runs").set(auth).send({ workflow: "pager" }).expect(201);
    const p1 = await http.get("/runs?limit=3").set(auth).expect(200);
    expect(p1.body.items).toHaveLength(3);
    const p2 = await http.get(`/runs?limit=3&cursor=${p1.body.nextCursor}`).set(auth).expect(200);
    const ids = new Set([...p1.body.items, ...p2.body.items].map((r: { id: string }) => r.id));
    expect(ids.size).toBe(p1.body.items.length + p2.body.items.length);
    const queued = await http.get("/runs?status=queued").set(auth).expect(200);
    expect(queued.body.items.every((r: { status: string }) => r.status === "queued")).toBe(true);
  });

  it("cancels, 404s on unknown ids", async () => {
    const { body: run } = await http.post("/runs").set(auth).send({ workflow: "cancel-me" }).expect(201);
    const c = await http.post(`/runs/${run.id}/cancel`).set(auth).expect(201);
    expect(c.body.status).toBe("cancelled");
    await http.get(`/runs/00000000-0000-0000-0000-00000000dead`).set(auth).expect(404);
    await http.get(`/runs/not-a-uuid`).set(auth).expect(404);
  });

  it("runs a workflow end to end and streams its events over SSE", async () => {
    const wf = defineWorkflow("sse-demo", async (ctx) => {
      await ctx.step("a", () => 1);
      await ctx.step("b", () => 2);
      return "ok";
    });
    const worker = new Worker({ store: deps.store, workflows: [wf], workerId: "api-test", pollMs: 50, logger: quietLogger });
    const { body: run } = await http.post("/runs").set(auth).send({ workflow: "sse-demo" }).expect(201);
    worker.start();
    await waitFor(async () => (await deps.store.getRun(run.id))?.status === "completed");
    await worker.stop();
    const res = await http.get(`/runs/${run.id}/events`).set(auth).buffer(true).parse((r, cb) => {
      let data = "";
      r.on("data", (c: Buffer) => (data += c.toString()));
      r.on("end", () => cb(null, data));
    });
    const types = String(res.body)
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => JSON.parse(l.slice(5)).type);
    expect(types[0]).toBe("run_created");
    expect(types.at(-1)).toBe("run_completed");
    const detail = await http.get(`/runs/${run.id}`).set(auth).expect(200);
    expect(detail.body.steps.map((s: { name: string }) => s.name)).toEqual(["a", "b"]);
  });
});

describe("approvals", () => {
  it("decides once; a second decision conflicts", async () => {
    const wf = defineWorkflow("needs-ok", async (ctx) => ctx.waitForApproval("ok?", { toolName: "send_email", args: { to: "x" } }));
    const worker = new Worker({ store: deps.store, workflows: [wf], workerId: "api-test-2", pollMs: 50, logger: quietLogger });
    const { body: run } = await http.post("/runs").set(auth).send({ workflow: "needs-ok" }).expect(201);
    worker.start();
    await waitFor(async () => (await deps.store.getRun(run.id))?.status === "waiting_approval");
    const inbox = await http.get("/approvals").set(auth).expect(200);
    const ap = inbox.body.find((a: { run_id: string }) => a.run_id === run.id);
    expect(ap.tool_name).toBe("send_email");
    await http.post(`/approvals/${ap.id}/decide`).set(auth).send({ decision: "maybe" }).expect(400);
    await http.post(`/approvals/${ap.id}/decide`).set(auth).send({ decision: "approve", args: { to: "y" } }).expect(201);
    await http.post(`/approvals/${ap.id}/decide`).set(auth).send({ decision: "reject" }).expect(409);
    const done = await waitFor(async () => {
      const r = await deps.store.getRun(run.id);
      return r?.status === "completed" ? r : null;
    });
    await worker.stop();
    expect(done.output).toMatchObject({ status: "approved", args: { to: "y" } });
  });
});

describe("mcp servers", () => {
  it("stores credentials encrypted and never returns them", async () => {
    const { body } = await http
      .post("/mcp-servers")
      .set(auth)
      .send({ name: "github", transport: "stdio", urlOrCommand: "npx -y github-mcp", auth: { env: { GITHUB_TOKEN: "ghp_secret" } } })
      .expect(201);
    expect(body.has_auth).toBe(true);
    expect(JSON.stringify(body)).not.toContain("ghp_secret");
    const { rows } = await deps.pool.query(`SELECT auth FROM mcp_servers WHERE id = $1`, [body.id]);
    expect(rows[0].auth).toMatch(/^v1:/);
    expect(rows[0].auth).not.toContain("ghp_secret");
    const list = await http.get("/mcp-servers").set(auth).expect(200);
    expect(JSON.stringify(list.body)).not.toContain("ghp_secret");
  });
});
