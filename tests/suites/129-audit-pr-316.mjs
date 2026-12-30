/* AUDIT OF PR 316. 30 December 2026. server w2.212.0. Asim: "Do all".
   The push-again list tries the longest-waiting phone first and sends a
   failed try to the back; an event's phone whose "Your bus tonight" push is
   failing still gets "New time at". */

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
  const s = new Suite("audit PR 316: longest waiting first, New time while tonight line fails");
  installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());
  const post = (env, body) => W.default.fetch(new Request("https://worker.test/", { method: "POST",
    body: JSON.stringify(Object.assign({ token: "minibusapp" }, body)) }), env, {}).then(J);
  const coord = (env, body) => post(env, Object.assign({ action: "coord", who: "Bro Asim", pin: PIN }, body));
  let n = 0;
  const act = (env, a) => coord(env, { op: "act", act: Object.assign({ id: "a129-" + (++n) }, a) });
  const tick = (env) => W.default.scheduled({}, env, { waitUntil() {} });

  /* Phones whose push service fails while named in down; every try noted. */
  const down = new Set();
  let order = [];
  const inner = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith("https://push.example/p129-")) {
      order.push(u.slice(-1));
      if (down.has(u.slice(-1))) return new Response("", { status: 503 });
      return new Response("", { status: 201 });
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
  async function sub(db, name) {
    await db.prepare("INSERT INTO push_subs (endpoint, role, ref, made) VALUES (?,'passenger',?,?)")
      .bind("https://push.example/p129-" + name, "p129-" + name, Date.now()).run();
    return db._one("SELECT id FROM push_subs WHERE endpoint=?", "https://push.example/p129-" + name).id;
  }

  s.test("Push-again list: a phone not yet tried goes before one that just failed", async (a) => {
    const { db, env } = await fresh();
    const A = await sub(db, "A"), B = await sub(db, "B");
    const t = Date.parse("2027-01-02T15:00:00Z");
    await db.prepare("INSERT INTO settings (k, v) VALUES (?, ?)").bind("pr|" + A, JSON.stringify({ at: t, first: t, tag: "", tried: t + 70000 })).run();
    await db.prepare("INSERT INTO settings (k, v) VALUES (?, ?)").bind("pr|" + B, JSON.stringify({ at: t + 1000, first: t + 1000, tag: "" })).run();
    down.clear(); down.add("A"); down.add("B"); order = [];
    await atTime("2027-01-02T15:02:00Z", () => W.pushAgain(env));
    a.eq(order[0], "B", "B, never tried, first");
    const itB = JSON.parse(db._one("SELECT v FROM settings WHERE k=?", "pr|" + B).v);
    a.eq(itB.tried, Date.parse("2027-01-02T15:02:00Z"), "failed try noted");
    a.eq(itB.at, t + 1000, "its own time kept");
    order = [];
    await atTime("2027-01-02T15:03:00Z", () => W.pushAgain(env));
    a.eq(order[0], "A", "A, waiting longest, first next minute");
    down.clear();
  });

  s.test("Event: a phone whose tonight push is failing is not held back from New time at", async (a) => {
    const { db, env } = await fresh();
    const sv = await atTime("2027-01-02T12:00:00Z", () => act(env, { kind: "special", op: "save", name: "Vigil", date: D, church: "22:00", ends: "01:00", close: "18:00" }));
    a.ok(sv.ok, JSON.stringify(sv));
    await W.loadSpecials(env);
    const r = await atTime("2027-01-04T12:00:00Z", () => post(env, { action: "booking", booking: { ref: "p129-C", phone: "07700 900129", date: D, stopId: "N02", seats: 1 } }));
    a.ok(r.ok, JSON.stringify(r));
    const pid = await W.passengerId(env, W.normalisePhone("07700 900129"));
    await db.prepare("INSERT INTO push_subs (endpoint, role, ref, pid, made) VALUES (?,'passenger','p129-C',?,?)")
      .bind("https://push.example/p129-C", pid, Date.now()).run();
    const C = db._one("SELECT id FROM push_subs WHERE endpoint=?", "https://push.example/p129-C").id;
    down.clear(); down.add("C");
    await atTime("2027-01-29T18:00:30Z", () => tick(env));
    a.ok(db._one("SELECT k FROM settings WHERE k=?", "sptonight|" + D), "tonight line has gone");
    const sC = db._one("SELECT * FROM push_subs WHERE id=?", C);
    a.ok(db._one("SELECT k FROM settings WHERE k=?", "pr|" + C), "C's push failing");
    a.eq(await atTime("2027-01-29T18:01:00Z", () => W.tonightOwed(env, D, "North", sC)), false, "New time at not held back");
    await db.prepare("DELETE FROM settings WHERE k=?").bind("pr|" + C).run();
    a.eq(await atTime("2027-01-29T18:01:00Z", () => W.tonightOwed(env, D, "North", sC)), true, "owed and not failing: held back as before");
    down.clear();
  });

  return s;
}
