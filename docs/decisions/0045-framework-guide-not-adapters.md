# 0045: A tested framework guide, not adapter packages

Date: 2026-12-31. Status: accepted.

## Context

One gate to 1.0 is an app outside this repository running a release. The server README showed one handler, in the style of Express, and left Fastify, Hono and Next.js to the reader. The mistakes there are quiet: a missing body parser gives every request the same content, a forgotten `headers` hides that an answer was replayed, a sign-in redirect looks like success to the client, and Express 4 does not answer when a handler rejects.

## Decision

- [docs/frameworks.md](../frameworks.md) shows the write once, then the handler for Express 5, Fastify 5, Hono 5 and a Next.js route handler, with the traps next to them.
- `test/frameworks.test.ts` takes the code from the page and runs it over HTTP in the real framework, against PGlite: a retry, other content under one key, five copies at once, refusals, the size limit, and an outbox item that meets a database error and then a lost answer. The frameworks are dev dependencies.
- `npm run types:packed` compiles the same code against the packed packages (decision 0044).
- The Next.js handler is a function from `Request` to `Response`, and the test runs it as that. Installing Next.js in every CI run is not worth it. On 2026-12-31 it was built and started by hand once, in Next.js 16.5.3 with Postgres 16: four copies at once made one row, and the refusals were as the page says.

## What we did not do

- Publish `@holdsend/express` and the like. Each would wrap about five lines, add a package to version and audit before 1.0, and hide where the owner comes from, which is the line an app must get right.
- Test older major versions. The page names the versions it was run on.

## Checked against broken code

Ten faults put into the page one at a time (no body parser, headers or status not passed on, invalid JSON not caught, no `requireKey`, NUL not refused, no size limit) each failed the test.
