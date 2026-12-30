/* SENT FOLDER. 30 December 2026. server w2.213.0 · pages v1.285.0.
   Asim: a Sent folder in Send a message. Every message sent, newest first,
   kept for good, for every coordinator: who it went to, the words, who
   sent it, when, and the phones it reached. */

import { join } from "node:path";
import { readFileSync } from "node:fs";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const SUN = "2027-01-03";
const PIN = "1234";

export default async function (root) {
  const s = new Suite("Sent folder: every message sent, newest first, for every coordinator");
  installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());
  const post = (env, body) => W.default.fetch(new Request("https://worker.test/", { method: "POST",
    body: JSON.stringify(Object.assign({ token: "minibusapp" }, body)) }), env, {}).then(J);
  const coord = (env, who, body) => post(env, Object.assign({ action: "coord", who, pin: PIN }, body));
  let n = 0;
  const act = (env, who, a) => coord(env, who, { op: "act", act: Object.assign({ id: "a130-" + (++n) }, a) });

  async function fresh() {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, SUN, { north: "Bro Moses", south: "Bro Tunde" });
    for (const who of ["Bro Asim", "Pst Kehinde"]) {
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,?,1,1,?)")
        .bind(who, "Coordinator", "North", await W.pinHashOf(env, who, PIN)).run();
    }
    return { db, env };
  }

  s.test("A sent message is listed with who it went to, words, sender, time and phones", async (a) => {
    const { env } = await fresh();
    const r = await atTime("2027-01-01T10:00:00Z", () => act(env, "Bro Asim", { kind: "message", text: "North leaves at 10:20: be ready", to: ["drivers", "coord"] }));
    a.ok(r.ok, JSON.stringify(r));
    const out = await coord(env, "Pst Kehinde", { op: "sent" });
    a.ok(out.ok, JSON.stringify(out));
    a.eq(out.sent.length, 1);
    const m = out.sent[0];
    a.eq(m.by, "Bro Asim");
    a.eq(m.text, "North leaves at 10:20: be ready");
    a.eq(m.to, "coordinators, drivers");
    a.eq(m.at, Date.parse("2027-01-01T10:00:00Z"));
    a.eq(m.phones, 0, "count stored, even when no phone took it");
    a.eq(out.next, 0);
  });

  s.test("A message to one stop's passengers says so", async (a) => {
    const { env } = await fresh();
    const r = await atTime("2027-01-02T10:00:00Z", () => act(env, "Bro Asim", { kind: "message", text: "Five minutes.", to: ["booked"], stopId: "N02" }));
    a.ok(r.ok, JSON.stringify(r));
    const out = await coord(env, "Bro Asim", { op: "sent" });
    a.has(out.sent[0].to, "passengers at ");
    a.eq(out.sent[0].text, "Five minutes.");
  });

  s.test("Newest first, 20 at a time, More gives the rest", async (a) => {
    const { env } = await fresh();
    for (let i = 1; i <= 23; i++)
      await atTime("2027-01-01T10:" + String(i).padStart(2, "0") + ":00Z", () => act(env, "Bro Asim", { kind: "message", text: "Word " + i, to: ["coord"] }));
    const one = await coord(env, "Bro Asim", { op: "sent" });
    a.eq(one.sent.length, 20);
    a.eq(one.sent[0].text, "Word 23");
    a.ok(one.next > 0, "more to come");
    const two = await coord(env, "Bro Asim", { op: "sent", before: one.next });
    a.eq(two.sent.map((m) => m.text).join(","), "Word 3,Word 2,Word 1");
    a.eq(two.next, 0);
  });

  s.test("A message sent before w2.213.0 is listed without a count", async (a) => {
    const { db, env } = await fresh();
    await coord(env, "Bro Asim", { op: "sent" });
    await db.prepare("INSERT INTO coord_actions (id, kind, sunday, body, by_name, made, words, synced, ok) VALUES (?,?,?,?,?,?,?,1,1)")
      .bind("old1", "message", SUN, JSON.stringify({ to: ["passengers"], text: "Old word" }), "Bro Asim", 1, "Message to passengers: Old word").run();
    const out = await coord(env, "Bro Asim", { op: "sent" });
    a.eq(out.sent[0].text, "Old word");
    a.eq(out.sent[0].to, "passengers");
    a.eq(out.sent[0].phones, null);
  });

  s.test("Other coordinator changes are not in Sent", async (a) => {
    const { db, env } = await fresh();
    await db.prepare("INSERT INTO coord_actions (id, kind, sunday, body, by_name, made, words) VALUES ('x','rota',?,'{}','Bro Asim',1,'Rota change')").bind(SUN).run();
    const out = await coord(env, "Bro Asim", { op: "sent" });
    a.eq(out.sent.length, 0);
  });

  s.test("Filter by sender: all by default, one sender's alone when asked, senders listed", async (a) => {
    const { env } = await fresh();
    await atTime("2027-01-01T10:00:00Z", () => act(env, "Bro Asim", { kind: "message", text: "A1", to: ["coord"] }));
    await atTime("2027-01-01T10:01:00Z", () => act(env, "Pst Kehinde", { kind: "message", text: "K1", to: ["coord"] }));
    await atTime("2027-01-01T10:02:00Z", () => act(env, "Bro Asim", { kind: "message", text: "A2", to: ["coord"] }));
    const all = await coord(env, "Bro Asim", { op: "sent" });
    a.eq(all.sent.map((m) => m.text).join(","), "A2,K1,A1");
    a.eq(all.senders.join(","), "Bro Asim,Pst Kehinde");
    const k = await coord(env, "Bro Asim", { op: "sent", by: "Pst Kehinde" });
    a.eq(k.sent.map((m) => m.text).join(","), "K1");
    const mine = await coord(env, "Bro Asim", { op: "sent", by: "Bro Asim" });
    a.eq(mine.sent.map((m) => m.text).join(","), "A2,A1");
  });

  s.test("Coordinator App: Send a message has a Sent button that opens the Sent screen", async (a) => {
    const html = readFileSync(join(root, "coord", "index.html"), "utf8");
    a.has(html, 'id="msgSent"');
    a.has(html, 'id="s-sent"');
    a.has(html, 'api("sent"');
  });

  return s;
}
