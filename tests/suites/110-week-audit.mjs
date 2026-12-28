/* THE WEEK AUDIT, 28 December 2026. server w2.180.0.

   Asim: "Do all, the decisions are yours." From a minute-by-minute run of
   the week from the Crossover to Sunday 10 Jan:
   - a special's route with no driver: coordinators told the day before and
     on the day, 12:00;
   - a named driver of a special told "You are driving tonight" when
     bookings close;
   - "Not started yet" on a special night opens that night's page;
   - Sunday with nobody booked on a route: coordinators at 06:00, and the
     driver's 07:00 line says so.
   The clock is fixed in every check. */

import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const SP = "2026-12-31";
const SUN = "2027-01-03";
const PIN = "1234";

export default async function (root) {
  const s = new Suite("the week audit: special drivers, nobody booked, the night's page");
  const G = installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());
  const post = (env, body) => W.default.fetch(new Request("https://worker.test/", { method: "POST",
    body: JSON.stringify(Object.assign({ token: "minibusapp" }, body)) }), env, {}).then(J);
  let n = 0;

  async function fresh(named) {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await atTime("2026-12-28T10:00:00Z", async () => {
      await seedSunday(db, SUN);
      for (const [who, role] of [["Bro Asim", "Coordinator"], ["Bro Calvin", "Coordinator"], ["Bro Moses", "Driver"], ["Bro Tunde", "Driver"]]) {
        await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,'North',1,1,?)")
          .bind(who, role, await W.pinHashOf(env, who, PIN)).run();
      }
      await W.cachePut(env, "auth_rules", { roles: ["coordinator"], sameHandBothWays: true }).run();
      await W.loadSpecials(env);
      for (const who of ["Bro Moses", "Bro Tunde"]) {
        await db.prepare("INSERT INTO push_subs (endpoint, role, driver, made, app) VALUES (?, 'driver', ?, ?, 'driver')")
          .bind("https://push.example/d/" + who, who, Date.now()).run();
      }
      await db.prepare("INSERT INTO push_subs (endpoint, role, driver, made, app) VALUES (?, 'driver', ?, ?, 'coord')")
        .bind("https://push.example/c/calvin", "Bro Calvin", Date.now()).run();
      const coord = (b) => post(env, Object.assign({ action: "coord", who: "Bro Asim", pin: PIN }, b));
      const sp = (await coord({ op: "load" })).specials[0];
      if (named) {
        await coord({ op: "act", act: { id: "week-act-" + (++n), kind: "special", op: "save", sid: sp.id, name: sp.name, date: sp.date,
          church: sp.church, closeDate: sp.closeDate, close: sp.close, north: "Bro Moses", south: "Bro Tunde" } });
      }
      await db.prepare("INSERT INTO push_subs (endpoint, role, ref, made) VALUES ('https://push.example/p1', 'passenger', 'dev1', ?)").bind(Date.now()).run();
      await post(env, { action: "booking", booking: { ref: "dev1", phone: "07700 900111", date: SP, stopId: "N03", seats: 2 } });
    });
    return { db, env };
  }
  const tick = async (env) => { G.calls.length = 0; await W.default.scheduled({}, env, { waitUntil() {} }); return G.calls.map((c) => c.url); };
  const said = async (env, ep) => W.pushWhat(env, ep);

  s.test("no driver named: coordinators told at 12:00 the day before and on the day, once each", async (a) => {
    const { env } = await fresh(false);
    await atTime("2026-12-30T11:59:30Z", async () => { a.ok(!(await tick(env)).includes("https://push.example/c/calvin"), "not before 12:00"); });
    await atTime("2026-12-30T12:00:30Z", async () => {
      a.ok((await tick(env)).includes("https://push.example/c/calvin"), "the day before");
      const w = await said(env, "https://push.example/c/calvin");
      a.ok(/^Crossover: (North|South) needs a driver$/.test(w.title), w.title);
      a.eq(w.body, "Thu 31 Dec.");
      a.ok(/#open:special\//.test(w.url), w.url);
    });
    await atTime("2026-12-30T12:05:30Z", async () => { a.ok(!(await tick(env)).includes("https://push.example/c/calvin"), "once"); });
    await atTime("2026-12-31T12:00:30Z", async () => { a.ok((await tick(env)).includes("https://push.example/c/calvin"), "on the day"); });
  });

  s.test("named drivers: not told they need a driver; each told once at close, You are driving tonight", async (a) => {
    const { env } = await fresh(true);
    await atTime("2026-12-30T12:00:30Z", async () => { a.ok(!(await tick(env)).includes("https://push.example/c/calvin"), "nobody needed"); });
    await atTime("2026-12-31T17:59:30Z", async () => { a.ok(!(await tick(env)).includes("https://push.example/d/Bro Moses"), "not before close"); });
    await atTime("2026-12-31T18:00:30Z", async () => {
      const got = await tick(env);
      a.ok(got.includes("https://push.example/d/Bro Moses") && got.includes("https://push.example/d/Bro Tunde"), JSON.stringify(got));
      const m = await said(env, "https://push.example/d/Bro Moses");
      a.eq(m.title, "You are driving tonight");
      a.ok(/^North\. Depart \d\d:\d\d\. 2 booked\.$/.test(m.body), m.body);
      const t = await said(env, "https://push.example/d/Bro Tunde");
      a.ok(/^South\. Depart \d\d:\d\d\. Nobody booked\.$/.test(t.body), t.body);
    });
    await atTime("2026-12-31T18:10:30Z", async () => { a.ok(!(await tick(env)).includes("https://push.example/d/Bro Moses"), "once"); });
  });

  s.test("Not started yet on the night opens that night's page", async (a) => {
    const { env } = await fresh(true);
    await atTime("2026-12-31T20:45:30Z", async () => {
      await tick(env);
      const w = await said(env, "https://push.example/c/calvin");
      a.ok(/Not started yet/.test(w.title), w.title);
      a.ok(/#open:special\/sp/.test(w.url), w.url);
    });
  });

  s.test("Sunday, nobody booked on a route: coordinators at 06:00, driver's 07:00 line says so", async (a) => {
    const { env, db } = await fresh(false);
    await atTime("2027-01-03T06:00:30Z", async () => {
      a.ok((await tick(env)).includes("https://push.example/c/calvin"));
      const w = await said(env, "https://push.example/c/calvin");
      a.ok(/^(North|South): nobody booked$/.test(w.title), w.title);
    });
    await db.prepare("UPDATE rota SET north='Bro Moses' WHERE sunday=?").bind(SUN).run();
    await db.prepare("UPDATE push_subs SET last='' WHERE driver='Bro Moses'").run();
    await atTime("2027-01-03T07:00:30Z", async () => {
      await tick(env);
      const m = await said(env, "https://push.example/d/Bro Moses");
      a.eq(m.title, "You are driving today");
      a.has(m.body, "North. Nobody booked.");
    });
  });

  /* Final audit, 28 Dec 2026 (w2.181.0, Asim: "all"). */
  const titles = async (env) => ((await W.cacheGet(env, "calert_log")) || []).map((x) => x.title);

  s.test("special, nobody booked on a route: coordinators told once at close, opens the night's page", async (a) => {
    const { env } = await fresh(true);
    await atTime("2026-12-31T18:00:30Z", async () => { await tick(env); });
    await atTime("2026-12-31T18:05:30Z", async () => { await tick(env); });
    const t = await titles(env);
    a.eq(t.filter((x) => x === "South: nobody booked").length, 1, JSON.stringify(t));
    a.ok(!t.includes("North: nobody booked"), "North has 2 booked");
    const log = (await W.cacheGet(env, "calert_log")) || [];
    const e = log.find((x) => x.title === "South: nobody booked");
    a.eq(e.body, "Crossover, Thu 31 Dec.");
    a.ok(/^special\//.test(e.go), e.go);
  });

  s.test("no Not started yet for a route nobody booked; still for a booked route", async (a) => {
    const { env } = await fresh(true);
    await atTime("2026-12-31T20:45:30Z", async () => { await tick(env); });
    const t = await titles(env);
    a.ok(t.includes("North: Not started yet"), JSON.stringify(t));
    a.ok(!t.includes("South: Not started yet"), JSON.stringify(t));
  });

  s.test("Sunday, nobody booked: no Not started yet after departure", async (a) => {
    const { env } = await fresh(false);
    for (const at of ["2027-01-03T10:00:30Z", "2027-01-03T10:10:30Z"]) await atTime(at, async () => { await tick(env); });
    const t = await titles(env);
    a.ok(!t.some((x) => /Not started yet/.test(x)), JSON.stringify(t));
  });

  return s;
}
