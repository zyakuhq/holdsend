// The emergency page: short messages in their own queue. The first goes by
// itself when the connection returns; later ones wait for the person. A demo
// of a delivery aid, not an emergency service.
import { EmergencyOutbox, smsLink } from "@holdsend/core/emergency";
import { SenderLock, createWebStore, requestBackgroundSync, startAutoFlush } from "@holdsend/web";
import { EMERGENCY_LOCK, EMERGENCY_NAME, EMERGENCY_TAG, sendEmergency } from "./send.mjs";
import { demoUser, writeSignedInOwner } from "./session.mjs";

const $ = (id) => document.getElementById(id);

const owner = demoUser();
// Register the worker before the first await, so a slow store cannot delay it.
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => undefined);
}
await writeSignedInOwner(owner); // so the service worker sends only this person's messages
const isOnline = () => navigator.onLine !== false;

const store = await createWebStore({ name: EMERGENCY_NAME });
const emergency = new EmergencyOutbox({ store, send: sendEmergency, isOnline });
const outbox = emergency.outbox;

const STUCK_TEXT = {
  attempts_exhausted: "Not sent: the server kept failing.",
  key_conflict: "Not sent: the server holds a different message under this key.",
  refused: "Not sent: the server refused it.",
  unreachable: "Not sent: the server could not be reached for a long time.",
};

function statusText(item, status) {
  if (status === "waiting") return "Will be sent by itself when the connection returns.";
  if (status === "sending") return "Sending.";
  if (status === "needs_confirmation") {
    return item.held && item.approvedAt === undefined
      ? "Waiting for you. It is not sent until you press Send."
      : "Written more than a day ago. Send it now, or discard it?";
  }
  if (status === "stuck") return STUCK_TEXT[item.stuckReason] ?? "Stopped.";
  return "Sent.";
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const child of children) node.append(child);
  return node;
}

function notice(text) {
  $("notice").textContent = text;
}

async function act(fn) {
  try {
    notice((await fn()) ?? "");
  } catch (err) {
    notice(`That did not work: ${err instanceof Error ? err.message : String(err)}`);
  }
  flusher.kick();
  await render();
}

/**
 * Messages handed to SMS, kept on this device so a closed or killed page still
 * shows them and can put them back. Each is { id, text, writtenAt }. The phone number is not stored: the link is rebuilt from the number field, which the person fills in again after a reload.
 * Only messages that were removed from the queue are kept: one that may
 * already have been sent by data is just reported, and not offered for undo.
 */
const HANDOFF_KEY = `holdsend-notes-sms-handoffs:${owner}`;

function loadHandoffs() {
  try {
    const parsed = JSON.parse(localStorage.getItem(HANDOFF_KEY) ?? "[]");
    return Array.isArray(parsed)
      ? parsed.filter((h) => h && typeof h.id === "string" && typeof h.text === "string" && Number.isFinite(h.writtenAt))
      : [];
  } catch {
    return [];
  }
}

function saveHandoffs(list) {
  try {
    localStorage.setItem(HANDOFF_KEY, JSON.stringify(list));
  } catch {
    // Storage blocked or full: the hand-off still works for this page's life.
  }
}

let handoffs = loadHandoffs();

function smsHref(number, text, writtenAt) {
  const link = smsLink(number, `${text}\n(written ${new Date(writtenAt).toLocaleString()})`, {
    platform: /iPad|iPhone|iPod/.test(navigator.userAgent) ? "ios" : "other",
  });
  return link.startsWith("sms:") ? link : "#";
}

function handoffLink(h) {
  const number = phoneNumber($("sms-number").value);
  return number === null ? "#" : smsHref(number, h.text, h.writtenAt);
}

function renderHandoffs(note) {
  if (note !== undefined) $("sms-note").textContent = note;
  $("sms-handoff").hidden = handoffs.length === 0 && !$("sms-note").textContent;
  $("sms-list").replaceChildren(
    ...handoffs.map((h) =>
      el(
        "li",
        { "data-handoff": h.id },
        el("p", { class: "note-text" }, h.text),
        el("p", {}, el("a", { class: "sms-link", href: handoffLink(h) }, "Open your messaging app (enter the number above first)")),
        el("button", { type: "button", "data-action": "sms-undo", onclick: () => act(() => putBack(h.id)) }, "Put it back in the queue"),
        el("button", { type: "button", "data-action": "sms-done", onclick: () => act(() => markSent(h.id)) }, "I sent it by SMS"),
      ),
    ),
  );
}

