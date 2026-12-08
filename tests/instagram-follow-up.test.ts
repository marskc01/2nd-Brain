import { afterAll, beforeAll, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { database, ownerId } from "./db-harness";
import { normalizeInstagram } from "../src/lib/instagram";

let db: PGlite;
beforeAll(async () => { db = await database(); }, 60000);
afterAll(async () => { await db?.close(); });
const base = Date.parse("2026-12-08T03:00:00Z");
function event(id: string, offset: number, msg: object, recipient = "brain", disposition = "accepted") {
  const [m] = normalizeInstagram({ entry: [{ id: recipient, messaging: [{
    timestamp: base + offset, sender: { id: "owner" }, recipient: { id: recipient },
    message: { mid: id, ...msg },
  }] }] });
  return { ...m, disposition };
}
const reel = { attachments: [{ type: "ig_reel", payload: { url: "https://www.instagram.com/reel/example/" } }] };
const text = { text: "Use the lighting as a reference, not the AI look." };
async function ingest(...messages: ReturnType<typeof event>[]) {
  await db.query("select ingest_meta_batch($1,$2,$3,$4)", [ownerId, crypto.randomUUID(), "{}", JSON.stringify(messages)]);
}
async function find(id: string) {
  return (await db.query<{ owner_note: string | null; ready: boolean; content_state: string; job_count: number }>(
    "select c.owner_note,c.content_state,j.run_after<=now() ready,(select count(*)::int from jobs where capture_id=c.id) job_count from captures c join jobs j on c.id=j.capture_id where c.input_data->>'messageId'=$1", [id],
  )).rows[0];
}
it("joins separate deliveries, releases only one job, and ignores a webhook replay", async () => {
  const m = event("follow1", 1000, text, "a");
  await ingest(event("reel1", 0, reel, "a"));
  expect(await find("reel1")).toMatchObject({ owner_note: null, ready: false });
  await ingest(m);
  await ingest(m);
  expect(await find("reel1")).toMatchObject({ owner_note: text.text, ready: true, content_state: "NEEDS_CONTENT", job_count: 1 });
  expect(await find("follow1")).toBeUndefined();
});
it("sorts one batch by message time and does not cross recipients", async () => {
  await ingest(event("follow2", 3000, text, "b"), event("reel2", 2000, reel, "b"));
  expect(await find("reel2")).toMatchObject({ owner_note: text.text });
  await ingest(event("reel3", 4000, reel, "c"), event("follow3", 5000, text, "d"));
  expect(await find("reel3")).toMatchObject({ owner_note: null });
  expect(await find("follow3")).toMatchObject({ owner_note: text.text });
});
it("keeps late, slash-command, linked text, other replies and quarantined messages separate", async () => {
  for (const [i, offset, msg] of [
    [1, 121000, text], [2, 200, { text: "/save" }], [3, 200, { text: "https://example.com" }],
    [4, 200, { ...text, reply_to: { mid: "another-message" } }],
  ] as const) {
    await ingest(event(`guard${i}`, 0, reel, `g${i}`));
    await ingest(event(`standalone${i}`, offset, msg, `g${i}`));
    expect(await find(`guard${i}`)).toMatchObject({ owner_note: null });
    expect(await find(`standalone${i}`)).toMatchObject({ owner_note: msg.text });
  }
  await ingest(event("guard5", 0, reel, "g5"));
  await ingest(event("unknown", 200, text, "g5", "quarantined"));
  expect(await find("guard5")).toMatchObject({ owner_note: null });
  expect(await find("unknown")).toBeUndefined();
});
it("does not attach to an older reel when a newer capture exists, or overwrite an inline note", async () => {
  await ingest(event("older", 0, reel, "e"), event("inline", 1000, { ...reel, ...text }, "e"));
  await ingest(event("later", 2000, { text: "Another note" }, "e"));
  expect(await find("older")).toMatchObject({ owner_note: null });
  expect(await find("inline")).toMatchObject({ owner_note: text.text, ready: true });
  expect(await find("later")).toMatchObject({ owner_note: "Another note" });
});
it("does not edit a job after the pairing window or after a worker has claimed it", async () => {
  await ingest(event("claimed", 0, reel, "f"));
  await db.exec("update jobs set status='executing',attempt=1 where capture_id=(select id from captures where input_data->>'messageId'='claimed')");
  await ingest(event("after_claim", 1000, text, "f"));
  expect(await find("claimed")).toMatchObject({ owner_note: null });
  expect(await find("after_claim")).toMatchObject({ owner_note: text.text });
  await ingest(event("elapsed", 0, reel, "h"));
  await db.exec("update jobs set run_after=now()-interval '1 second' where capture_id=(select id from captures where input_data->>'messageId'='elapsed')");
  await ingest(event("after_wait", 1000, text, "h"));
  expect(await find("elapsed")).toMatchObject({ owner_note: null });
  expect(await find("after_wait")).toMatchObject({ owner_note: text.text });
});
