# 0044: Type-check what an app installs

Date: 2026-12-30. Status: accepted.

## Context

Our type-check reads our sources, with our settings and TypeScript 5.9. An app reads the `.d.ts` files in the npm package, with its own settings, its own TypeScript (npm's current one is 7.1) and the real types of `pg`, AsyncStorage or MMKV. Nothing tested that. The final audit found one such mismatch by reading: `fromMmkv` did not fit react-native-mmkv 4.

The READMEs are also where most apps start. The review in [decision 0038](0038-docs-promises-review.md) compiled their snippets once, by hand.

## Decision

- `scripts/types-packed.mjs` (`npm run types:packed`) installs the packed tarballs in an empty folder and compiles against them: every TypeScript snippet in the READMEs and docs, taken from the page itself; the drivers and storages the docs name (`pg`, PGlite, AsyncStorage, NetInfo, MMKV); and calls that must stay type errors, so types that quietly turn into `any` fail too.
- It runs on TypeScript 5.4, 5.9, 6.0 and 7.1, with `nodenext` and `bundler` resolution, with `exactOptionalPropertyTypes` on, and from a CommonJS file (5.9 and later).
- A new snippet must be added to the list in the script, with what it leaves to the reader. The script fails until it is.
- CI runs it as its own job. It is not in `npm run check`, which should work offline after `npm ci`.

## What the first run showed

The packages' own types were right. Two snippets were not:

- The React Native README's `send()` did not compile: React Native's `RequestInit` has no `redirect`. React Native's own `fetch` ignores the option; Expo's takes it. The snippet now declares it, and the note says so.
- Three `send()` snippets for browsers passed `signal` in a way that fails under `exactOptionalPropertyTypes`. They now pass `signal ?? null`, which means the same to `fetch`. React Native's types accept `signal` as it was.

It also showed which setups do not work. With `moduleResolution: "node"` (also called `node10`), TypeScript does not find `@holdsend/core/emergency`, `@holdsend/core/drafts` or the draft types of `@holdsend/server`. TypeScript 5.4 refuses to import any ES module from a CommonJS file. The README now names the settings that work.

Six faults were put in on purpose, one at a time (a missing `.d.ts`, `delete` required again in `MmkvLike`, the old `signal` line, a type that does not exist, a wrong `query` signature, a misspelt option in a README). Each made it fail.

## What we did not do

- Add `typesVersions` for `node10`: TypeScript 7 removed that setting, and it would be a second list of entry points to keep right.
- Make `signal` a required field: it is absent where the platform has no `AbortController`.
- Run the snippets. This checks types only; what a snippet does is covered by the examples and `test/doc-snippets.test.ts`.
