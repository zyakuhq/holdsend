// Type-checks an app that installed HoldSend from npm: the TypeScript snippets
// in the READMEs and docs, and calls that must stay errors, against the
// tarballs `npm pack` makes and the real types of the libraries we name (pg,
// PGlite, AsyncStorage, NetInfo, MMKV), on several TypeScript releases.
//
//   npm run build && npm run types:packed
//
// The workspace type-check reads our sources with our settings and our
// TypeScript. This reads what an app gets (decision 0044). The snippets are
// taken from the pages, so a snippet that stops compiling fails here.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
// An old one, the last 5.x, the last one written in TypeScript, and the current one.
const COMPILERS = ["5.4.5", "5.9.3", "6.0.3", "7.1.2"];
// 5.4 refuses to import an ES module from a CommonJS file; the later ones here accept it.
const CJS_FROM = "5.9.3";
// Not in this repository's lockfile, so pinned here.
const EXTRA = ["react-native-mmkv@4.3.2", "@types/react@19.2.14"];

const lock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8")).packages;
const locked = (name) => {
  const version = lock[`node_modules/${name}`]?.version;
  if (!version) throw new Error(`types-packed: ${name} is not in package-lock.json`);
  return `${name}@${version}`;
};

// What a snippet leaves to the reader. Everything else must come from the
// snippet's own imports. `lib` and `types` are what that kind of app has.
const NODE = { types: ["node"], lib: ["es2022"] };
const BROWSER = { types: [], lib: ["es2022", "dom"] };
const NATIVE = { types: ["react-native"], lib: ["es2022"], module: "esnext" };
const SIGNED_IN_NODE = `declare function signedInUser(headers: import("node:http").IncomingHttpHeaders): Promise<string | null>;`;
const SIGNED_IN_FETCH = `declare function signedInUser(headers: Headers): Promise<string | null>;`;
const SNIPPETS = [
  { page: "README.md", has: "new MemoryStore()", app: BROWSER },
  {
    page: "docs/drafts.md",
    has: "await acceptDraftUpdate({",
    app: NODE,
    before: `declare const session: { userId: string }; declare const req: import("node:http").IncomingMessage; declare const writtenAt: number; declare const text: string;`,
  },
  {
    page: "docs/drafts.md",
    has: "readDraft(logFromServer",
    app: BROWSER,
    before: `import type { DraftUpdate } from "@holdsend/core/drafts"; declare const logFromServer: DraftUpdate[]; declare const textFrom: { id: string; baseRev?: number } | null; declare const chosenId: string; declare const idsOnScreen: string[]; declare const idsTheTextWasMadeFrom: string[];`,
  },
  {
    page: "docs/drafts.md",
    has: "const sendInOrder",
    app: BROWSER,
    before: `import type { Store } from "@holdsend/core"; import type { DraftLinks } from "@holdsend/core/drafts"; type DraftEdit = DraftLinks & { draftId: string }; declare const store: Store<DraftEdit>; declare const sendDraftEdit: Sender<DraftEdit>;`,
  },
  { page: "docs/emergency.md", has: "new EmergencyOutbox({", app: BROWSER, before: `declare const userId: string; declare const text: string; declare const key: string;` },
  {
    page: "docs/emergency.md",
    has: "emergency.outbox.cancel(",
    app: BROWSER,
    before: `import { smsLink, type EmergencyOutbox } from "@holdsend/core/emergency"; declare const emergency: EmergencyOutbox; declare const item: Awaited<ReturnType<EmergencyOutbox["write"]>>["item"]; declare const timeLabel: string;`,
  },
  { page: "packages/react-native/README.md", has: "new KeyValueStore(AsyncStorage)", app: NATIVE, before: `declare const user: { id: string };` },
  {
    page: "packages/react-native/README.md",
    has: "TaskManager.defineTask(",
    app: NATIVE,
    // The Expo example type-checks the real task libraries.
    before: `import type { Outbox } from "@holdsend/core"; import { runBackgroundFlush } from "@holdsend/react-native"; declare const outbox: Outbox; declare const TASK: string; declare function loadOwner(): Promise<string | null>; declare const TaskManager: { defineTask(name: string, run: () => Promise<number>): void }; declare const BackgroundTask: { BackgroundTaskResult: { Success: 1; Failed: 2 } };`,
  },
  {
    page: "packages/react-native/README.md",
    has: "// owner: the signed-in person, checked as above",
    app: NATIVE,
    before: `import type { Outbox } from "@holdsend/core"; import { runBackgroundFlush } from "@holdsend/react-native"; declare const outbox: Outbox; declare const owner: string;`,
  },
  {
    page: "packages/server/README.md",
    has: "new PostgresIdempotencyStore({",
    app: NODE,
    before: `type Req = import("node:http").IncomingMessage & { user: { id: string }; body: { text: string } }; interface Res { status(code: number): Res; set(headers: Record<string, string>): Res; json(body: unknown): Res } declare const app: { post(path: string, run: (req: Req, res: Res) => Promise<void>): void };`,
  },
  // The handlers import this one, so it is also written as create-post.ts.
  { page: "docs/frameworks.md", has: "export function createPost", app: NODE, saveAs: "create-post.ts" },
  { page: "docs/frameworks.md", has: 'from "express"', app: NODE, before: SIGNED_IN_NODE },
  { page: "docs/frameworks.md", has: 'from "fastify"', app: NODE, before: SIGNED_IN_NODE },
  { page: "docs/frameworks.md", has: 'from "hono"', app: NODE, before: SIGNED_IN_FETCH },
  // Next.js apps use "bundler" resolution, so its import has no file extension.
  { page: "docs/frameworks.md", has: "export async function POST", app: { ...NODE, module: "esnext" }, before: SIGNED_IN_FETCH },
  {
    page: "docs/upgrading.md",
    has: "outbox.retry(key)",
    app: NODE,
    before: `import type { Outbox } from "@holdsend/core"; declare const outbox: Outbox; declare const key: string; declare function askThePerson(question: string): Promise<boolean>;`,
  },
  { page: "packages/web/README.md", has: "await createWebStore({", app: BROWSER, before: `declare function showWarning(text: string): void; declare const currentUser: { id: string };` },
  // Lines to paste into send(), not a program.
  { page: "packages/web/README.md", has: `"X-Item-Owner"`, skip: true },
  {
    page: "packages/web/README.md",
    has: "onBackgroundSync(event",
    app: { types: [], lib: ["es2022", "webworker"] },
    before: `import type { Outbox } from "@holdsend/core"; import { onBackgroundSync } from "@holdsend/web"; declare const outbox: Outbox; declare function readSignedInOwner(): Promise<string | null>;`,
  },
];

