# Express, Fastify, Hono and Next.js

`handleIdempotent` in `@holdsend/server` knows nothing about your framework. It takes headers and content and gives back a status, headers and a body. This page shows the few lines that connect it. The code on this page is run by the test suite, over HTTP, in Express 5, Fastify 5 and Hono 5 (`test/frameworks.test.ts`). The Next.js handler is run the same way, but without Next.js around it; it was tried once by hand in Next.js 16.5.

## One function for the write

Keep the write in one place, away from the framework:

```ts
// create-post.ts
import pg from "pg";
import { PostgresIdempotencyStore, handleIdempotent, pgPoolTransaction, type HeaderSource } from "@holdsend/server";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const store = new PostgresIdempotencyStore({ db: pool, transaction: pgPoolTransaction(pool) });

export function createPost(owner: string, headers: HeaderSource, content: unknown) {
  return handleIdempotent({
    store,
    owner, // from the session, never from the request's body
    operation: "post.create",
    headers,
    content,
    requireKey: true,
    create: async (tx, { writtenAt }) => {
      const text = (content as { text?: unknown } | null)?.text;
      if (typeof text !== "string" || text.trim() === "" || text.includes("\0")) {
        return { status: 422, body: { code: "invalid_post" } };
      }
      const { rows } = (await tx.query(
        "INSERT INTO posts (owner, body, written_at) VALUES ($1, $2, $3) RETURNING id",
        [owner, text, writtenAt === null ? null : new Date(writtenAt)],
      )) as { rows: { id: number | string }[] };
      const id = String(rows[0]!.id);
      return { status: 201, body: { id }, resourceRef: id };
    },
  });
}
```

Create the table for the keys in your migrations, with the SQL that `postgresSchema()` returns. Send it whole ([server README](../packages/server/README.md#stores)).

The content is checked inside `create`, not before `handleIdempotent`. If you make the rules stricter later, a retry of a post that was already stored still gets its original answer. Checked before, that retry would be refused, and the person would be told that a post which exists was not accepted.

In the code below, `signedInUser` is yours: it returns the id of the person your session or token belongs to, or `null`.

## Express

```ts
import express from "express";
import { createPost } from "./create-post.js";

export const app = express();
app.use(express.json({ limit: "100kb" }));

app.post("/api/posts", async (req, res) => {
  const owner = await signedInUser(req.headers);
  if (!owner) return void res.status(401).json({ code: "signed_out" });
  const answer = await createPost(owner, req.headers, req.body);
  res.status(answer.status).set(answer.headers).json(answer.body);
});
```

This is for Express 5, which turns a rejected promise into a `500`. Express 4 does not: there, wrap the body of the handler in `try`/`catch` and call `next(err)`, or a database error leaves the request without an answer and can end the process.

## Fastify

```ts
import Fastify from "fastify";
import { createPost } from "./create-post.js";

export const app = Fastify({ bodyLimit: 100 * 1024 });

app.post("/api/posts", async (request, reply) => {
  const owner = await signedInUser(request.headers);
  if (!owner) return reply.code(401).send({ code: "signed_out" });
  const answer = await createPost(owner, request.headers, request.body);
  return reply.code(answer.status).headers(answer.headers).send(answer.body);
});
```

Return an object as the `body` in `create`. Fastify sends a plain string as text, not as JSON.

## Hono

```ts
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createPost } from "./create-post.js";

export const app = new Hono();

app.post("/api/posts", bodyLimit({ maxSize: 100 * 1024 }), async (c) => {
  const owner = await signedInUser(c.req.raw.headers);
  if (!owner) return c.json({ code: "signed_out" }, 401);
  const content: unknown = await c.req.json().catch(() => null); // not JSON: create answers 422
  const answer = await createPost(owner, c.req.raw.headers, content);
  return Response.json(answer.body, { status: answer.status, headers: answer.headers });
});
```

## Next.js

A route handler, in `app/api/posts/route.ts`:

```ts
import { createPost } from "./create-post";

export async function POST(request: Request) {
  const owner = await signedInUser(request.headers);
  if (!owner) return Response.json({ code: "signed_out" }, { status: 401 });
  const content: unknown = await request.json().catch(() => null); // not JSON: create answers 422
  const answer = await createPost(owner, request.headers, content);
  return Response.json(answer.body, { status: answer.status, headers: answer.headers });
}
```

The same function works wherever a handler takes a `Request` and returns a `Response`. If you protect routes in one place (`proxy.ts`, called `middleware.ts` before Next.js 16), do not let it redirect this route to a sign-in page. The client must see a `401` ([why](protocol.md#redirects)).

Do not create posts from a Server Action if they go through the outbox: `send()` needs an endpoint it can call with its own headers.

## Whatever the framework

- **Pass the headers and the parsed body as they came.** `handleIdempotent` finds the headers whatever their case, in a plain object or a `Headers`. A missing body parser gives every request the same empty content, so check that `content` is really what the person wrote.
- **Send back all three parts of the answer**: status, headers and body. The client reads `code` from the body to tell `409 in_progress` (try again) from `409 key_conflict` (ask the person).
- **Let errors become a `500`.** The transaction was rolled back and the key is free, so the client tries again with the same key. Do not turn an unknown error into a `400`: the client reads that as a refusal and stops trying.
- **Match the size limit to what people may write.** A body over the limit gets `413`, which is a refusal: the item stays on the device, stuck, until the person acts. Say no while they write instead.
- **Another origin?** Allow the two request headers and expose the reply header ([CORS](../packages/server/README.md#browsers-cors)).
