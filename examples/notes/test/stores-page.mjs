// Runs inside the browser for stores.mjs.
import { IndexedDbStore, SenderLock, createWebStore } from "@holdsend/web";
import { contractChecks, plainItem } from "../../../test/store-contract.ts";

/** The next put aborts its transaction, as a browser does when a commit runs out of quota. */
function failNextWrite() {
  const put = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function (...args) {
    IDBObjectStore.prototype.put = put;
    const request = put.apply(this, args);
    this.transaction.abort();
    return request;
  };
}

let databases = 0;
const harness = () => {
  const name = `contract-${(databases += 1)}`;
  return { open: () => new IndexedDbStore({ name }), durable: true, failNextWrite };
};

// The lease is what browsers without Web Locks use; short here, so a closed tab's lease ends soon.
const lock = (via) =>
  new SenderLock(via === "lease" ? { name: "stores-lease", webLocks: null, leaseMs: 2000, refreshMs: 500 } : { name: "stores-lock", leaseStorage: null });

window.stores = {
  checkNames: contractChecks.map((check) => check.name),
  async runCheck(name) {
    await contractChecks.find((check) => check.name === name).run(harness);
    return "ok";
  },
  addCounter: (name) => new IndexedDbStore({ name }).update((items) => void items.push(plainItem("counter"))),
  async countUp(name, who, rounds) {
    const store = new IndexedDbStore({ name });
    await Promise.all(
      Array.from({ length: rounds }, (_, n) =>
        store.update((items) => {
          items.find((i) => i.key === "counter").attempts += 1;
          items.push(plainItem(`${who}-${n}`));
        }),
      ),
    );
  },
  readAll: (name) => new IndexedDbStore({ name }).read(),
  openWebStore: async (name) => (await createWebStore({ name })).isDurable(),
  /** Takes the lock and keeps it until the tab goes away. Says which way it was taken. */
  holdLock(via) {
    return new Promise((resolve, reject) => {
      const holding = lock(via);
      let waited = false;
      void holding
        .run(() => {
          waited = true;
          resolve(via);
          return new Promise(() => undefined);
        })
        .then((run) => waited || reject(new Error(`the lock was not free: ${JSON.stringify(run)}`)), reject);
    });
  },
  async tryLock(via) {
    const run = await lock(via).run(async () => undefined);
    return run.ran ? run.via : "busy";
  },
};
