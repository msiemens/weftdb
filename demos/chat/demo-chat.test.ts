/**
 * The chat demo: an append-class log beside a mutable device record.
 *
 * The device strip is where the two collections differ visibly. A message is a
 * fact that already happened and is never rewritten; a device record is a
 * current value one tab rewrites every few seconds.
 */

import { afterEach, expect, test } from "vitest";
import {
  claimDeviceRow,
  devicesStore,
  messagesStore,
  ownDeviceRow,
  presence,
  sendMessage,
  touchDevice,
  type ChatApp,
  type DevicesRow,
  type MessagesRow,
} from "weftdb-demo-chat";
import { schema } from "weftdb-demo-chat/schema";
import { openChatApp } from "weftdb-demo-chat";
import { DemoBrowser, eventually, ready } from "../shared/demo-fixtures.ts";

let browser: DemoBrowser | undefined;

afterEach(async () => {
  await browser?.close();
  browser = undefined;
});

function open(name: string): Promise<ChatApp> {
  if (browser === undefined) browser = new DemoBrowser({ schema, demo: "chat" });
  return openChatApp(browser.window(name), browser.overrides());
}

function watchMessages(app: ChatApp) {
  const store = messagesStore(app.db);
  const stop = store.subscribe(() => undefined);
  return { rows: () => store.getSnapshot() ?? [], stop };
}

function watchDevices(app: ChatApp) {
  const store = devicesStore(app.db);
  const stop = store.subscribe(() => undefined);
  return { rows: () => store.getSnapshot() ?? [], stop };
}

test("a message posted on one device arrives on the other, oldest first", async () => {
  const a = await open("tab-a");
  const b = await open("tab-b");
  const logA = watchMessages(a);
  const logB = watchMessages(b);

  await sendMessage(a.db, a.identity, "first", 1_000);
  await sendMessage(a.db, a.identity, "second", 2_000);

  await eventually(() => logB.rows().length === 2, "the messages never reached the second device");
  expect(logB.rows().map((row: MessagesRow) => row.body)).toEqual(["first", "second"]);
  expect(logB.rows()[0]?.author).toBe(a.identity.label);

  logA.stop();
  logB.stop();
});

test("two devices posting while apart produce two rows, because the log is append-class", async () => {
  const a = await open("tab-a");
  const b = await open("tab-b");
  const logA = watchMessages(a);
  const logB = watchMessages(b);

  await ready(a);
  await ready(b);
  await a.db.setOnline(false);
  await b.db.setOnline(false);
  await eventually(() => !a.db.status().online && !b.db.status().online, "a device never went offline");

  await sendMessage(a.db, a.identity, "from A", 1_000);
  await sendMessage(b.db, b.identity, "from B", 1_000);

  await a.db.setOnline(true);
  await b.db.setOnline(true);

  // §4.4: neither overwrote the other, and the two share a timestamp.
  await eventually(
    () => logA.rows().length === 2 && logB.rows().length === 2,
    `the log did not converge: A=${String(logA.rows().length)} B=${String(logB.rows().length)}`,
    20_000,
  );
  expect(
    logA
      .rows()
      .map((row: MessagesRow) => row.body)
      .sort(),
  ).toEqual(["from A", "from B"]);

  logA.stop();
  logB.stop();
});

test("a tab claims one device row however many beats run before it comes back", async () => {
  const a = await open("tab-a");
  const strip = watchDevices(a);

  // The page's heartbeat memoises the claim, and this is the race it covers:
  // several beats before the first row is readable back.
  const claim = claimDeviceRow(a.db, a.identity, 1_000);
  const rowUid = await claim;
  await touchDevice(a.db, a.identity, rowUid, 2_000);
  await touchDevice(a.db, a.identity, rowUid, 3_000);

  await eventually(() => strip.rows()[0]?.last_seen === 3_000, "the last heartbeat never landed");
  // One row, not one per beat, which is what a claim per beat would leave.
  expect(strip.rows()).toHaveLength(1);
  expect(strip.rows()[0]?.device_id).toBe(a.identity.deviceId);

  strip.stop();
});

test("a device finds the row it wrote before, so a reload adds no second chip", async () => {
  const a = await open("tab-a");
  const strip = watchDevices(a);

  const rowUid = await claimDeviceRow(a.db, a.identity, 1_000);
  await eventually(() => strip.rows().length === 1, "the device row was never written");

  // What the page does on a later render: find its own row by the id it wrote.
  expect(ownDeviceRow(strip.rows(), a.identity)).toBe(rowUid);
  await touchDevice(a.db, a.identity, ownDeviceRow(strip.rows(), a.identity)!, 9_000);

  await eventually(() => strip.rows()[0]?.last_seen === 9_000, "the heartbeat never updated the row");
  expect(strip.rows()).toHaveLength(1);

  strip.stop();
});

test("both devices appear on the strip, ordered by a key neither rewrites", async () => {
  const a = await open("tab-a");
  const b = await open("tab-b");
  const stripA = watchDevices(a);

  await claimDeviceRow(a.db, a.identity, 1_000);
  await claimDeviceRow(b.db, b.identity, 1_000);

  await eventually(() => stripA.rows().length === 2, "the strip never showed both devices");
  const ordered = stripA.rows().map((row: DevicesRow) => row.device_id);
  expect([...ordered]).toEqual([...ordered].sort());

  // Heartbeats rewrite `last_seen` and never `device_id`, so the order holds.
  await touchDevice(a.db, a.identity, ownDeviceRow(stripA.rows(), a.identity)!, 50_000);
  await eventually(() => stripA.rows().some((row) => row.last_seen === 50_000), "the heartbeat never landed");
  expect(stripA.rows().map((row: DevicesRow) => row.device_id)).toEqual(ordered);

  stripA.stop();
});

test("a device whose heartbeat stopped reads as gone without leaving the strip", async () => {
  const a = await open("tab-a");
  const strip = watchDevices(a);
  await claimDeviceRow(a.db, a.identity, 1_000);
  await eventually(() => strip.rows().length === 1, "the device row was never written");

  const fresh = presence(strip.rows(), a.identity, 1_000);
  expect(fresh[0]?.here).toBe(true);
  expect(fresh[0]?.self).toBe(true);

  // The row itself holds a time and not a verdict, so the window decides.
  const stale = presence(strip.rows(), a.identity, 1_000_000);
  expect(stale[0]?.here).toBe(false);
  expect(stale).toHaveLength(1);

  strip.stop();
});
