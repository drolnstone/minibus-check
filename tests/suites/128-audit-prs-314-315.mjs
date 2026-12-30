/* AUDIT OF PR 313. 29 December 2026. server w2.210.0. Asim: "proceed".
   A special's "No bus" and "Your bus tonight" are tried again after a
   failed push; a bus put back on during the event's own day, before its
   tonight line, is told at once (a Sunday before 07:00 too); any push the
   service did not take is pushed again the next minute, once it lands. */

import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const SUN = "2027-01-03";
const D = "2027-01-29";
const PIN = "1234";

export default async function (root) {
  const s = new Suite("audit PRs 314-315: no answer pushed again, own clock, after the sweeps");
  const G = installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());
  const post = (env, body) => W.default.fetch(new Request("https://worker.test/", { method: "POST",
    body: JSON.stringify(Object.assign({ token: "minibusapp" }, body)) }), env, {}).then(J);
  const coord = (env, body) => post(env, Object.assign({ action: "coord", who: "Bro Asim", pin: PIN }, body));
  let n = 0;
  const act = (env, a) => coord(env, { op: "act", act: Object.assign({ id: "a128-" + (++n) }, a) });
  const tick = (env) => W.default.scheduled({}, env, { waitUntil() {} });
  const last = (db, ep) => db._one("SELECT last FROM push_subs WHERE endpoint=?", ep).last;

  /* The phone's push service down for the first minute it is woken. */
  let failing = 0, pushes = 0, mode = "503";
  const inner = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (String(url) === "https://push.example/dev1") {
      if (failing > 0) { failing--; if (mode === "throw") throw new TypeError("network"); return new Response("", { status: 503 }); }
      pushes++;
    }
    return inner(url, opts);
  };

  async function fresh() {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, SUN, { north: "Bro Moses", south: "Bro Tunde" });
    await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,?,1,1,?)")
      .bind("Bro Asim", "Coordinator", "North", await W.pinHashOf(env, "Bro Asim", PIN)).run();
    for (const who of ["Bro Moses", "Bro Tunde"]) {
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,'Driver','North',2,1,?)")
        .bind(who, await W.pinHashOf(env, who, "4321")).run();
    }
    await W.cachePut(env, "auth_rules", { roles: ["coordinator"], sameHandBothWays: true }).run();
    return { db, env };
  }
  async function phone(env, db, day, stop) {
    const r = await post(env, { action: "booking", booking: { ref: "dev1", phone: "07700 900111", date: day, stopId: stop, seats: 1 } });
    if (!r.ok) throw new Error(JSON.stringify(r));
    const pid = await W.passengerId(env, W.normalisePhone("07700 900111"));
    await db.prepare("INSERT INTO push_subs (endpoint, role, ref, pid, made) VALUES (?,'passenger','dev1',?,?)")
      .bind("https://push.example/dev1", pid, Date.now()).run();
    return "https://push.example/dev1";
  }
  async function vigil() {
    const f = await fresh();
    const sv = await atTime("2027-01-02T12:00:00Z", () => act(f.env, { kind: "special", op: "save", name: "Vigil", date: D, church: "22:00", ends: "01:00", close: "18:00" }));
    if (!sv.ok) throw new Error(JSON.stringify(sv));
    await W.loadSpecials(f.env);
    f.sp = (await atTime("2027-01-04T12:00:00Z", () => coord(f.env, { op: "load" }))).specials.find((x) => x.date === D);
    f.ep = await atTime("2027-01-04T12:00:00Z", () => phone(f.env, f.db, D, "N02"));
    return f;
  }

  s.test("A coordinator's message, push service not answering: pushed again, once", async (a) => {
    const { db, env } = await fresh();
    await atTime("2027-01-02T12:00:00Z", () => phone(env, db, SUN, "N02"));
    mode = "throw"; failing = 2; pushes = 0;
    const r = await atTime("2027-01-02T15:00:00Z", () => act(env, { kind: "message", text: "Test.", to: ["booked"], route: "North" }));
    a.ok(r.ok, JSON.stringify(r));
    a.eq(pushes, 0, "first try failed");
    a.ok(db._one("SELECT k FROM settings WHERE k LIKE 'pr|%'"), "on the push-again list");
    for (const t of ["15:01:00", "15:02:00", "15:03:00"]) await atTime("2027-01-02T" + t + "Z", () => tick(env));
    a.eq(pushes, 1, "pushed again once");
    mode = "503";
  });

  s.test("Your bus tonight, push service not answering: arrives, once", async (a) => {
    const { db, env, ep } = await vigil();
    mode = "throw"; failing = 2; pushes = 0;
    await atTime("2027-01-29T18:00:30Z", () => tick(env));
    a.eq(pushes, 0, "first minute failed");
    for (const t of ["18:01:30", "18:02:30", "18:03:30"]) await atTime("2027-01-29T" + t + "Z", () => tick(env));
    a.eq(pushes, 1, "arrived once");
    a.eq(last(db, ep), "morn|" + D + "|North");
    mode = "503";
  });

  s.test("A newer line on a phone already waiting: its own 30 minutes", async (a) => {
    const { db, env } = await fresh();
    await atTime("2027-01-02T12:00:00Z", () => phone(env, db, SUN, "N02"));
    const id = db._one("SELECT id FROM push_subs WHERE endpoint=?", "https://push.example/dev1").id;
    const old = Date.parse("2027-01-02T12:00:00Z");
    await db.prepare("INSERT INTO settings (k, v) VALUES (?, ?)").bind("pr|" + id, JSON.stringify({ at: old, first: old, tag: "" })).run();
    await db.prepare("UPDATE push_subs SET last=? WHERE id=?").bind("newline", id).run();
    await atTime("2027-01-02T12:29:00Z", () => W.pushLater(env, { id }, "newline"));
    const it = JSON.parse(db._one("SELECT v FROM settings WHERE k=?", "pr|" + id).v);
    a.eq(it.first, Date.parse("2027-01-02T12:29:00Z"), "clock restarted");
    a.eq(it.tag, "newline");
  });

  s.test("A push that failed this minute is not pushed again in the same minute", async (a) => {
    const { db, env } = await fresh();
    await atTime("2027-01-02T12:00:00Z", () => phone(env, db, SUN, "N02"));
    const id = db._one("SELECT id FROM push_subs WHERE endpoint=?", "https://push.example/dev1").id;
    const t = Date.parse("2027-01-02T15:00:00Z");
    await db.prepare("INSERT INTO settings (k, v) VALUES (?, ?)").bind("pr|" + id, JSON.stringify({ at: t, first: t, tag: "" })).run();
    pushes = 0;
    await atTime("2027-01-02T15:00:20Z", () => W.pushAgain(env));
    a.eq(pushes, 0, "waits");
    await atTime("2027-01-02T15:01:00Z", () => W.pushAgain(env));
    a.eq(pushes, 1, "next minute");
  });

  return s;
}