async function putBack(id) {
  const h = handoffs.find((x) => x.id === id);
  if (!h) return undefined;
  await emergency.write(h.text, { owner, writtenAt: h.writtenAt });
  handoffs = handoffs.filter((x) => x.id !== id);
  saveHandoffs(handoffs);
  renderHandoffs(handoffs.length === 0 ? "" : undefined);
  return "Put back in the queue.";
}

function markSent(id) {
  handoffs = handoffs.filter((x) => x.id !== id);
  saveHandoffs(handoffs);
  renderHandoffs(handoffs.length === 0 ? "" : undefined);
  return "Marked as sent by SMS.";
}

/**
 * Runs send() or retry(). When the server refused this message's key, they
 * change nothing and say so: it can go only with a new key, which can publish
 * a second copy. Ask, and allow the new key only after a yes.
 */
async function askForNewKey(run) {
  const result = await run();
  if (result.ok || result.reason !== "key_conflict") return;
  if (!window.confirm("The server holds a different message under this message's key. Send this one as a new message? It may arrive twice.")) return;
  await run({ allowNewKey: true });
}

const actions = {
  send: async (item) => {
    await askForNewKey((options) => emergency.send(item.key, options));
    return undefined;
  },
  retry: async (item) => {
    await askForNewKey((options) => outbox.retry(item.key, options));
    return undefined;
  },
  discard: async (item) => {
    const result = await outbox.discard(item.key);
    if (result === "discarded_may_exist") return "Removed from this device. An earlier attempt may have reached the server.";
    return undefined;
  },
  sms: async (item) => {
    const number = phoneNumber($("sms-number").value);
    if (number === null) return "Enter a phone number for the SMS first.";
    let link;
    try {
      link = smsHref(number, item.payload.text, item.writtenAt);
    } catch {
      return "Enter a phone number for the SMS first.";
    }
    if (link === "#") return "Could not build the SMS link.";
    // Take it out of the queue first, so it cannot also arrive by data.
    const result = await outbox.cancel(item.key);
    if (result === "cancelled") {
      handoffs = [...handoffs, { id: item.key, text: item.payload.text, writtenAt: item.writtenAt }];
      saveHandoffs(handoffs);
      renderHandoffs("Removed from the queue, so it will not also be sent by data. Press send in your messaging app. If you don't, put it back.");
    } else {
      renderHandoffs("This message may already have been sent, so it may arrive twice. Use this link only if you still want to send it by SMS.");
      $("sms-list").append(el("li", {}, el("p", { class: "note-text" }, item.payload.text), el("p", {}, el("a", { class: "sms-link", href: link }, "Open your messaging app"))));
      $("sms-handoff").hidden = false;
    }
    return undefined;
  },
};

/**
 * The number as "+" and digits, rebuilt from numeric values, so nothing typed
 * in the field other than digits can reach the link. Null if it is not a
 * phone number. Keeps leading zeros (local numbers often start with one).
 */
function phoneNumber(typed) {
  const plus = typed.trim().startsWith("+");
  if (!/^\+?[0-9\s().-]+$/.test(typed.trim())) return null;
  const digits = typed.replace(/[^0-9]/g, "");
  if (digits.length < 5 || digits.length > 15) return null;
  const zeros = digits.length - digits.replace(/^0+/, "").length;
  const rest = digits.slice(zeros);
  return (plus ? "+" : "") + "0".repeat(zeros) + (rest === "" ? "" : String(Number(rest)));
}

function button(label, action, item) {
  const preview = item.payload.text.length > 40 ? `${item.payload.text.slice(0, 40)}…` : item.payload.text;
  return el("button", { type: "button", "aria-label": `${label}: ${preview}`, "data-action": action, onclick: () => act(() => actions[action](item)) }, label);
}