// Code of ours: libraries the docs name but show no snippet for, and mistakes
// that must stay type errors (if the types ever resolved to `any`, the
// expected errors would vanish and this would fail). checkOurTypes also reads
// every line of our .d.ts files; the others skip that, because it would check
// the other libraries' files too.
const MISTAKES = `
import { MemoryStore, Outbox } from "@holdsend/core";
import { readDraft } from "@holdsend/core/drafts";
import { smsLink } from "@holdsend/core/emergency";
import { acceptDraftUpdate, handleIdempotent } from "@holdsend/server";
import { KeyValueStore } from "@holdsend/react-native";
// @ts-expect-error a sender is required
new Outbox({ store: new MemoryStore() });
// @ts-expect-error not an outcome
new Outbox({ store: new MemoryStore(), send: async () => ({ type: "delivered" }) });
// @ts-expect-error the draft id is required
readDraft([]);
// @ts-expect-error a phone number is text
smsLink(911, "help");
// @ts-expect-error nothing but a store
handleIdempotent({ store: 1 });
// @ts-expect-error nothing but a store
acceptDraftUpdate({ store: 1 });
// @ts-expect-error not a key-value backend
new KeyValueStore(new Map());
`;
const OWN = [
  { name: "mistakes", app: NODE, checkOurTypes: true, code: MISTAKES },
  { name: "commonjs", app: NODE, code: MISTAKES, cjs: true },
  { name: "browser-mistakes", app: BROWSER, checkOurTypes: true, code: `import { createWebStore } from "@holdsend/web";\n// @ts-expect-error a name is text\ncreateWebStore({ name: 1 });\n` },
  {
    name: "postgres-drivers",
    app: NODE,
    code: `import { PGlite } from "@electric-sql/pglite";
import { Pool } from "pg";
import { PostgresDraftLog, PostgresIdempotencyStore, pgPoolTransaction } from "@holdsend/server";
const pool = new Pool();
new PostgresIdempotencyStore({ db: pool, transaction: pgPoolTransaction(pool) });
new PostgresDraftLog({ db: pool });
const lite = new PGlite();
new PostgresIdempotencyStore({ db: lite, transaction: (fn) => lite.transaction(fn) });
`,
  },
  {
    name: "mmkv",
    app: NATIVE,
    code: `import { createMMKV } from "react-native-mmkv";
import { KeyValueStore, fromMmkv } from "@holdsend/react-native";
new KeyValueStore(fromMmkv(createMMKV()));
`,
  },
];

