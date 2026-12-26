// Written by a reviewer for the final audit (docs/audits/2026-12-26-final-audit.md): random devices over one draft, links built only by editLinks and resolveLinks.
import fc from "fast-check";
import { expect, it } from "vitest";
import { ancestorsOf, editLinks, readDraft, resolveLinks, type DraftUpdate } from "../src/drafts.js";

it("no edit leaves the graph, and none is closed unless a person saw it or wrote on it", () => {
  fc.assert(
    fc.property(fc.array(fc.tuple(fc.nat(2), fc.constantFrom("edit", "edit", "sync", "send", "resolve", "drop"), fc.nat(9)), { maxLength: 60 }), (steps) => {
      const log: DraftUpdate[] = [];
      const devices = [0, 1, 2].map(() => ({ view: [] as DraftUpdate[], textFrom: null as null | { id: string; baseRev: number | null }, queue: [] as Omit<DraftUpdate, "rev">[] }));
      const known = new Map<string, Set<string>>(); // update -> what its author had loaded or named
      let n = 0;
      for (const [d, what, k] of steps) {
        const dev = devices[d]!;
        const state = readDraft(JSON.parse(JSON.stringify(dev.view)) as DraftUpdate[], "d");
        const push = (links: object, sawIds: string[], reason: string) => {
          const id = `u${(n += 1)}`;
          const l = links as { baseId: string | null; baseRev: number | null };
          dev.queue.push({ id, draftId: "d", reason, ...links });
          known.set(id, new Set([...sawIds, ...(l.baseId ? [l.baseId] : []), ...(l.baseRev != null ? [log.find((u) => u.rev === l.baseRev)!.id] : [])]));
          dev.textFrom = { id, baseRev: l.baseRev };
        };
        if (what === "edit") push(editLinks(state, { writtenOn: dev.textFrom }), [], "edit");
        if (what === "sync") {
          dev.view = [...log];
          const h = readDraft(dev.view, "d").heads;
          if (!dev.queue.length && h.length) dev.textFrom = { id: h[k % h.length]!.id, baseRev: null };
        }
        if (what === "send" && dev.queue.length) log.push({ ...dev.queue.shift()!, rev: log.length + 1 });
        if (what === "drop" && dev.queue.length) dev.queue.splice(k % dev.queue.length, 1); // refused or discarded
        if (what === "resolve" && state.heads.length) {
          const seen = state.heads.filter((_, i) => i <= k).map((h) => h.id);
          push(resolveLinks(state, { seenIds: seen }), seen, "resolve");
        }
      }
      const final = readDraft([...log].reverse(), "d");
      const reached = new Set(final.heads.flatMap((h) => ancestorsOf(log, h.id, "d").map((u) => u.id)));
      expect(reached.size).toBe(log.length);
      const open = new Set(final.heads.map((h) => h.id));
      for (const u of log) if (!open.has(u.id)) expect(log.some((c) => c.rev > u.rev && known.get(c.id)!.has(u.id)), `${u.id} closed unseen`).toBe(true);
    }),
    { numRuns: Number(process.env.HOLDSEND_RUNS ?? 2_000) },
  );
});
