/* AUDIT OF PRs 321 TO 323 AND OF PR 1 TO 323. 31 December 2026.
   server w2.218.0, pages v1.290.0. Asim: "Go. All".

   1. A special's edit names what changed, whatever it is (the old record
      was overwritten before it was compared, so only driver changes were
      named).
   2. A coordinator put on or taken off as a driver hears the Change by too
      when anything else changed in the same save.
   3. A Saturday (or Wednesday) event whose bookings close at 18:00: its
      "Your bus tonight" first, the Sunday line 5 minutes later, each read
      as itself, each phone woken once per line. */

import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const PIN = "1234";

export default async function (root) {
  const s = new Suite("audit PRs 321-323: what changed, Sunday line after an event's");
  const G = installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());
  const post = (env, body) => W.default.fetch(new Request("https://worker.test/", { method: "POST",
    body: JSON.stringify(Object.assign({ token: "minibusapp" }, body)) }), env, {}).then(J);
  const coord = (env, body) => post(env, Object.assign({ action: "coord", who: "Bro Asim", pin: PIN }, body));
  let n = 0;
  const act = (env, a) => coord(env, { op: "act", act: Object.assign({ id: "q132-act-" + (++n) }, a) });
  const tick = (env) => W.default.scheduled({}, env, { waitUntil() {} });

  async function fresh(sun, sp, extra) {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, sun, { north: "Bro Moses", south: "Bro Adebola" });
    for (const [who, role] of [["Bro Asim", "Coordinator"], ["Pst Kehinde", "Minister in Charge"], ["Bro Calvin", "Assistant Coordinator"], ["Bro Tunde", "Driver"], ["Bro Moses", "Driver"], ["Bro Adebola", "Driver"]]) {
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,'North',1,1,?)")
        .bind(who, role, await W.pinHashOf(env, who, PIN)).run();
    }
    await W.cachePut(env, "auth_rules", { roles: ["coordinator", "minister in charge", "assistant coordinator"], sameHandBothWays: true }).run();
    await W.loadSpecials(env);
    const r = await act(env, Object.assign({ kind: "special", op: "save", name: "Tarry night", date: sp, church: "21:00",
                                             closeDate: sp, close: "18:00", ends: "01:00", north: "Bro Moses", south: "Pst Kehinde" }, extra || {}));
    const spRec = ((await coord(env, { op: "load" })).specials || []).find((x) => x.date === sp);
    if (!spRec) throw new Error("not saved: " + JSON.stringify(r).slice(0, 300));
    return { db, env, r, sp: spRec };
  }
  const mails = (db) => db._rows("SELECT body FROM coord_actions WHERE kind='mail' ORDER BY rowid").map((r) => JSON.parse(r.body));

  s.test("an edit that is not a driver change names what changed", async (a) => {
    await atTime("2027-01-04T12:00:00Z", async () => {
      const { db, env, sp } = await fresh("2027-01-10", "2027-01-09");
      const base = { kind: "special", op: "save", sid: sp.id, name: sp.name, date: sp.date, church: sp.church, closeDate: sp.closeDate, close: sp.close, north: sp.north, south: sp.south };
      const e = await act(env, Object.assign({}, base, { ends: "02:00", check: true }));
      a.ok(e.ok, JSON.stringify(e).slice(0, 300));
      a.eq(e.action && e.action.words, "Tarry night, Sat 9 Jan: service ends 02:00, vehicle check needed.");
      const t = await act(env, Object.assign({}, base, { church: "21:30", ends: "02:00", check: true }));
      a.eq(t.action && t.action.words, "Tarry night, Sat 9 Jan: at Church 21:30.");
      const nm = await act(env, Object.assign({}, base, { name: "Tarry", church: "21:30", ends: "02:00", check: true }));
      a.eq(nm.action && nm.action.words, "Tarry night, Sat 9 Jan: renamed Tarry.");
    });
  });

  s.test("a coordinator taken off hears the Change by too when more than the drivers changed", async (a) => {
    await atTime("2027-01-04T12:00:00Z", async () => {
      const { db, env, sp } = await fresh("2027-01-10", "2027-01-09");
      const base = { kind: "special", op: "save", sid: sp.id, name: sp.name, date: sp.date, church: sp.church, closeDate: sp.closeDate, close: sp.close, north: sp.north, ends: "01:00" };
      const n0 = mails(db).length;
      const one = await act(env, Object.assign({}, base, { south: "Bro Tunde" }));
      a.ok(one.ok, JSON.stringify(one).slice(0, 200));
      const m1 = mails(db).slice(n0).filter((x) => /^Change by/.test(x.title));
      a.ok(m1.length && m1.every((x) => x.names.indexOf("Pst Kehinde") === -1), "driver only: no Change by to Pst Kehinde " + JSON.stringify(m1));
      const n1 = mails(db).length;
      const two = await act(env, Object.assign({}, base, { south: "Pst Kehinde", church: "21:30" }));
      a.ok(two.ok, JSON.stringify(two).slice(0, 200));
      const m2 = mails(db).slice(n1).filter((x) => /^Change by/.test(x.title));
      a.ok(m2.some((x) => x.names.indexOf("Pst Kehinde") !== -1), "time and driver: Pst Kehinde has the Change by " + JSON.stringify(m2));
    });
  });

  async function evening(sun, sp, dayIso) {
    const { db, env } = await fresh(sun, sp);
    const subs = {};
    for (const [ref, ph] of [["P1", "07700 900111"], ["P2", "07700 900112"], ["P3", "07700 900113"]]) {
      const pid = await W.passengerId(env, W.normalisePhone(ph));
      const ep = "https://push.example/" + ref;
      subs[ep] = ref;
      await db.prepare("INSERT INTO push_subs (endpoint, role, ref, pid, made) VALUES (?,'passenger',?,?,?)").bind(ep, ref, pid, Date.now()).run();
    }
    await post(env, { action: "booking", booking: { ref: "P1", phone: "07700 900111", date: sp, stopId: "N03", seats: 1 } });
    await post(env, { action: "booking", booking: { ref: "P1", phone: "07700 900111", date: sun, stopId: "N03", seats: 1 } });
    await post(env, { action: "booking", booking: { ref: "P2", phone: "07700 900112", date: sp, stopId: "S03", seats: 2 } });
    G.calls.splice(0);
    const got = [];
    for (let m = 0; m <= 12; m++) {
      await atTime(dayIso + "T18:" + String(m).padStart(2, "0") + ":01Z", async () => {
        await tick(env);
        for (const c of G.calls.splice(0)) {
          if (!subs[c.url]) continue;
          const w = await W.pushWhat(env, c.url) || {};
          got.push(subs[c.url] + " " + m + " " + w.title);
        }
      });
    }
    return got;
  }

  s.test("Saturday event closing at 18:00: tonight's line, then the Sunday's 5 minutes later, once each", async (a) => {
    let got = [];
    await atTime("2027-01-04T12:00:00Z", async () => {});
    await atTime("2027-01-07T12:00:00Z", async () => { got = await evening("2027-01-10", "2027-01-09", "2027-01-09"); });
    const p1 = got.filter((x) => x.startsWith("P1 ")), p2 = got.filter((x) => x.startsWith("P2 ")), p3 = got.filter((x) => x.startsWith("P3 "));
    a.eq(p1.length, 2, JSON.stringify(got));
    a.ok(/^P1 0 Your bus tonight/.test(p1[0] || ""), JSON.stringify(p1));
    a.ok(/^P1 5 You are booked for Sunday/.test(p1[1] || ""), JSON.stringify(p1));
    a.eq(p2.length, 2, JSON.stringify(got));
    a.ok(/^P2 5 Book your seat\(s\) for Sunday/.test(p2[1] || ""), JSON.stringify(p2));
    a.eq(p3.length, 1, "not booked on the event: the Sunday line at 18:00 " + JSON.stringify(p3));
    a.ok(/^P3 0 Book your seat/.test(p3[0] || ""), JSON.stringify(p3));
  });

  s.test("Wednesday event closing at 18:00: the same", async (a) => {
    let got = [];
    await atTime("2027-01-11T12:00:00Z", async () => { got = await evening("2027-01-17", "2027-01-13", "2027-01-13"); });
    const p2 = got.filter((x) => x.startsWith("P2 "));
    a.eq(p2.length, 2, JSON.stringify(got));
    a.ok(/^P2 0 Your bus tonight/.test(p2[0] || "") && /^P2 5 Book your seat\(s\) for Sunday/.test(p2[1] || ""), JSON.stringify(p2));
  });

  return s;
}