function snippetsIn(page) {
  return [...readFileSync(join(ROOT, page), "utf8").matchAll(/```(?:ts|tsx)\n([\s\S]*?)```/g)].map((m) => m[1]);
}

const problems = [];
const programs = [];
const pages = [
  "README.md",
  ...readdirSync(join(ROOT, "docs")).filter((f) => f.endsWith(".md")).map((f) => `docs/${f}`),
  ...readdirSync(join(ROOT, "packages")).map((p) => `packages/${p}/README.md`),
];
for (const page of pages) {
  for (const code of snippetsIn(page)) {
    const known = SNIPPETS.filter((s) => s.page === page && code.includes(s.has));
    if (known.length !== 1) problems.push(`${page}: a snippet matches ${known.length} entries in SNIPPETS (add one): ${code.split("\n")[0]}`);
    else {
      known[0].seen = true;
      if (!known[0].skip) programs.push({ name: `${page} "${known[0].has}"`, app: known[0].app, saveAs: known[0].saveAs, code: `${known[0].before ?? ""}\n${code}\nexport {};\n` });
    }
  }
}
for (const s of SNIPPETS) if (!s.seen) problems.push(`${s.page}: no snippet has ${JSON.stringify(s.has)} any more`);
if (problems.length) finish();
programs.push(...OWN);

// The tarballs, in a folder outside the repository, then the libraries.
const dir = mkdtempSync(join(tmpdir(), "holdsend-types-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
const app = join(dir, "app");
execFileSync(process.execPath, [join(ROOT, "scripts", "smoke-packed.mjs"), "--out", app, "--no-run"], { stdio: "inherit" });
const libraries = ["@types/node", "@types/pg", "@types/express", "express", "fastify", "hono", "@electric-sql/pglite", "react", "react-native", "@react-native-async-storage/async-storage", "@react-native-community/netinfo"].map(locked);
const aliases = COMPILERS.map((v) => `ts-${v}@npm:typescript@${v}`);
execFileSync("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", "--no-package-lock", "--legacy-peer-deps", ...libraries, ...EXTRA, ...aliases], { cwd: app, stdio: ["ignore", "ignore", "inherit"] });

const jobs = [];
programs.forEach((program, i) => {
  const file = `program-${i}.${program.cjs ? "cts" : "ts"}`;
  writeFileSync(join(app, file), program.code);
  if (program.saveAs) writeFileSync(join(app, program.saveAs), program.code);
  for (const version of COMPILERS) {
    if (program.cjs && COMPILERS.indexOf(version) < COMPILERS.indexOf(CJS_FROM)) continue;
    // Both ways apps find packages. The strictest optional-property setting
    // everywhere, and the default one on the current release only.
    for (const module of program.app.module ? [program.app.module] : ["nodenext", "esnext"]) {
      for (const exact of version === COMPILERS.at(-1) ? [true, false] : [true]) {
        const config = `tsconfig.${i}.${version}.${module}.${exact}.json`;
        writeFileSync(
          join(app, config),
          JSON.stringify({
            compilerOptions: {
              noEmit: true,
              strict: true,
              target: "es2022",
              module,
              moduleResolution: module === "nodenext" ? "nodenext" : "bundler",
              exactOptionalPropertyTypes: exact,
              skipLibCheck: !program.checkOurTypes,
              types: program.app.types,
              lib: program.app.lib,
            },
            files: [file],
          }),
        );
        jobs.push({ config, version, label: `${program.name} [TypeScript ${version}, ${module}${exact ? ", exactOptionalPropertyTypes" : ""}]` });
      }
    }
  }
});

function compile({ config, version, label }) {
  return new Promise((done) => {
    const tsc = spawn(process.execPath, [join(app, "node_modules", `ts-${version}`, "bin", "tsc"), "-p", config], { cwd: app });
    let output = "";
    tsc.stdout.on("data", (d) => (output += d));
    tsc.stderr.on("data", (d) => (output += d));
    tsc.on("close", (code) => {
      if (code !== 0) problems.push(`${label}\n    ${output.trim().split("\n").slice(0, 8).join("\n    ")}`);
      done();
    });
  });
}
const queue = [...jobs];
await Promise.all(
  Array.from({ length: Math.min(4, availableParallelism()) }, async () => {
    for (let job = queue.shift(); job; job = queue.shift()) await compile(job);
  }),
);
finish();

function finish() {
  if (problems.length) {
    console.error(`types-packed: ${problems.length} problem(s)`);
    for (const p of problems) console.error(`  ${p}`);
    process.exit(1);
  }
  console.log(`types-packed: ${programs.length} programs compile against the packed tarballs in ${jobs.length} setups (TypeScript ${COMPILERS.join(", ")})`);
  process.exit(0);
}
