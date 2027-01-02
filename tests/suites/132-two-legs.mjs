/* TWO LEGS EVERY SUNDAY. 1 January 2027. server w2.231.0, sheet v1.176.0;
   each leg its own bus, server w2.232.0 · pages v1.303.0.

   Asim: South is over 16 every week, so it runs as two legs every Sunday:
   Church, first leg, Church, second leg, Church. On the Bus Stops tab a
   second Arrival row (Church, the time the bus is back between the legs)
   marks the break; the sheet sends it as kind "break". At 06:01 Trip 1 is
   the first leg's stops and Trip 2 the second's, whatever is booked, on the
   tab's own times, and nobody is told of a "second trip". */

import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday, seedBookings } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";
import { loadCodeGs, call } from "../lib/codegs.mjs";
import { tab } from "../lib/tabs.mjs";

const KEY = "2026-11-22";
const T = (hhmm) => KEY + "T" + hhmm + ":00Z";          /* London is UTC in November */
const PH = "07700900222";

export default async function (root) {
  const s = new Suite("two legs every Sunday");
  const G = installGlobals();
  const { mod: W } = await loadWorker(root);

  /* South: leg 1 Sedley, Breck, Parton; Church at 10:16; leg 2 Dewsbury,
     Vicar; Church 10:55. Hannan and Halsbury taken off. */
  const SOUTH = [
    ["S00", "09:45", "Church", "depart", 0],
    ["S03", "09:54", "Sedley St", "pickup", 1],
    ["S04", "09:57", "Breck Rd", "pickup", 2],
    ["S05", "10:03", "Parton St", "pickup", 3],
    ["SB", "10:16", "Church", "break", 4],
    ["S01", "10:30", "Dewsbury Rd", "pickup", 5],
    ["S02", "10:34", "Vicar Rd", "pickup", 6],
    ["S08", "10:55", "Church", "arrival", 7]
  ];
  async function fresh(book) {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, KEY);
    await db.prepare("DELETE FROM stops WHERE route='South'").run();
    for (const r of SOUTH) {
      await db.prepare("INSERT INTO stops (stop_id, route, time, stop, postcode, place, kind, seq, lat, lng) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .bind(r[0], "South", r[1], r[2], "", "", r[3], r[4], 53.42, -2.95).run();
    }
    await db.prepare("INSERT INTO settings (k, v) VALUES (?, ?)").bind("autofix|" + KEY, "{}").run();
    const pid = await W.passengerId(env, PH);
    await db.prepare("INSERT INTO push_subs (endpoint, p256dh, auth, role, ref, pid, made) VALUES (?,?,?,?,?,?,?)")
      .bind("https://push.test/p2", "p", "a", "passenger", "dev2", pid, Date.now()).run();
    await seedBookings(db, KEY, (book || [
      { route: "South", stopId: "S03", seats: 3 }, { route: "South", stopId: "S05", seats: 4 },
      { route: "South", stopId: "S01", seats: 2, pid, device: "dev2" }
    ]));
    return { db, env, pid };
  }
  const ids = (list, rt) => list.filter((x) => x.route === rt && !x.depart && !x.arrival).map((x) => x.id).join(",");
  const box = async (env) => ((await W.cacheGet(env, W.coordBoxKey("https://push.test/p2"))) || []);

  s.test("the break row is never a stop; each pickup knows its leg; the route seats a busload per leg", async (a) => {
    const { env } = await fresh();
    const list = await atTime(T("05:00"), () => W.getStops(env));
    a.hasnt(list.map((x) => x.id).join(","), "SB");
    a.eq(ids(list, "South"), "S03,S04,S05,S01,S02");
    a.eq(list.find((x) => x.id === "S05").fixedLeg, 1);
    a.eq(list.find((x) => x.id === "S01").fixedLeg, 2);
    a.ok(W.hasLegs(list, "South"), "South has two legs");
    a.ok(!W.hasLegs(list, "North"), "North does not");
    const f = await W.seatsFor(env, KEY, "South", W.pickupsAndArrivals(list), await W.getBuses(env), await W.getRotaRow(env, KEY), await W.liveBookings(env, KEY));
    a.eq(f.seats, 28, "NH56 14 seats, twice");
    a.eq(f.legs, 2);
  });

  s.test("at 06:01 Trip 1 is the first leg and Trip 2 the second, well under the seats, on the tab's times", async (a) => {
    const { env } = await fresh();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    const r = (await W.splitDay(env, KEY)).South;
    a.ok(r.fixed, JSON.stringify(r));
    a.eq(r.t1.join(","), "S03,S04,S05");
    a.eq(r.t2.join(","), "S01,S02");
    a.eq(r.b1, 7); a.eq(r.b2, 2);
    a.eq(r.dep, "10:16"); a.eq(r.arr, "10:55");
    a.eq(r.times.S01, "10:30"); a.eq(r.times.S02, "10:34");
    const list = await atTime(T("06:02"), () => W.getStops(env));
    a.eq(ids(list, "South"), "S03,S04,S05", "Trip 1 is the run");
    a.eq(ids(list, "South~2"), "S01,S02");
    a.eq(list.find((x) => x.route === "South" && x.arrival).time, "10:16", "Trip 1 is due back at the break");
    a.eq(list.find((x) => x.id === "S01").time, "10:30", "the tab's time");
  });

  s.test("nobody is told of a second trip, at 06:01 or at 07:00", async (a) => {
    const { env } = await fresh();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    await atTime(T("07:00"), () => W.sweepTripSplit(env));
    await atTime(T("07:05"), () => W.sweepTripSplit(env));
    const m = await box(env);
    a.eq(m.filter((x) => /second trip/i.test(x.title + " " + x.body)).length, 0, JSON.stringify(m));
  });

  s.test("a leg nobody booked is one trip; a booking on it later makes two again before Trip 1 starts", async (a) => {
    const { env, db } = await fresh([{ route: "South", stopId: "S03", seats: 3 }]);
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    let r = (await W.splitDay(env, KEY)).South;
    a.eq(r.none, "fits"); a.ok(r.fixed);
    await seedBookings(db, KEY, [{ route: "South", stopId: "S02", seats: 1 }]);
    await atTime(T("06:30"), () => W.sweepTripSplit(env));
    r = (await W.splitDay(env, KEY)).South;
    a.ok(W.splitOn(r), JSON.stringify(r));
    a.eq(r.t2.join(","), "S01,S02");
  });

  s.test("a route without a break row splits only over its seats, as before", async (a) => {
    const { env } = await fresh();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    const r = (await W.splitDay(env, KEY)).North;
    a.eq(r.none, "fits");
    a.ok(!r.fixed);
  });

  s.test("the sheet: the Arrival between the legs is a break, not an arrival, and pickups below it are in order", async (a) => {
    const rows = SOUTH.map((r) => ({ Route: "South", "Stop ID": r[0], Time: r[1], Stop: r[2], Postcode: "L4 1AA", Active: "YES",
      Type: r[3] === "depart" ? "Depart" : (r[3] === "arrival" || r[3] === "break") ? "Arrival" : "Pickup" }));
    const L = loadCodeGs(root, { tabs: { "Bus Stops": tab("Bus Stops", rows) }, props: {} });
    const ss = L.gas.ss;
    const all = call(L, "readBusStopsFresh", ss);
    const sb = all.find((x) => x.id === "SB");
    a.ok(sb.brk && !sb.arrival, JSON.stringify(sb));
    a.ok(all.find((x) => x.id === "S08").arrival, "the last Arrival is the arrival");
    a.not(call(L, "readBusStops", ss).some((x) => x.id === "SB"), "the break is not a stop");
    const list = call(L, "coordStopsList", ss);
    a.eq(call(L, "stopOrderProblem", list, list.find((x) => x.id === "S01")), "", "a second-leg pickup is in order");
    a.eq(call(L, "stopOrderProblem", list, list.find((x) => x.id === "SB")), "", "the break Arrival is in order");
  });

  /* EACH LEG A BUS ON ITS OWN (w2.232.0, Asim, 1 Jan 2027). */
  const seatsNow = async (env) => W.seatsFor(env, KEY, "South", W.pickupsAndArrivals(await W.getStops(env)),
    await W.getBuses(env), await W.getRotaRow(env, KEY), await W.liveBookings(env, KEY));

  s.test("each leg is counted against the bus on its own", async (a) => {
    const { env } = await fresh();
    const f = await atTime(T("05:00"), () => seatsNow(env));
    a.eq(f.legSeats, 14); a.eq(f.legBooked.join(","), "7,2"); a.eq(f.leg2.join(","), "S01,S02");
    a.eq(f.overBy, 0); a.ok(!W.seatsOver(f));
  });

  s.test("one leg over the bus is over, though the route's total is under twice the seats", async (a) => {
    const { env } = await fresh([{ route: "South", stopId: "S03", seats: 3 }, { route: "South", stopId: "S01", seats: 17 }]);
    const f = await atTime(T("05:00"), () => seatsNow(env));
    a.eq(f.booked, 20); a.eq(f.seats, 28);
    a.eq(f.legBooked.join(","), "3,17"); a.eq(f.overBy, 3);
    a.ok(W.seatsOver(f), "over");
    a.ok(!W.fitsBus(f, 16) && W.fitsBus(f, 17), "fits a bus only when each leg does");
  });

  s.test("at 06:01 coordinators hear once that a leg is over", async (a) => {
    const { env } = await fresh([{ route: "South", stopId: "S03", seats: 3 }, { route: "South", stopId: "S01", seats: 17 }]);
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    await atTime(T("06:05"), () => W.sweepTripSplit(env));
    const al = (await atTime(T("06:06"), () => W.coordAlertsFor(env, "Bro Asim"))).list.filter((x) => /Trip 2 over by 3/.test(x.title));
    a.eq(al.length, 1, JSON.stringify(al));
    a.ok(/Trip 1 3 booked, Trip 2 17 booked/.test(al[0].body), al[0].body);
  });

  s.test("no leg over: nothing said at 06:01", async (a) => {
    const { env } = await fresh();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    const al = (await atTime(T("06:02"), () => W.coordAlertsFor(env, "Bro Asim"))).list.filter((x) => /over by/.test(x.title));
    a.eq(al.length, 0, JSON.stringify(al));
  });

  s.test("Who is booked: the South rota driver's numbers cover both legs after 06:01, and say which stops are leg 2", async (a) => {
    const { env } = await fresh();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    const row = await W.getRotaRow(env, KEY);
    const who = W.rotaDriverFor(row, "South");
    a.ok(who, "a South driver on the rota");
    await env.DB.prepare("DELETE FROM drivers WHERE lower(name)=lower(?)").bind(who).run();
    await env.DB.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,?,1,1,?)")
      .bind(who, "Driver", "South", await W.pinHashOf(env, who, "1357")).run();
    const out = await atTime(T("07:30"), async () => JSON.parse(await (await W.handleStopPeople(env, { driver: who, pin: "1357", route: "South" })).text()));
    a.ok(out.ok, JSON.stringify(out));
    a.ok(out.people.S01 && out.people.S01.length, "a leg 2 stop is listed while Trip 1 runs");
    a.ok(out.people.S03 && out.people.S03.length, "a leg 1 stop too");
    a.eq((out.leg2 || []).join(","), "S01,S02");
  });

  /* AUDIT PR 1-342 (w2.234.0, Asim "Go all", 1 Jan 2027). */
  s.test("both legs booked: the second leg's phones get Your bus today at 07:00 too", async (a) => {
    const { env } = await fresh();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    G.calls.splice(0);
    await atTime(T("07:00"), () => W.wakeMorning(env));
    const hit = G.calls.filter((c) => String(c.url) === "https://push.test/p2");
    a.eq(hit.length, 1, "the leg 2 phone was woken once");
    const w = await atTime(T("07:00"), () => W.pushWhat(env, "https://push.test/p2"));
    a.eq(w.title, "Your bus today at 10:30", JSON.stringify(w));
  });

  s.test("only leg 2 booked: leg 1's stops keep their own times, not the planned leave time", async (a) => {
    const { env } = await fresh([{ route: "South", stopId: "S01", seats: 2 }]);
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    await atTime(T("06:02"), () => W.sweepDayPlan(env));
    const list = await atTime(T("06:03"), () => W.getStops(env));
    a.eq(list.find((x) => x.id === "S03").time, "09:54");
    a.eq(list.find((x) => x.id === "S05").time, "10:03");
  });

  s.test("a leg 1 seat after 07:00 on a one-trip morning: the driver and coordinators hear Two trips once, with the Depart", async (a) => {
    const { env, db } = await fresh([{ route: "South", stopId: "S01", seats: 2 }]);
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    await W.cachePut(env, "morning_done", { key: KEY, at: Date.parse(T("07:00")), phones: 1 }).run();
    await seedBookings(db, KEY, [{ route: "South", stopId: "S03", seats: 2 }]);
    await atTime(T("08:00"), () => W.sweepTripSplit(env));
    await atTime(T("08:01"), () => W.sweepTripSplit(env));
    const al = (await atTime(T("08:02"), () => W.coordAlertsFor(env, "Bro Asim"))).list.filter((x) => x.title === "South: Two trips");
    a.eq(al.length, 1, JSON.stringify(al));
    a.eq(al[0].body, "Trip 2: Dewsbury Rd.");
  });

  /* AUDIT PR 1-343 (w2.235.0, Asim "Yes please", 2 Jan 2027). */
  const spread = async (db) => {
    for (const [id, lat, lng] of [["S00", 53.424, -2.937], ["S08", 53.424, -2.937], ["S05", 53.414, -2.945]])
      await db.prepare("UPDATE stops SET lat=?, lng=? WHERE stop_id=?").bind(lat, lng, id).run();
  };
  s.test("both trips booked: Trip 1 leaves Church worked back from its first booked stop, never before 09:45", async (a) => {
    const { env, db } = await fresh([{ route: "South", stopId: "S05", seats: 3 }, { route: "South", stopId: "S01", seats: 2 }]);
    await spread(db);
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    await atTime(T("06:02"), () => W.sweepDayPlan(env));
    const p = (await W.dayPlanDay(env, KEY)).South;
    a.ok(p && p.dep > "09:45" && p.dep < "10:03", JSON.stringify(p));
    a.ok(p.dep2 >= "10:16", "Trip 2 never before the break: " + p.dep2);
    const dep = (await atTime(T("06:03"), () => W.getStops(env))).find((x) => x.route === "South" && x.depart);
    a.eq(dep.time, p.dep, "the Depart row carries Trip 1's planned time");
    a.eq((await W.splitDay(env, KEY)).South.dep, p.dep2, "Trip 2's leave time on the split");
  });

  s.test("a leg 1 seat after 07:00: the driver hears Leave Church once with both trips; Trip 2 keeps its told time", async (a) => {
    const { env, db } = await fresh([{ route: "South", stopId: "S01", seats: 2 }, { route: "South", stopId: "S02", seats: 1 }]);
    await spread(db);
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    await atTime(T("06:02"), () => W.sweepDayPlan(env));
    const before = (await W.dayPlanDay(env, KEY)).South;
    await atTime(T("07:00"), () => W.wakeMorning(env));
    await atTime(T("07:01"), () => W.sweepDayPlan(env));
    await seedBookings(db, KEY, [{ route: "South", stopId: "S05", seats: 2 }]);
    G.calls.splice(0);
    await atTime(T("08:00"), () => W.sweepTripSplit(env));
    await atTime(T("08:01"), () => W.sweepDayPlan(env));
    await atTime(T("08:02"), () => W.sweepDayPlan(env));
    const p = (await W.dayPlanDay(env, KEY)).South;
    a.ok(p.dep < before.dep, "Trip 1 leaves earlier than the one-trip plan: " + p.dep + " < " + before.dep);
    a.eq((p.times || {}).S01 || "10:30", (before.times || {}).S01 || "10:30", "Dewsbury keeps the time it was told");
    a.eq(p.driverTold.indexOf(p.dep + "/" + p.dep2) === 0, true, p.driverTold);
  });

  s.test("Trip 2 never started: the 15:00 nudge to book reads for next Sunday, not Your bus today", async (a) => {
    const { env, db } = await fresh();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    const go = (ev, at) => W.handleTrip(env, { trip: "t1", route: "South", driver: "Bro Tunde", reg: "NH56 FWP",
      sunday: KEY, events: [{ event: ev, at: Date.parse(T(at)) }] });
    await atTime(T("09:45"), () => go("start", "09:45"));
    await atTime(T("10:16"), () => go("end", "10:16"));
    await db.prepare("UPDATE push_subs SET last=? WHERE endpoint='https://push.test/p2'").bind("book|" + W.keyAddWeeks(KEY, 1)).run();
    const w = await atTime(T("15:00"), () => W.pushWhat(env, "https://push.test/p2"));
    a.ok(/^Book your seat\(s\) for Sunday/.test(w.title), JSON.stringify(w));
  });

  s.test("the same seat before 07:00 says nothing extra: the 07:00 line carries it", async (a) => {
    const { env, db } = await fresh([{ route: "South", stopId: "S01", seats: 2 }]);
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    await seedBookings(db, KEY, [{ route: "South", stopId: "S03", seats: 2 }]);
    await atTime(T("06:30"), () => W.sweepTripSplit(env));
    const al = (await atTime(T("06:31"), () => W.coordAlertsFor(env, "Bro Asim"))).list.filter((x) => x.title === "South: Two trips");
    a.eq(al.length, 0, JSON.stringify(al));
  });

  return s;
}
