/** Decision 0040: an item that became due during the flush is work that remains. */
import { expect, it } from "vitest";
import { MemoryStore, Outbox } from "@holdsend/core";
import { runBackgroundFlush } from "@holdsend/react-native";
import { onBackgroundSync } from "../src/index.js";

/** "x" got no answer and is due in 1 s; sending "y" takes 1.5 s. */
async function setup() {
  let now = Date.parse("2026-12-25T12:00:00Z");
  let tries = 0;
  const outbox = new Outbox<string>({
    store: new MemoryStore(),
    now: () => now,
    send: async (item) => {
      if (item.payload === "x" && (tries += 1) === 1) throw new Error("network");
      now += 1500;
      return { type: "sent" };
    },
  });
  await outbox.add("post", "x");
  await outbox.flush();
  await outbox.add("post", "y");
  return outbox;
}

it("onBackgroundSync rejects, so the browser may try again", async () => {
  const outbox = await setup();
  let waited: Promise<unknown> = Promise.resolve();
  onBackgroundSync({ tag: "holdsend", waitUntil: (p) => void (waited = p) }, () => outbox.flush());
  await expect(waited).rejects.toThrow("still waiting");
  expect(await outbox.list()).toHaveLength(1);
});

it("runBackgroundFlush says waiting", async () => {
  const outbox = await setup();
  expect(await runBackgroundFlush(outbox)).toMatchObject({ outcome: "waiting", retryLater: true });
});
