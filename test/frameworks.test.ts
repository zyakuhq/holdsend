// Runs the code of docs/frameworks.md, taken from the page itself, over real
// HTTP: each handler in its own framework (the Next.js one without Next.js),
// against PGlite.
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { PGlite } from "@electric-sql/pglite";
import { serve } from "@hono/node-server";
import { transform } from "esbuild";
import express from "express";
import fastify, { type FastifyInstance } from "fastify";
import * as hono from "hono";
import * as honoBodyLimit from "hono/body-limit";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MemoryStore, Outbox, classifyResponse } from "@holdsend/core";
import * as holdsendServer from "@holdsend/server";

const page = readFileSync(new URL("../docs/frameworks.md", import.meta.url), "utf8");
const snippets = [...page.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1]!);
const snippet = (has: string): string => {
  const found = snippets.filter((s) => s.includes(has));
  if (found.length !== 1) throw new Error(`${found.length} snippets have ${has}`);
  return found[0]!;
};

/** Runs a snippet as a module, with these modules to import and these globals, and gives back its exports. */
async function load(code: string, modules: Record<string, unknown>, globals: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const { code: js } = await transform(code, { loader: "ts", format: "cjs", target: "es2022" });
  const module = { exports: {} as Record<string, unknown> };
  const require = (name: string) => {
    if (!(name in modules)) throw new Error(`the page imports ${name}, which this test does not give it`);
    return modules[name];
  };
  new Function("module", "exports", "require", ...Object.keys(globals), js)(module, module.exports, require, ...Object.values(globals));
  return module.exports;
}

const lite = new PGlite();

/** Enough of pg.Pool over one PGlite: a transaction has the connection to itself, others wait. */
let last: Promise<unknown> = Promise.resolve();
async function checkout(): Promise<() => void> {
  let free!: () => void;
  const before = last;
  last = new Promise<void>((resolve) => (free = resolve));
  await before;
  return free;
}
class Pool {
  async query(text: string, params?: unknown[]) {
    const free = await checkout();
    try {
      return await run(text, params);
    } finally {
      free();
    }
  }
  async connect() {
    const free = await checkout();
    return { query: run, release: free, on() {}, off() {}, removeListener() {} };
  }
}
/** PGlite does not say which command ran; pg does, and pgPoolTransaction reads it after COMMIT. */
async function run(text: string, params?: unknown[]) {
  if (failInserts && text.startsWith("INSERT INTO posts")) throw new Error("the database is unwell");
  const result = await lite.query(text, params);
  return { ...result, rowCount: result.affectedRows ?? result.rows.length, command: text.trim().split(/\s/)[0]!.toUpperCase() };
}
let failInserts = false;

const signedInUser = async (headers: Headers | Record<string, unknown>) =>
  (headers instanceof Headers ? headers.get("x-test-user") : (headers["x-test-user"] as string | undefined)) ?? null;

let createPost: Record<string, unknown>;
beforeAll(async () => {
  await lite.exec(`${holdsendServer.postgresSchema()}\nCREATE TABLE posts (id BIGSERIAL PRIMARY KEY, owner TEXT NOT NULL, body TEXT NOT NULL, written_at TIMESTAMPTZ);`);
  createPost = await load(snippet("export function createPost"), { pg: { default: { Pool }, __esModule: true }, "@holdsend/server": holdsendServer });
});
afterAll(() => lite.close());

const fetchHandler = (fetch: (request: Request) => Response | Promise<Response>) =>
  new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
    const server = serve({ fetch, port: 0, hostname: "127.0.0.1" }, (info) =>
      resolve({ url: `http://127.0.0.1:${info.port}`, close: () => new Promise((done) => server.close(() => done())) }),
    );
  });

const frameworks: Record<string, () => Promise<{ url: string; close: () => Promise<void> }>> = {
  async Express() {
    const { app } = await load(snippet('from "express"'), { express: { default: express, __esModule: true }, "./create-post.js": createPost }, { signedInUser });
    const server = await new Promise<Server>((resolve) => {
      const s: Server = (app as express.Express).listen(0, "127.0.0.1", () => resolve(s));
    });
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise((done) => server.close(() => done())) };
  },
  async Fastify() {
    const loaded = await load(snippet('from "fastify"'), { fastify: { default: fastify, __esModule: true }, "./create-post.js": createPost }, { signedInUser });
    const app = loaded.app as FastifyInstance;
    return { url: await app.listen({ port: 0, host: "127.0.0.1" }), close: async () => void (await app.close()) };
  },
  async Hono() {
    const { app } = await load(snippet('from "hono"'), { hono, "hono/body-limit": honoBodyLimit, "./create-post.js": createPost }, { signedInUser });
    return fetchHandler((app as hono.Hono).fetch);
  },
  async "Next.js route handler"() {
    const { POST } = await load(snippet("export async function POST"), { "./create-post": createPost }, { signedInUser });
    return fetchHandler(POST as (request: Request) => Promise<Response>);
  },
};

