import { readFileSync } from "node:fs";
import { transform } from "esbuild";
import { describe, expect, it } from "vitest";
import { MemoryStore, Outbox, type Sender } from "@holdsend/core";
import { editLinks, readDraft, type DraftLinks, type DraftUpdate } from "@holdsend/core/drafts";

// Runs the recipe of docs/drafts.md ("Sending edits in order") as written there.
type Edit = DraftLinks & { draftId: string };

async function recipe(sendDraftEdit: Sender<Edit>, store: MemoryStore<Edit>, now: () => number): Promise<Outbox<Edit>> {
  const page = readFileSync(new URL("../docs/drafts.md", import.meta.url), "utf8");
  const ts = [...page.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1]!).find((c) => c.includes("const sendInOrder"))!;
  const js = (await transform(ts.replace(/^import .*$/m, ""), { loader: "ts" })).code;
  // The page leaves the clock to the default; the test needs to move it.
  const Clocked = class extends Outbox<Edit> {
    constructor(options: ConstructorParameters<typeof Outbox<Edit>>[0]) {
      super({ ...options, now });
    }
  };
  return new Function("Outbox", "store", "sendDraftEdit", `${js}; return outbox;`)(Clocked, store, sendDraftEdit) as Outbox<Edit>;
}

async function setup(answer: (n: number) => "lost" | "refused" | "ok") {
  const log: DraftUpdate[] = [];
  const first = new Set<string>();
  let tries = 0;
  let clock = 1_000_000;
  const outbox = await recipe(
    async (item) => {
      if (first.has(item.key)) {
        const a = answer(++tries);
        if (a === "lost") throw new Error("network");
        if (a === "refused") return { type: "refused" };
      }
      log.push({ id: item.key, rev: log.length + 1, reason: "edit", ...item.payload });
      return { type: "sent" };
    },
    new MemoryStore<Edit>(),
    () => clock,
  );
  const add = (writtenOn: { id: string; baseRev: null } | null) =>
    outbox.add("draft.update", { draftId: "d1", ...editLinks(readDraft(log, "d1"), { writtenOn }) }, { owner: "u1", writtenAt: ++clock });
  const one = await add(null);
  first.add(one.key);
  const two = await add({ id: one.key, baseRev: null });
  return { outbox, log, one, two };
}

describe("sending edits in order, as docs/drafts.md shows it", () => {
  it("holds the second edit while the first got no answer, then sends both in order", async () => {
    const { outbox, log, one, two } = await setup((n) => (n === 1 ? "lost" : "ok"));
    expect(await outbox.flush("u1")).toMatchObject({ sent: 0, retry: 2 });
    expect(log).toEqual([]);
    expect((await outbox.list()).map((e) => e.item.attempts)).toEqual([0, 0]); // no attempt used up
    await outbox.reconnected("u1");
    expect(await outbox.flush("u1")).toMatchObject({ sent: 2 });
    expect(log.map((u) => u.id)).toEqual([one.key, two.key]);
    expect(readDraft(log, "d1").conflicted).toBe(false);
  });

  it("does not hold an edit behind one the server refused", async () => {
    const { outbox, log, two } = await setup(() => "refused");
    expect(await outbox.flush("u1")).toMatchObject({ sent: 1, stuck: 1 });
    expect(log.map((u) => u.id)).toEqual([two.key]);
  });
});