async function render() {
  const entries = (await outbox.list()).filter((entry) => entry.item.owner === owner);
  $("outbox").replaceChildren();
  $("outbox-empty").hidden = entries.length > 0;
  $("send-all").hidden = !entries.some((e) => e.status === "needs_confirmation");
  for (const { item, status } of entries) {
    const buttons = [];
    if (status === "needs_confirmation") buttons.push(button("Send", "send", item));
    if (status === "stuck") buttons.push(button("Try again", "retry", item));
    if (!item.touched) buttons.push(button("Send by SMS", "sms", item));
    if (status === "needs_confirmation" || status === "stuck") buttons.push(button("Discard", "discard", item));
    $("outbox").append(
      el(
        "li",
        { "data-status": status, "data-held": String(item.held === true && item.approvedAt === undefined) },
        el("p", { class: "note-text" }, item.payload.text),
        el("p", { class: "meta" }, `${statusText(item, status)} · written ${new Date(item.writtenAt).toLocaleString()}`),
        ...buttons,
      ),
    );
  }
  return entries;
}

async function renderReceived() {
  try {
    const res = await fetch("/api/emergency-messages", { headers: { "x-demo-user": owner }, cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { messages } = await res.json();
    $("received-note").textContent = messages.length === 0 ? "Nothing received yet." : "";
    $("received").replaceChildren(
      ...messages.map((m) =>
        el(
          "li",
          {},
          el("p", { class: "note-text" }, m.text),
          el("p", { class: "meta" }, `Written ${new Date(m.writtenAt ?? m.arrivedAt).toLocaleString()} · arrived ${new Date(m.arrivedAt).toLocaleString()}`),
        ),
      ),
    );
  } catch {
    $("received-note").textContent = "Offline: the server's list loads when the connection returns.";
  }
}

function renderConnection() {
  $("connection").textContent = isOnline() ? "Online" : "Offline: messages are kept on this device.";
  $("connection").dataset.online = String(isOnline());
}

/** Says honestly whether this browser can send after the page is closed. */
async function registerBackgroundSync() {
  if ((await render()).length === 0) return;
  const support = await requestBackgroundSync({ tag: EMERGENCY_TAG });
  $("background").textContent =
    support === "background"
      ? "This browser can also send the first message after you close this page, while the browser is running."
      : "This browser sends messages only while this page is open. Use SMS if you have to leave.";
}

const flusher = startAutoFlush(outbox, {
  owner,
  isOnline,
  // Its own lock, so the notes queue sending never holds this one up.
  lock: new SenderLock({ name: EMERGENCY_LOCK }),
  onReport: (report) => {
    void render();
    if (report === "skipped") return;
    if (report.sent > 0) void renderReceived();
    if (report.retry > 0 || report.busy > 0 || report.nextCheckInMs !== undefined || report.deferredOffline) void registerBackgroundSync();
  },
});
outbox.subscribe(() => void render());

$("compose").addEventListener("submit", (event) => {
  event.preventDefault();
  const text = $("text").value;
  if (!text.trim()) return;
  void act(async () => {
    const { item, duplicate, held } = await emergency.write(text, { owner });
    $("text").value = "";
    await registerBackgroundSync();
    if (duplicate) {
      // The same message may be stuck (no answer, it may be on the server):
      // it goes again only when the person presses Try again on it.
      const entry = (await outbox.list()).find((e) => e.item.key === item.key);
      if (entry?.status === "stuck") return "This message is already saved but could not be sent. Press Try again on it.";
      if (held) return "This message is already waiting until you press Send.";
      return "This message is already waiting. It will be sent once.";
    }
    if (held) return "Saved. An earlier message is still waiting, so this one waits until you press Send.";
    return isOnline() ? "" : "Saved on this device. It will be sent by itself when the connection returns.";
  });
});

$("send-all").addEventListener("click", () =>
  act(async () => {
    await emergency.sendAll(owner);
    return undefined;
  }),
);

window.addEventListener("online", () => {
  renderConnection();
  void renderReceived();
  void registerBackgroundSync();
});
window.addEventListener("offline", renderConnection);
// Other tabs and the service worker change the same queue; look again now and then.
setInterval(() => void render(), 2000);

$("sms-number").addEventListener("input", () => renderHandoffs());
renderConnection();
renderHandoffs(handoffs.length > 0 ? "Handed to SMS earlier. If you did not press send in your messaging app, put the message back." : undefined);
await renderReceived();
await registerBackgroundSync();
await render();

document.body.dataset.ready = "true";
