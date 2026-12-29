/* A SPECIAL'S DEPART TIME. 29 December 2026. pages v1.283.0 · server w2.209.0.

   Asim: "the driver should know when to depart from Church" (Crossover
   button on the Driver App hub showed no time; "All"). The night is planned
   from its booked stops when bookings close, as a Sunday at 06:00; the hub
   button, the duty card, "You are driving tonight" and the night's list all
   carry the planned Depart; the check time only when Vehicle check needed
   is ticked; a journey departs Church at its agreed time. The clock is
   fixed in every check. */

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
  const s = new Suite("a special's depart time, planned from bookings");
  installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());

  async function fresh() {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, SUN, { north: "Bro Moses", south: "Bro Tunde" });
    await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,?,1,1,?)")
      .bind("Bro Asim", "Coordinator", "North", await W.pinHashOf(env, "Bro Asim", PIN)).run();
    for (const who of ["Bro Moses", "Bro Tunde"]) {
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,'Driver','North',2,1,?)")
        .bind(who, await W.pinHashOf(env, who, "4321")).run();
      await db.prepare("INSERT INTO push_subs (endpoint, role, driver, made, app) VALUES (?, 'driver', ?, ?, 'driver')")
        .bind("https://push.example/d/" + who, who, Date.now()).run();
    }
    await W.cachePut(env, "auth_rules", { roles: ["coordinator"], sameHandBothWays: true }).run();
    return { db, env };
  }
  const post = (env, body) => W.default.fetch(new Request("https://worker.test/", { method: "POST",
    body: JSON.stringify(Object.assign({ token: "minibusapp" }, body)) }), env, {}).then(J);
  const coord = (env, body) => post(env, Object.assign({ action: "coord", who: "Bro Asim", pin: PIN }, body));
  let n = 0;
  const act = (env, a) => coord(env, { op: "act", act: Object.assign({ id: "a209-" + (++n) }, a) });
  const book = (env, ref, phone, b) => post(env, { action: "booking", booking: Object.assign({ ref, phone }, b) });
  const box = async (env, who) => ((await W.cacheGet(env, W.coordBoxKey("https://push.example/d/" + who))) || []);
  const tick = (env) => W.default.scheduled({}, env, { waitUntil() {} });
  const sp = () => W.specialList().find((x) => x.key === SP);
  const depOf = async (env, plan) => ((await W.nightStops(env, sp(), plan ? undefined : { noPlan: true }))
    .find((x) => x.route === "North" && x.depart) || {}).time;
  const mins = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));

  async function night(extra) {
    let env, db;
    await atTime("2026-12-28T13:00:00Z", async () => {
      ({ db, env } = await fresh());
      await W.loadSpecials(env);
      const x = (await coord(env, { op: "load" })).specials[0];
      await act(env, Object.assign({ kind: "special", op: "save", sid: x.id, name: x.name, date: x.date, church: x.church,
                                     closeDate: x.closeDate, close: x.close, north: "Bro Moses", south: "Bro Tunde" }, extra || {}));
      /* Only the last North stop booked: the bus can leave Church later. */
      await book(env, "dev1", "07700 900111", { date: SP, stopId: "N08", seats: 1 });
    });
    return { env, db };
  }
  /* What ?rota=1 carries to the Driver App. */
  const specialsOf = (env) => W.specialsForDriversBuses(env, W.specialsForDrivers());

  s.test("Before close: the hub button's Depart is the night's own time; no check time when unticked", async (a) => {
    const { env } = await night();
    await atTime("2026-12-30T10:00:00Z", async () => {
      const x = (await specialsOf(env)).find((y) => y.date === SP);
      a.ok(x, "listed");
      a.eq(x.northDep, await depOf(env, false), "the timetable moved to the night");
      a.eq(x.northCheck, "", "Vehicle check needed unticked: no check time");
    });
  });

  s.test("Vehicle check needed ticked: the check time too", async (a) => {
    const { env } = await night({ check: true });
    await atTime("2026-12-30T10:00:00Z", async () => {
      const x = (await specialsOf(env)).find((y) => y.date === SP);
      a.ok(x.check, "ticked");
      a.ok(/^\d\d:\d\d$/.test(x.northCheck) && mins(x.northCheck) < mins(x.northDep), x.northCheck + " before " + x.northDep);
    });
  });

  s.test("At close: planned from booked stops; driver's line, hub, list and duty card all carry it", async (a) => {
    const { env } = await night();
    let tt = "", dep = "";
    await atTime("2026-12-31T18:00:30Z", async () => {
      await tick(env);
      tt = await depOf(env, false); dep = await depOf(env, true);
    });
    a.ok(mins(dep) > mins(tt), "leaves Church later with only the last stop booked: " + tt + " -> " + dep);
    const line = (await box(env, "Bro Moses")).find((x) => /You are driving tonight/.test(x.title));
    a.ok(line && line.body.indexOf("Depart " + dep + ".") !== -1, JSON.stringify(line));
    await atTime("2026-12-31T18:05:00Z", async () => {
      const x = (await specialsOf(env)).find((y) => y.date === SP);
      a.eq(x.northDep, dep, "hub button");
      const l = await post(env, { action: "specialpeople", who: { driver: "Bro Moses", pin: "4321", date: SP } });
      a.eq(l.leave, dep, "the night's list");
      a.eq(x.northCheck, "", "no check time when unticked");
    });
  });

  s.test("Church time changed after close: the plan moves with it", async (a) => {
    const { env } = await night();
    let dep = "";
    await atTime("2026-12-31T18:00:30Z", async () => { await tick(env); dep = await depOf(env, true); });
    await atTime("2026-12-31T19:00:00Z", async () => {
      const x = (await coord(env, { op: "load" })).specials.find((y) => y.date === SP);
      await act(env, { kind: "special", op: "save", sid: x.id, name: x.name, date: x.date, church: "21:45",
                       closeDate: x.closeDate, close: x.close, north: "Bro Moses", south: "Bro Tunde" });
      a.eq(mins(await depOf(env, true)), mins(dep) + 20, "20 minutes later");
    });
  });

  s.test("A journey: Depart Church at its agreed time; nothing planned", async (a) => {
    let env;
    await atTime("2026-12-28T13:00:00Z", async () => {
      ({ env } = await fresh());
      await W.loadSpecials(env);
      const x = (await coord(env, { op: "load" })).specials[0];
      await act(env, { kind: "special", op: "save", sid: x.id, name: "Festival", date: x.date, church: "09:00", spKind: "journey",
                       closeDate: "2026-12-30", close: "18:00", north: "Bro Moses", south: "", check: true });
    });
    await atTime("2026-12-30T10:00:00Z", async () => {
      const x = (await specialsOf(env)).find((y) => y.date === SP);
      a.eq(x.northDep, "09:00");
      a.ok(/^\d\d:\d\d$/.test(x.northCheck) && mins(x.northCheck) < mins("09:00"), "ticked: " + x.northCheck);
    });
    await atTime("2026-12-31T07:00:00Z", async () => {
      await tick(env);
      a.eq(((await W.dayPlanDay(env, SP)) || {}).North, undefined, "no plan for a journey");
    });
  });

  s.test("Driver App: the hub button carries Depart; Check only when ticked; a card with no check reads Depart", async (a) => {
    const fs = await import("node:fs");
    const page = fs.readFileSync(join(root, "index.html"), "utf8");
    a.ok(/spb\.innerHTML = esc\(mySp\.name[^\n]*spTimesHtml\(mySp\)/.test(page), "button");
    a.ok(/var ck = sp\.check \? \(sp\[pre\+"Check"\]/.test(page), "check only when ticked");
    a.ok(/d\.depart \? "Depart "\+esc\(d\.depart\)/.test(page), "card");
  });

  return s;
}