describe.each(Object.keys(frameworks))("docs/frameworks.md: %s", (name) => {
  let server: { url: string; close: () => Promise<void> };
  beforeAll(async () => {
    server = await frameworks[name]!();
  });
  afterAll(() => server?.close());
  beforeEach(async () => {
    failInserts = false;
    await lite.exec("DELETE FROM posts");
  });

  const post = (body: string, headers: Record<string, string>) =>
    fetch(`${server.url}/api/posts`, { method: "POST", redirect: "error", headers: { "content-type": "application/json", "x-test-user": "ana", ...headers }, body });
  const posts = async () => (await lite.query<{ owner: string; body: string; written_at: Date | null }>("SELECT * FROM posts ORDER BY id")).rows;
  const newKey = () => crypto.randomUUID();

  it("creates once, answers a retry with the original, and refuses other content under the key", async () => {
    const key = newKey();
    const writtenAt = new Date(Date.now() - 3_600_000).toISOString();
    const first = await post(JSON.stringify({ text: "héllo 👋" }), { "idempotency-key": key, "written-at": writtenAt });
    expect(first.status).toBe(201);
    expect(first.headers.get("idempotent-replayed")).toBeNull();
    const body = await first.json();
    expect(body).toEqual({ id: expect.any(String) });

    const retry = await post(JSON.stringify({ text: "héllo 👋" }), { "idempotency-key": key, "written-at": writtenAt });
    expect(retry.status).toBe(201);
    expect(retry.headers.get("idempotent-replayed")).toBe("true");
    expect(await retry.json()).toEqual(body);

    const other = await post(JSON.stringify({ text: "something else" }), { "idempotency-key": key });
    expect(other.status).toBe(409);
    expect(await other.json()).toMatchObject({ code: "key_conflict" });

    const rows = await posts();
    expect(rows.map((r) => [r.owner, r.body])).toEqual([["ana", "héllo 👋"]]);
    expect(rows[0]!.written_at?.toISOString()).toBe(writtenAt);
  });

  it("creates one post for five copies that arrive together", async () => {
    const key = newKey();
    const answers = await Promise.all(Array.from({ length: 5 }, () => post(JSON.stringify({ text: "once" }), { "idempotency-key": key })));
    const bodies = await Promise.all(answers.map((a) => a.json()));
    expect(answers.map((a) => a.status)).toEqual([201, 201, 201, 201, 201]);
    expect(new Set(bodies.map((b) => (b as { id: string }).id)).size).toBe(1);
    expect(await posts()).toHaveLength(1);
  });

  it("says no in a way the client understands", async () => {
    const good = JSON.stringify({ text: "hi" });
    const signedOut = await post(good, { "idempotency-key": newKey(), "x-test-user": "" });
    expect([signedOut.status, ((await signedOut.json()) as { code: string }).code]).toEqual([401, "signed_out"]);
    const noKey = await post(good, {});
    expect([noKey.status, ((await noKey.json()) as { code: string }).code]).toEqual([400, "key_required"]);
    for (const bad of [{ text: " " }, { text: "a\0b" }, { text: 1 }, {}]) {
      const answer = await post(JSON.stringify(bad), { "idempotency-key": newKey() });
      expect([answer.status, ((await answer.json()) as { code: string }).code]).toEqual([422, "invalid_post"]);
    }
    // Not JSON: a refusal, not "try again". Express and Fastify answer it themselves.
    const notJson = await post("{not json", { "idempotency-key": newKey() });
    await notJson.arrayBuffer();
    expect(classifyResponse(notJson.status).type).toBe("refused");
    expect(await posts()).toEqual([]);
  });

  it.skipIf(name === "Next.js route handler")("answers 413 for a body over the limit", async () => {
    const answer = await post(JSON.stringify({ text: "x".repeat(101 * 1024) }), { "idempotency-key": newKey() });
    expect(answer.status).toBe(413);
    expect(await posts()).toEqual([]);
  });

  it("delivers an outbox item once through a database error and a lost answer", async () => {
    let now = Date.now();
    let attempt = 0;
    const statuses: number[] = [];
    const outbox = new Outbox<{ text: string }>({
      store: new MemoryStore(),
      now: () => now,
      async send(item, { headers }) {
        failInserts = attempt++ === 0;
        const res = await post(JSON.stringify(item.payload), headers);
        statuses.push(res.status);
        const body = (await res.json().catch(() => ({}))) as { code?: string } | null;
        if (attempt === 2) throw new TypeError("the answer was lost");
        return classifyResponse(res.status, body?.code);
      },
    });
    await outbox.add("post.create", { text: "from the outbox" });
    for (let i = 0; i < 3; i++) {
      await outbox.flush();
      now += 10 * 60_000;
    }
    expect(statuses).toEqual([500, 201, 201]);
    expect(await outbox.list()).toEqual([]);
    expect((await posts()).map((r) => r.body)).toEqual(["from the outbox"]);
  });
});
