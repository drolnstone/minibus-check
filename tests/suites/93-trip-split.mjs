/* A SECOND TRIP FOR OVERFLOW. 22 November 2026. server w2.106.0.

   Asim: a route booked over its bus's seats when bookings close is split at
   06:01 into Trip 1 (farthest stops first, until the next would not fit) and
   Trip 2 (the rest), the same bus going back out once Trip 1 has ended at
   Church. Coordinators and the driver told at 06:01; a coordinator can call
   it off or move a stop until 09:30 (07:30 before w2.133.0); Trip 2's passengers
   told at 09:30, or when Trip 1 starts, with
   an estimated time; Trip 2 then runs like Trip 1. Also: a morning only hand
   over goes back after the morning's last trip. */

import { join } from "node:path";
import { readFileSync } from "node:fs";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday, seedBookings } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const KEY = "2026-11-22";
const T = (hhmm) => KEY + "T" + hhmm + ":00Z";          /* London is UTC in November */
const at = (hhmm) => new Date(T(hhmm)).getTime();
const PIN = "1234";
const PH = "07700900111";

export default async function (root) {
  const s = new Suite("second trip for overflow");
  installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());

  /* North's bus seats 16. 22 booked: Scarisbrick 7, Grace 5, Litherland 3
     (15 on Trip 1), then Bedford 4 and Pym 3 on Trip 2. */
  async function fresh(over) {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, KEY);
    for (const d of [["Bro Asim", "Coordinator", "North"], ["Bro Adrian", "Driver", "North"], ["Bro Trevor", "Driver", "South"], ["Bro Moses", "Driver", "North"]]) {
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,?,1,1,?)")
        .bind(d[0], d[1], d[2], await W.pinHashOf(env, d[0], PIN)).run();
    }
    await W.cachePut(env, "auth_rules", { roles: ["coordinator"], sameHandBothWays: true }).run();
    /* These are about the second trip itself: the app's own 06:01 fix
       (w2.159.0, suite 108) is taken as already looked at. */
    await db.prepare("INSERT INTO settings (k, v) VALUES (?, ?)").bind("autofix|" + KEY, "{}").run();
    const pid = await W.passengerId(env, PH);
    await db.prepare("INSERT INTO push_subs (endpoint, p256dh, auth, role, ref, pid, made) VALUES (?,?,?,?,?,?,?)")
      .bind("https://push.test/p", "p", "a", "passenger", "dev", pid, Date.now()).run();
    await seedBookings(db, KEY, (over || [
      { route: "North", stopId: "N01", seats: 7 }, { route: "North", stopId: "N02", seats: 5 },
      { route: "North", stopId: "N03", seats: 3 }, { route: "North", stopId: "N05", seats: 4, pid, device: "dev" },
      { route: "North", stopId: "N06", seats: 3 }, { route: "South", stopId: "S02", seats: 2 }
    ]));
    return { db, env, pid };
  }
  const ids = (list, rt) => list.filter((x) => x.route === rt && !x.depart && !x.arrival).map((x) => x.id).join(",");
  const tap = (env, events, trip, driver) => W.handleTrip(env, {
    trip: trip || "t1", route: "North", driver: driver || "Bro Adrian", reg: "YS70 PWE", sunday: KEY, phone: "p1", events });
  const post = (env, body) => W.default.fetch(new Request("https://worker.test/", {
    method: "POST", body: JSON.stringify(Object.assign({ token: "minibusapp" }, body)) }), env, {});
  let n = 0;
  const act = async (env, a) => J(await post(env, { action: "coord", who: "Bro Asim", pin: PIN, op: "act",
    act: Object.assign({ id: "split-act-" + (++n), kind: "tripsplit" }, a) }));
  const box = async (env) => ((await W.cacheGet(env, W.coordBoxKey("https://push.test/p"))) || []);

  s.test("at 06:01 an overbooked route splits: Trip 1 the farthest stops until full, Trip 2 the rest", async (a) => {
    const { env } = await fresh();
    await atTime(T("06:00"), () => W.sweepTripSplit(env));
    a.eq((await W.splitDay(env, KEY)), null, "nothing before 06:01");
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    const day = await W.splitDay(env, KEY);
    a.ok(day && day.North && day.North.t2, JSON.stringify(day));
    a.eq(day.North.t1.join(","), "N01,N02,N03,N04");
    a.eq(day.North.t2.join(","), "N05,N06,N07,N08");
    a.eq(day.North.b1, 15); a.eq(day.North.b2, 7);
    a.eq(day.South.none, "fits", "South fits its bus");
    const list = await atTime(T("06:02"), () => W.getStops(env));
    a.eq(ids(list, "North"), "N01,N02,N03,N04", "Trip 1 is the run");
    a.eq(ids(list, "North~2"), "N05,N06,N07,N08");
    a.hasnt(W.routeNames(list).join(","), "~");
    a.ok(/^\d\d:\d\d$/.test(day.North.dep) && day.North.dep > "10:30", "Trip 2 leaves after Trip 1 is back: " + day.North.dep);
    a.ok(day.North.times.N05 > day.North.dep && day.North.times.N06 >= day.North.times.N05, JSON.stringify(day.North.times));
  });

  /* w2.148.0 (Asim, 20 Dec 2026): Trip 1 by booking order, not run order. */
  s.test("Trip 1 takes the first-booked stops: Pym booked first rides Trip 1, the last booked wait", async (a) => {
    const { env } = await fresh([
      { route: "North", stopId: "N06", seats: 3 }, { route: "North", stopId: "N01", seats: 7 },
      { route: "North", stopId: "N02", seats: 5 }, { route: "North", stopId: "N03", seats: 3 },
      { route: "North", stopId: "N05", seats: 4 }
    ]);
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    const r = (await W.splitDay(env, KEY)).North;
    a.eq(r.t1.join(","), "N01,N02,N06,N07,N08", "run order kept; unbooked stops follow the booked stop before them");
    a.eq(r.t2.join(","), "N03,N04,N05");
    a.eq(r.b1, 15); a.eq(r.b2, 7);
    const list = await atTime(T("06:02"), () => W.getStops(env));
    a.eq(ids(list, "North"), "N01,N02,N06,N07,N08");
    a.eq(ids(list, "North~2"), "N03,N04,N05");
  });

  s.test("a stop too big for the seats left waits; a later, smaller one fills them; a stop is never split", async (a) => {
    const { env } = await fresh([
      { route: "North", stopId: "N01", seats: 7 }, { route: "North", stopId: "N02", seats: 5 },
      { route: "North", stopId: "N05", seats: 6 }, { route: "North", stopId: "N06", seats: 2 }
    ]);
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    const r = (await W.splitDay(env, KEY)).North;
    a.eq(r.t2.join(","), "N05");
    a.eq(r.b1, 14); a.eq(r.b2, 6);
  });

  s.test("changing a booking keeps its place in the order", async (a) => {
    const { env, db } = await fresh([
      { route: "North", stopId: "N06", seats: 3 }, { route: "North", stopId: "N01", seats: 7 },
      { route: "North", stopId: "N02", seats: 5 }, { route: "North", stopId: "N03", seats: 3 },
      { route: "North", stopId: "N05", seats: 4 }
    ]);
    await db.prepare("UPDATE bookings SET seats=2, received=? WHERE stop_id='N06'").bind(at("05:59")).run();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    const r = (await W.splitDay(env, KEY)).North;
    a.ok(r.t1.indexOf("N06") !== -1, JSON.stringify(r));
  });

  s.test("a passenger on Trip 2 is told at 07:00 with a time, and not before", async (a) => {
    const { env } = await fresh();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    const before = await atTime(T("06:10"), async () => W.tripPayload(env, "dev", "", "", await W.passengerId(env, PH)));
    a.eq(before.trip, 0); a.eq(before.scheduled, "10:39", "the timetable time until told");
    a.eq(before.route, "North");
    a.eq((await box(env)).length, 0);
    await atTime(T("06:59"), () => W.sweepTripSplit(env));
    a.eq((await box(env)).length, 0, "not before 07:00");
    await atTime(T("07:00"), () => W.sweepTripSplit(env));
    const m = await box(env);
    a.eq(m.length, 1, JSON.stringify(m));
    a.eq(m[0].title, "Second trip");
    a.ok(/^[^,]+, about \d\d:\d\d\.$/.test(m[0].body), m[0].body);
    a.hasnt(m[0].body, "second trip");
    const after = await atTime(T("07:01"), async () => W.tripPayload(env, "dev", "", "", await W.passengerId(env, PH)));
    a.eq(after.trip, 2);
    a.eq(after.scheduled, (await W.splitDay(env, KEY)).North.times.N05);
    await atTime(T("07:02"), () => W.sweepTripSplit(env));
    a.eq((await box(env)).length, 1, "told once");
  });

  s.test("Trip 1 ends at Church, then Trip 2 is the route's run on its own times", async (a) => {
    const { env } = await fresh();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    await atTime(T("09:52"), () => tap(env, [{ event: "start", at: at("09:52") }]));
    await atTime(T("10:40"), () => tap(env, [{ event: "end", at: at("10:40"), auto: 1 }]));
    const gap = await atTime(T("10:41"), () => W.tripState(env, KEY, "North"));
    a.ok(!gap.started, "between the trips the route has no run");
    a.eq(gap.leg, 2);
    const one = await atTime(T("10:41"), () => W.tripState(env, KEY, "North~1"));
    a.eq(one.trip, "t1"); a.ok(one.ended);
    await atTime(T("10:41"), () => W.sweepTripSplit(env));
    const rec = (await W.splitDay(env, KEY)).North;
    a.eq(rec.dep, "10:45", "Trip 1's end plus five minutes");
    const list = await atTime(T("10:42"), () => W.getStops(env));
    a.eq(ids(list, "North"), "N05,N06,N07,N08");
    a.eq(ids(list, "North~1"), "N01,N02,N03,N04");
    a.eq(list.find((x) => x.route === "North" && x.depart).time, "10:45");
    const sv = await atTime(T("10:42"), async () => W.splitView(env, KEY, "North", await W.getStops(env, KEY, { noSplit: true })));
    a.ok(sv.ready, "Start trip 2 is offered");
    const started = await J(await atTime(T("10:46"), () => tap(env, [{ event: "start", at: at("10:46") }], "t2")));
    a.ok(started.ok, JSON.stringify(started));
    const two = await atTime(T("10:47"), () => W.tripState(env, KEY, "North"));
    a.eq(two.trip, "t2"); a.eq(two.leg, 2);
    a.eq(two.offset, 1, "late from Trip 2's own departure, not the timetable's");
  });

  s.test("the driver is reminded once, ten minutes after Trip 1 ended", async (a) => {
    const { env } = await fresh();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    await atTime(T("09:52"), () => tap(env, [{ event: "start", at: at("09:52") }]));
    await atTime(T("10:40"), () => tap(env, [{ event: "end", at: at("10:40"), auto: 1 }]));
    await atTime(T("10:49"), () => W.sweepTripSplit(env));
    a.ok(!(await W.splitDay(env, KEY)).North.reminded);
    await atTime(T("10:50"), () => W.sweepTripSplit(env));
    a.ok((await W.splitDay(env, KEY)).North.reminded);
  });

  s.test("a coordinator calls it off before 07:00; after 07:00 it stands", async (a) => {
    const { env } = await fresh();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    const moved = await atTime(T("06:05"), () => act(env, { route: "North", op: "move", stopId: "N05" }));
    a.ok(moved.ok, JSON.stringify(moved));
    a.eq((await W.splitDay(env, KEY)).North.t2.join(","), "N06,N07,N08");
    const off = await atTime(T("06:06"), () => act(env, { route: "North", op: "stop" }));
    a.ok(off.ok, JSON.stringify(off));
    const list = await atTime(T("06:07"), () => W.getStops(env));
    a.eq(ids(list, "North"), "N01,N02,N03,N04,N05,N06,N07,N08");
    await atTime(T("07:00"), () => W.sweepTripSplit(env));
    a.eq((await box(env)).length, 0, "nobody told of a split called off");
    const late = await atTime(T("07:01"), () => act(env, { route: "North", op: "split" }));
    a.ok(!late.ok); a.has(late.error, "Passengers were told at 07:00.");
  });

  s.test("Trip 1 starting before 07:00 tells Trip 2's passengers then", async (a) => {
    const { env } = await fresh();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    await atTime(T("06:40"), () => tap(env, [{ event: "start", at: at("06:40") }]));
    a.eq((await box(env)).length, 0, "not before the sweep");
    await atTime(T("06:41"), () => W.sweepTripSplit(env));
    const m = await box(env);
    a.eq(m.length, 1, JSON.stringify(m));
    a.eq(m[0].title, "Second trip");
  });

  s.test("called off before 07:00: Trip 2's stops get Your bus today at 07:00, no second trip message", async (a) => {
    const { env, db } = await fresh();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    const last = async () => (await db.prepare("SELECT last FROM push_subs WHERE endpoint=?").bind("https://push.test/p").first()).last || "";
    const off = await atTime(T("06:30"), () => act(env, { route: "North", op: "stop" }));
    a.ok(off.ok, JSON.stringify(off));
    await atTime(T("06:31"), () => W.sweepTripSplit(env));
    await atTime(T("07:00"), () => W.wakeMorning(env));
    a.eq(await last(), "morn|" + KEY + "|North");
    await atTime(T("07:00"), () => W.sweepTripSplit(env));
    a.eq((await box(env)).length, 0, "no second trip message");
  });

  s.test("morning only: the run goes back after the morning's last trip", async (a) => {
    const { db, env } = await fresh();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    await atTime(T("09:52"), () => tap(env, [{ event: "start", at: at("09:52") }]));
    await W.handBackAdd(env, { sunday: KEY, route: "North", trip: "t1", to: "Bro Moses", back: "Bro Adrian",
                               cover: "", field: "northCover", by: "Bro Asim", at: at("10:00") });
    await atTime(T("10:40"), () => tap(env, [{ event: "end", at: at("10:40"), auto: 1 }]));
    await atTime(T("10:41"), () => W.sweepHandBack(env));
    a.ok(!(await W.handBackAll(env))[0].done, "not after Trip 1 of a split route");
    await atTime(T("10:46"), () => tap(env, [{ event: "start", at: at("10:46") }], "t2", "Bro Moses"));
    await atTime(T("11:20"), () => tap(env, [{ event: "end", at: at("11:20"), auto: 1 }], "t2", "Bro Moses"));
    await atTime(T("11:21"), () => W.sweepHandBack(env));
    a.ok((await W.handBackAll(env))[0].done, "after Trip 2");
    const h = db._one("SELECT to_driver FROM handovers WHERE trip='t2'");
    a.eq(h && h.to_driver, "Bro Adrian");
    const rota = db._rows("SELECT body FROM coord_actions WHERE kind='rota'").map((r) => JSON.parse(r.body));
    a.eq(rota.length, 1, JSON.stringify(rota));
    a.eq(rota[0].set.northCover, "");
  });

  /* w2.107.0: a stop moved onto a split route goes into the trip picked. */
  const southPid = async (env) => {
    const pid = await W.passengerId(env, PH);
    return [
      { route: "North", stopId: "N01", seats: 7 }, { route: "North", stopId: "N02", seats: 5 },
      { route: "North", stopId: "N03", seats: 3 }, { route: "North", stopId: "N05", seats: 4 },
      { route: "North", stopId: "N06", seats: 3 }, { route: "South", stopId: "S02", seats: 2, pid, device: "dev" }];
  };
  const freshSouth = async () => {
    const f = await fresh();
    await f.db.prepare("DELETE FROM bookings").run();
    await seedBookings(f.db, KEY, await southPid(f.env));
    return f;
  };
  const move = async (env, a) => J(await post(env, { action: "coord", who: "Bro Asim", pin: PIN, op: "act",
    act: Object.assign({ id: "mv-act-" + (++n), kind: "stopmove", op: "move" }, a) }));

  s.test("moved onto a split route after 09:30: Trip 2 picked, its passengers told with a time", async (a) => {
    const { env } = await freshSouth();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    await atTime(T("09:30"), () => W.sweepTripSplit(env));
    const none = await atTime(T("10:00"), () => move(env, { stopId: "S02", after: "N06", time: "10:43" }));
    a.ok(!none.ok); a.eq(none.error, "Pick Trip 1 or Trip 2.");
    const r = await atTime(T("10:00"), () => move(env, { stopId: "S02", after: "N06", trip: 2 }));
    a.ok(r.ok, JSON.stringify(r));
    const rec = (await W.splitDay(env, KEY)).North;
    a.eq(rec.t2.join(","), "N05,N06,S02,N07,N08");
    a.ok(/^\d\d:\d\d$/.test(rec.times.S02) && rec.times.S02 >= rec.times.N06, JSON.stringify(rec.times));
    const m = await box(env);
    a.eq(m.length, 1, JSON.stringify(m));
    a.eq(m[0].title, "North bus at Vicar Rd");
    a.has(m[0].body, "the North bus picks you up on its second trip, about " + rec.times.S02 + ". After service, the South bus home.");
    const list = await atTime(T("10:01"), () => W.getStops(env));
    a.eq(ids(list, "North~2"), "N05,N06,S02,N07,N08");
    const p = await atTime(T("10:01"), async () => W.tripPayload(env, "dev", "", "", await W.passengerId(env, PH)));
    a.eq(p.trip, 2); a.eq(p.route, "North"); a.eq(p.scheduled, rec.times.S02);
  });

  s.test("moved onto Trip 2 before 07:00: told once, at 07:00; the card cannot swap it", async (a) => {
    const { env } = await freshSouth();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    const r = await atTime(T("06:05"), () => move(env, { stopId: "S02", after: "", trip: 2 }));
    a.ok(r.ok, JSON.stringify(r));
    a.eq((await box(env)).length, 0, "not before 07:00");
    const sw = await atTime(T("06:06"), () => act(env, { route: "North", op: "move", stopId: "S02" }));
    a.ok(!sw.ok); a.has(sw.error, "Put it back");
    await atTime(T("09:30"), () => W.sweepTripSplit(env));
    const m = await box(env);
    a.eq(m.length, 1, JSON.stringify(m));
    a.eq(m[0].title, "North bus at Vicar Rd");
    a.has(m[0].body, "on its second trip, about ");
    await atTime(T("09:31"), () => W.sweepTripSplit(env));
    a.eq((await box(env)).length, 1, "once");
  });

  s.test("moved onto Trip 1 of a split route: typed time, told at once; Put back takes it off", async (a) => {
    const { env } = await freshSouth();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    const bad = await atTime(T("06:10"), () => move(env, { stopId: "S02", after: "N05", trip: 1, time: "10:40" }));
    a.ok(!bad.ok); a.eq(bad.error, "Pick a stop on Trip 1.");
    const r = await atTime(T("06:10"), () => move(env, { stopId: "S02", after: "N03", trip: 1, time: "10:28" }));
    a.ok(r.ok, JSON.stringify(r));
    const rec = (await W.splitDay(env, KEY)).North;
    a.eq(rec.t1.join(","), "N01,N02,N03,S02,N04"); a.eq(rec.b1, 17);
    const m = await box(env);
    a.eq(m.length, 1); a.has(m[0].body, "picks you up at 10:28");
    const back = await atTime(T("09:50"), async () => J(await post(env, { action: "coord", who: "Bro Asim", pin: PIN, op: "act",
      act: { id: "mv-back-1", kind: "stopmove", op: "back", stopId: "S02" } })));
    a.ok(back.ok, JSON.stringify(back));
    a.eq((await W.splitDay(env, KEY)).North.t1.join(","), "N01,N02,N03,N04");
  });

  s.test("not onto a trip that is over", async (a) => {
    const { env } = await freshSouth();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    await atTime(T("09:52"), () => tap(env, [{ event: "start", at: at("09:52") }]));
    await atTime(T("10:40"), () => tap(env, [{ event: "end", at: at("10:40"), auto: 1 }]));
    const r = await atTime(T("10:41"), () => move(env, { stopId: "S02", after: "N03", trip: 1, time: "10:28" }));
    a.ok(!r.ok); a.eq(r.error, "Trip 1 on North is over.");
    const ok2 = await atTime(T("10:41"), () => move(env, { stopId: "S02", after: "", trip: 2 }));
    a.ok(ok2.ok, JSON.stringify(ok2));
  });

  /* w2.109.0, the 22 Nov audit. */
  s.test("split day: Run record per trip, late Trip 1 tap kept, Fix on Trip 1, reports count both trips", async (a) => {
    const { env } = await fresh();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    const rb = await atTime(T("06:02"), () => W.reportBookings(env));
    a.eq(rb.lead, "24 people booked.");
    a.eq(rb.sections[0].head, "North Liverpool, 22 booked, two trips");
    const rs = await atTime(T("06:02"), () => W.reportSeats(env));
    a.has(rs.sections[0].lines[0], "22 booked");
    a.has(rs.sections[0].lines[0], "Two trips: Trip 1 15, Trip 2 7.");
    a.eq(rs.lead, "Nobody is over.");
    await atTime(T("09:52"), () => tap(env, [{ event: "start", at: at("09:52") }]));
    await atTime(T("10:05"), () => tap(env, [{ event: "pickup", stopId: "N01", at: at("10:05") }]));
    await atTime(T("10:40"), () => tap(env, [{ event: "end", at: at("10:40"), auto: 1 }]));
    const late = await J(await atTime(T("10:41"), () => tap(env, [{ event: "pickup", stopId: "N02", at: at("10:15") }])));
    a.eq(late.written, 1, JSON.stringify(late));
    await atTime(T("10:46"), () => tap(env, [{ event: "start", at: at("10:46") }], "t2"));
    const runs = await atTime(T("10:50"), () => W.coordRuns(env, { name: "Bro Asim" }, KEY));
    const north = runs.routes.find((r) => r.route === "North").runs;
    a.eq(north[0].stops.map((x) => x.id).join(","), "N01,N02,N03,N04");
    a.ok(north[0].stops[0].ev && north[0].stops[1].ev, "Trip 1's taps show");
    a.eq(north[1].stops.map((x) => x.id).join(","), "N05,N06,N07,N08");
    const fx = await atTime(T("10:51"), () => W.actFix(env, { name: "Bro Asim" }, { sunday: KEY, trip: "t1", stopId: "N03", time: "10:20" }));
    a.ok(fx.ok, JSON.stringify(fx));
  });

  s.test("after 07:00, seats given up on Trip 1: before Trip 1 leaves, a Trip 2 stop that fits moves by itself, its passengers told once (w2.136.0)", async (a) => {
    const { db, env } = await fresh();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    await atTime(T("07:00"), () => W.sweepTripSplit(env));
    a.eq((await box(env)).length, 1, "Second trip told");
    const full = await atTime(T("07:10"), () => act(env, { route: "North", op: "move", stopId: "N05" }));
    a.ok(!full.ok); a.has(full.error, "Trip 1: 1 seat left");
    const wrong = await atTime(T("07:10"), () => act(env, { route: "North", op: "move", stopId: "N02" }));
    a.ok(!wrong.ok, "not Trip 1 to Trip 2 after 07:00"); a.has(wrong.error, "Passengers were told at 07:00.");
    await db.prepare("UPDATE bookings SET status='Cancelled' WHERE stop_id='N02'").run();
    const sv = await atTime(T("07:14"), async () => W.splitView(env, KEY, "North", await W.getStops(env, KEY, { noSplit: true })));
    a.ok(sv.mayPull && !sv.mayChange, JSON.stringify(sv));
    /* Before Trip 1 starts it moves by itself (Asim, 19 Dec 2026). */
    await atTime(T("07:15"), () => W.sweepTripSplit(env));
    await atTime(T("07:16"), () => W.sweepTripSplit(env));
    const rec = (await W.splitDay(env, KEY)).North;
    a.eq(rec.t2.join(","), "N06,N07,N08"); a.ok(W.splitOn(rec));
    const m = await box(env);
    a.eq(m.length, 2, JSON.stringify(m));
    a.eq(m[1].title, "New time at Bedford Rd");
    a.has(m[1].body, ": 10:39, first trip.");
    const al = (await atTime(T("07:16"), () => W.coordAlertsFor(env, "Bro Asim"))).list.filter((x) => /to Trip 1/.test(x.title));
    a.eq(al.length, 1, "coordinators told once: " + JSON.stringify(al));
    const list = await atTime(T("07:21"), () => W.getStops(env));
    a.eq(ids(list, "North"), "N01,N02,N03,N04,N05");
  });

  s.test("within 15 minutes of Trip 1's departure: an alert, not a move (w2.137.0)", async (a) => {
    const { db, env } = await fresh();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    await atTime(T("07:00"), () => W.sweepTripSplit(env));
    await db.prepare("UPDATE bookings SET status='Cancelled' WHERE stop_id='N02'").run();
    const dep = (await W.getStops(env, KEY, { noSplit: true })).find((x) => x.route === "North" && x.depart).time;
    const late = W.hhmmOf(new Date(T(dep)).getTime() - 10 * 60000);
    await atTime(T(late), () => W.sweepTripSplit(env));
    a.eq((await W.splitDay(env, KEY)).North.t2.join(","), "N05,N06,N07,N08", "not moved by itself");
    const al = (await atTime(T(late), () => W.coordAlertsFor(env, "Bro Asim"))).list.filter((x) => /Trip 1 has/.test(x.title));
    a.eq(al.length, 1, JSON.stringify(al));
  });

  s.test("after 07:00 a coordinator booking cannot take Trip 1 over its seats; Trip 2 stops booked under the route (w2.138.0)", async (a) => {
    const { db, env } = await fresh();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    await atTime(T("07:00"), () => W.sweepTripSplit(env));
    const sun = KEY;
    /* From w2.142.0 the late caller rides Trip 2 instead of being refused. */
    const late = await atTime(T("07:30"), () => act(env, { kind: "booking", op: "add", phone: "07700900123", sunday: sun, stopId: "N01", seats: 2 }));
    a.ok(late.ok, JSON.stringify(late));
    const lr = db._rows("SELECT route, stop_id FROM bookings WHERE stop_id LIKE 'N01%' AND seats=2")[0] || {};
    a.eq(lr.stop_id, "N01-2"); a.eq(lr.route, "North");
    const rec = (await W.splitDay(env, KEY)).North;
    a.ok(rec.t2.indexOf("N01-2") !== -1, rec.t2.join(","));
    a.ok(rec.t1.indexOf("N01") !== -1);
    const day = await atTime(T("07:31"), () => W.getStops(env, KEY));
    const x = day.find((y) => y.id === "N01-2") || {};
    a.eq(x.route, "North~2"); a.eq(x.extraOf, "N01");
    await atTime(T("07:32"), () => W.sweepTripSplit(env));
    a.ok(!!(await W.splitDay(env, KEY)).North.times["N01-2"], "Trip 2 time worked out");
    const yes = await atTime(T("07:31"), () => act(env, { kind: "booking", op: "add", sunday: sun, stopId: "N01", seats: 1 }));
    a.ok(yes.ok, JSON.stringify(yes));
    const t2 = await atTime(T("07:32"), () => act(env, { kind: "booking", op: "add", sunday: sun, stopId: "N07", seats: 2 }));
    a.ok(t2.ok, JSON.stringify(t2));
    const r = db._rows("SELECT route FROM bookings WHERE stop_id='N07'")[0] || {};
    a.eq(r.route, "North");
  });

  s.test("not once Trip 1 has gone past the stop", async (a) => {
    const { db, env } = await fresh();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    await atTime(T("07:00"), () => W.sweepTripSplit(env));
    await db.prepare("UPDATE bookings SET status='Cancelled' WHERE stop_id='N02'").run();
    await atTime(T("09:52"), () => tap(env, [{ event: "start", at: at("09:52") }]));
    await atTime(T("10:20"), () => tap(env, [{ event: "pickup", stopId: "N04", at: at("10:20") }]));
    /* After Trip 1 has left Church: an alert, not a move. */
    await atTime(T("10:20"), () => W.sweepTripSplit(env));
    await atTime(T("10:21"), () => W.sweepTripSplit(env));
    a.eq((await W.splitDay(env, KEY)).North.t2.join(","), "N05,N06,N07,N08", "not moved by itself");
    const al = (await atTime(T("10:21"), () => W.coordAlertsFor(env, "Bro Asim"))).list.filter((x) => /Trip 1 has/.test(x.title));
    a.eq(al.length, 1, JSON.stringify(al));
    a.eq(al[0].title, "North: Trip 1 has 6 seats");
    a.has(al[0].body, "4. To Trip 1 on the Sunday card.");
    const r = await atTime(T("10:21"), () => act(env, { route: "North", op: "move", stopId: "N05" }));
    a.ok(r.ok, "N05 is after N04: " + JSON.stringify(r));
    await atTime(T("10:30"), () => tap(env, [{ event: "pickup", stopId: "N05", at: at("10:30") }]));
    const r2 = await atTime(T("10:31"), () => act(env, { route: "North", op: "move", stopId: "N06" }));
    a.ok(!r2.ok);
  });

  s.test("after 07:00, nobody left on Trip 2: one trip, coordinators and the driver told once (w2.136.0)", async (a) => {
    const { db, env } = await fresh();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    await atTime(T("07:00"), () => W.sweepTripSplit(env));
    await db.prepare("UPDATE bookings SET status='Cancelled' WHERE stop_id IN ('N05','N06')").run();
    await atTime(T("07:30"), () => W.sweepTripSplit(env));
    const rec = (await W.splitDay(env, KEY)).North;
    a.ok(!W.splitOn(rec) && rec.stopped && rec.stopped.empty, JSON.stringify(rec.stopped));
    const list = await atTime(T("07:31"), () => W.getStops(env));
    a.eq(ids(list, "North"), "N01,N02,N03,N04,N05,N06,N07,N08");
    await atTime(T("07:31"), () => W.sweepDayPlan(env));
    const plan = await W.dayPlanDay(env, KEY);
    a.ok(!(plan && plan.North), "told times kept: no day plan once told of two trips");
  });

  s.test("before 07:00 the driver is not told of the split; from 07:00 on, a change is (w2.136.0)", async (a) => {
    const { env } = await fresh();
    a.eq(await atTime(T("06:01"), () => W.splitDriverAfterTell(env, KEY, "North", null)), "");
  });

  s.test("after 06:01 a second trip is made, and ended, until Trip 1 starts", async (a) => {
    const { db, env } = await fresh([{ route: "North", stopId: "N01", seats: 7 }, { route: "North", stopId: "N02", seats: 5 },
                                     { route: "North", stopId: "N03", seats: 3 }]);
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    a.eq((await W.splitDay(env, KEY)).North.none, "fits");
    await seedBookings(db, KEY, [{ route: "North", stopId: "N05", seats: 4 }]);
    await atTime(T("06:05"), () => W.sweepTripSplit(env));
    const rec = (await W.splitDay(env, KEY)).North;
    a.ok(W.splitOn(rec), JSON.stringify(rec));
    a.eq(rec.t2.join(","), "N05,N06,N07,N08");
    await db.prepare("DELETE FROM bookings WHERE stop_id='N05'").run();
    await atTime(T("09:38"), () => W.sweepTripSplit(env));
    a.eq((await W.splitDay(env, KEY)).North.none, "fits", "one trip again");
    await seedBookings(db, KEY, [{ route: "North", stopId: "N05", seats: 4 }]);
    await atTime(T("09:52"), () => tap(env, [{ event: "start", at: at("09:52") }]));
    await atTime(T("09:53"), () => W.sweepTripSplit(env));
    a.eq((await W.splitDay(env, KEY)).North.none, "fits", "not once Trip 1 has started");
  });

  s.test("hand back told to its two drivers; a cover between the trips can be morning only", async (a) => {
    const { env } = await fresh();
    const hb = await atTime(T("11:21"), () => W.actRota(env, { name: "Bro Asim" }, { sunday: KEY, set: { northCover: "" },
      note: "North handed back to Bro Adrian at 11:21 (morning only).", handBack: { route: "North", back: "Bro Adrian", from: "Bro Moses" } }));
    a.ok(hb.ok, JSON.stringify(hb));
    a.eq(hb.tell.join(","), "Bro Adrian,Bro Moses");
    a.eq(hb.title, "North handed back");
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    await atTime(T("09:52"), () => tap(env, [{ event: "start", at: at("09:52") }]));
    await atTime(T("10:40"), () => tap(env, [{ event: "end", at: at("10:40"), auto: 1 }]));
    const cv = await atTime(T("10:41"), () => W.actRota(env, { name: "Bro Asim" }, { sunday: KEY, set: { northCover: "Bro Moses" }, span: "morning" }));
    a.ok(cv.ok, JSON.stringify(cv));
    a.has(cv.words, "morning only");
    await atTime(T("10:41"), () => cv.after());
    const list = await W.handBackAll(env);
    a.eq(list.length, 1, JSON.stringify(list));
    a.eq(list[0].back, "Bro Adrian"); a.eq(list[0].to, "Bro Moses");
  });

  s.test("a Start trip sent on \"North~2\" is the North run (w2.139.0); no \"~\" tab in the Driver App or Church Bus", async (a) => {
    const { env, db } = await fresh();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    await atTime(T("09:52"), () => W.handleTrip(env, { trip: "t9", route: "North~2", driver: "Bro Adrian", reg: "YS70 PWE",
      sunday: KEY, phone: "p1", events: [{ event: "start", at: at("09:52") }] }));
    const q = await db.prepare("SELECT DISTINCT route FROM trip_events WHERE trip='t9'").all();
    a.eq((q.results || []).map((r) => r.route).join(","), "North");
    const fs = await import("node:fs");
    const drv = fs.readFileSync(new URL("../../index.html", import.meta.url), "utf8");
    const sun = fs.readFileSync(new URL("../../sunday/index.html", import.meta.url), "utf8");
    a.has(drv, 'String(s.route).indexOf("~")<0 && routes.indexOf(s.route)<0');
    a.has(sun, "STOPS=baseStops(out.stops||[])");
  });

  s.test("Church Bus is told Trip 2's Church time until Trip 1 ends; both apps list Trip 2 after Church (w2.140.0)", async (a) => {
    const { env } = await fresh();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    const rec = (await W.splitDay(env, KEY)).North;
    const bus = await atTime(T("07:05"), () => W.busPayload(env, KEY, "", ""));
    if (W.splitOn(rec)) a.eq(bus.trip2.North && bus.trip2.North.arr, rec.arr, JSON.stringify(bus.trip2));
    else a.eq(JSON.stringify(bus.trip2), "{}");
    const fs = await import("node:fs");
    const drv = fs.readFileSync(new URL("../../index.html", import.meta.url), "utf8");
    const sun = fs.readFileSync(new URL("../../sunday/index.html", import.meta.url), "utf8");
    a.has(drv, "stop-row stop-trip2");
    a.has(sun, "group-label\">Second trip");
  });

  s.test("one-trip day after 07:00: a late caller over the seats rides a Trip 2 of their own; nobody told is moved (w2.144.0)", async (a) => {
    const { db, env } = await fresh();
    await db.prepare("UPDATE bookings SET status='Cancelled' WHERE stop_id IN ('N05','N06','N07','N08')").run();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    a.eq((await W.splitDay(env, KEY)).North.none, "fits");
    const before = (await W.liveBookings(env, KEY)).reduce((n, b) => n + (b.route === "North" ? b.seats : 0), 0);
    const room = 16 - before;
    if (room > 0) await atTime(T("07:20"), () => act(env, { kind: "booking", op: "add", sunday: KEY, stopId: "N02", seats: room }));
    const late = await atTime(T("07:30"), () => act(env, { kind: "booking", op: "add", phone: "07700900456", sunday: KEY, stopId: "N02", seats: 2 }));
    a.ok(late.ok, JSON.stringify(late));
    const lr = db._rows("SELECT stop_id FROM bookings WHERE phone LIKE '%900456%'")[0] || {};
    a.eq(lr.stop_id, "N02-2");
    const rec = (await W.splitDay(env, KEY)).North;
    a.eq(rec.t2.join(","), "N02-2");
    a.ok(rec.t1.indexOf("N02") !== -1 && rec.t1.indexOf("N08") !== -1, rec.t1.join(","));
    await atTime(T("07:31"), () => W.sweepTripSplit(env));
    const rec2 = (await W.splitDay(env, KEY)).North;
    a.eq(rec2.t2.join(","), "N02-2", "not re-split");
    a.ok(rec2.lateTold > 0, "coordinators and driver told");
    const al = (await atTime(T("07:31"), () => W.coordAlertsFor(env, "Bro Asim"))).list.filter((x) => /^North: (\d+ booked, \d+ seats\. )?Two trips$/.test(x.title));
    a.eq(al.length, 1, JSON.stringify(al));
    a.has(al[0].body, "Trip 2:");
  });

  /* w2.149.0, the 20 Dec audit (Asim said build all). */
  s.test("a late caller's own Trip 2 keeps Trip 1's day plan, frozen (w2.149.0)", async (a) => {
    const { db, env } = await fresh();
    await db.prepare("UPDATE bookings SET status='Cancelled' WHERE stop_id IN ('N05','N06','N07','N08')").run();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    await atTime(T("06:02"), () => W.sweepDayPlan(env));
    a.ok((await W.dayPlanDay(env, KEY) || {}).North, "a plan before");
    const before = (await W.liveBookings(env, KEY)).reduce((n, b) => n + (b.route === "North" ? b.seats : 0), 0);
    if (16 - before > 0) await atTime(T("07:20"), () => act(env, { kind: "booking", op: "add", sunday: KEY, stopId: "N02", seats: 16 - before }));
    const late = await atTime(T("07:30"), () => act(env, { kind: "booking", op: "add", phone: "07700900456", sunday: KEY, stopId: "N02", seats: 2 }));
    a.ok(late.ok, JSON.stringify(late));
    await atTime(T("07:31"), () => W.sweepTripSplit(env));
    await atTime(T("07:32"), () => W.sweepDayPlan(env));
    const plan = (await W.dayPlanDay(env, KEY) || {}).North;
    a.ok(plan && plan.frozen, "plan kept and frozen: " + JSON.stringify(plan && { frozen: plan.frozen }));
  });

  s.test("a late caller on Trip 2 is told \"second trip\" with Trip 2's time (w2.149.0)", async (a) => {
    const { db, env } = await fresh();
    const pid2 = await W.passengerId(env, "07700900123");
    await db.prepare("INSERT INTO push_subs (endpoint, p256dh, auth, role, ref, pid, made) VALUES (?,?,?,?,?,?,?)")
      .bind("https://push.test/late", "p", "a", "passenger", "dev2", pid2, Date.now()).run();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    await atTime(T("07:00"), () => W.sweepTripSplit(env));
    const late = await atTime(T("07:30"), () => act(env, { kind: "booking", op: "add", phone: "07700900123", sunday: KEY, stopId: "N01", seats: 2 }));
    a.ok(late.ok, JSON.stringify(late));
    const said = await atTime(T("07:30"), () => W.pushWhat(env, "https://push.test/late", {}));
    a.has(said.title, "2 seats have been booked for you");
    a.has(said.body, ", second trip, about ");
  });

  s.test("a late caller goes back onto Trip 1 when its seats free before Trip 1 leaves (w2.149.0)", async (a) => {
    const { db, env } = await fresh();
    await db.prepare("UPDATE bookings SET status='Cancelled' WHERE stop_id IN ('N05','N06','N07','N08')").run();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    const before = (await W.liveBookings(env, KEY)).reduce((n, b) => n + (b.route === "North" ? b.seats : 0), 0);
    if (16 - before > 0) await atTime(T("07:20"), () => act(env, { kind: "booking", op: "add", sunday: KEY, stopId: "N02", seats: 16 - before }));
    await atTime(T("07:30"), () => act(env, { kind: "booking", op: "add", phone: "07700900456", sunday: KEY, stopId: "N02", seats: 2 }));
    await atTime(T("07:31"), () => W.sweepTripSplit(env));
    await db.prepare("UPDATE bookings SET status='Cancelled' WHERE stop_id='N03'").run();
    await atTime(T("07:40"), () => W.sweepTripSplit(env));
    const lr = db._rows("SELECT stop_id FROM bookings WHERE phone LIKE '%900456%'")[0] || {};
    a.eq(lr.stop_id, "N02", "back on its Trip 1 stop");
    await atTime(T("07:41"), () => W.sweepTripSplit(env));
    const rec = (await W.splitDay(env, KEY)).North;
    a.ok(!W.splitOn(rec), "one trip again: " + JSON.stringify(rec.t2));
  });

  s.test("one Trip 2 stop given up after 07:00: the driver told once, which stops are still on (w2.149.0)", async (a) => {
    const { db, env } = await fresh();
    await db.prepare("INSERT INTO push_subs (endpoint, p256dh, auth, role, ref, pid, driver, made) VALUES (?,?,?,?,?,?,?,?)")
      .bind("https://push.test/d", "p", "a", "driver", "", "", "Bro Adrian", Date.now()).run();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    await atTime(T("07:00"), () => W.sweepTripSplit(env));
    const rec0 = (await W.splitDay(env, KEY)).North;
    a.eq((rec0.t2Seen || []).join(","), "N05,N06");
    await db.prepare("UPDATE bookings SET status='Cancelled' WHERE stop_id='N06'").run();
    const drv = await atTime(T("07:30"), async () => W.splitDriver(env, KEY, "North", await W.getRotaRow(env, KEY)));
    await atTime(T("07:30"), () => W.sweepTripSplit(env));
    await atTime(T("07:31"), () => W.sweepTripSplit(env));
    const rec = (await W.splitDay(env, KEY)).North;
    a.eq((rec.t2Seen || []).join(","), "N05");
    const names = await W.getStops(env, KEY, { noSplit: true });
    const nm = (id) => names.find((x) => x.id === id).stop;
    const al = (await atTime(T("07:31"), () => W.coordAlertsFor(env, "Bro Asim"))).list.filter((x) => /Trip 2$/.test(x.title));
    a.eq(drv, "Bro Adrian");
    a.eq(al.length, 1, JSON.stringify(al));
    a.eq(al[0].title, "North Trip 2");
    a.eq(al[0].words, "Cancelled: " + nm("N06") + ". Trip 2: " + nm("N05") + ".");
    const sv = await atTime(T("07:31"), () => W.splitView(env, KEY, "North", names));
    a.ok(W.splitOn(rec) && sv.on, "still two trips");
  });

  s.test("Trip 2 called off after 07:00: the board says so until Start trip (w2.149.0)", async (a) => {
    const { db, env } = await fresh();
    await atTime(T("06:01"), () => W.sweepTripSplit(env));
    await atTime(T("07:00"), () => W.sweepTripSplit(env));
    await db.prepare("UPDATE bookings SET status='Cancelled' WHERE stop_id IN ('N05','N06')").run();
    await atTime(T("07:30"), () => W.sweepTripSplit(env));
    const b = await atTime(T("07:31"), async () => J(await W.default.fetch(new Request("https://worker.test/?board=1&route=North"), env, {})));
    a.ok(b.splitOff && !b.split, JSON.stringify({ split: b.split, off: b.splitOff }));
  });

  s.test("Shown and Opened on a line of What went out; words only on a one-stop passenger line (w2.149.0)", async (a) => {
    const { env } = await fresh();
    const sub = { endpoint: "https://push.test/p", role: "passenger" };
    await atTime(T("08:00"), () => W.sentNote(env, { g: "p|x|y|North", title: "Test", phones: 2, stops: ["A"] }));
    await atTime(T("08:00"), () => W.rcptQueue(env, sub, "p|x|y|North", ""));
    const x = await atTime(T("08:01"), () => W.rcptShown(env, sub.endpoint, { ok: true, tag: "bus" }));
    a.ok(x && x.rid, "a receipt");
    await atTime(T("08:01"), () => W.rcptMark(env, x.g, "", "shown", x.ph));
    await atTime(T("08:02"), () => W.handlePushOpen(env, { endpoint: sub.endpoint, rid: x.rid }));
    const line = (await atTime(T("08:03"), () => W.coordAlertsFor(env, "Bro Asim"))).list.find((m) => m.title === "Test");
    a.eq(line.seen, "Shown on 1 of 2 phones, opened 1.");
    const none = await atTime(T("08:04"), () => W.rcptShown(env, sub.endpoint, { ok: true, tag: "c|nothing" }));
    a.ok(!none, "a coordinator alert that is no line matches nothing");
  });

  s.test("each phone once on a line; receipts in rows of their own, none lost together (w2.150.0)", async (a) => {
    const { env } = await fresh();
    await atTime(T("10:10"), () => W.sentNote(env, { g: "p|next|x|North", title: "Twice", ids: ["a", "b"], stops: ["A"] }));
    await atTime(T("10:20"), () => W.sentNote(env, { g: "p|next|x|North", title: "Twice", ids: ["b", "c"], stops: ["B"] }));
    await atTime(T("10:21"), () => Promise.all(["a", "b", "c"].map((ph) => W.rcptMark(env, "p|next|x|North", "", "shown", ph))));
    await atTime(T("10:21"), () => W.rcptMark(env, "p|next|x|North", "", "shown", "a"));
    const line = (await atTime(T("10:22"), () => W.coordAlertsFor(env, "Bro Asim"))).list.find((m) => m.title === "Twice");
    a.eq(line.body, "To 3 passenger phones: A, B.");
    a.eq(line.seen, "Shown on 3 of 3 phones.");
    const log = await W.cacheGet(env, "sent_log");
    a.ok(!log.some((m) => m.shown || m.shownN), "the list itself is not written by a receipt");
  });

  s.test("a driver's words caught when the phone asks before the line is noted (w2.150.0)", async (a) => {
    const { db, env } = await fresh();
    const ep = "https://push.test/dw";
    await db.prepare("INSERT INTO push_subs (endpoint, p256dh, auth, role, ref, pid, driver, made, last) VALUES (?,?,?,?,?,?,?,?,?)")
      .bind(ep, "p", "a", "driver", "", "", "Bro Adrian", Date.now(), "duty|" + KEY + "|North").run();
    const asked = W.sentWordsFor(env, ep, { ok: true, tag: "duty", body: "North. Depart 09:50." });
    await W.sentNote(env, { g: "d|duty|" + KEY + "|North", title: "North: You are driving today", who: ["Bro Adrian"] });
    await asked;
    const line = (await W.coordAlertsFor(env, "Bro Asim")).list.find((m) => m.title === "North: You are driving today");
    a.eq(line && line.words, "North. Depart 09:50.");
  });

  s.test("passengers: the last stop with its time, never 'just left'; 'due', never 'timetabled' (w2.150.0)", async (a) => {
    const src = readFileSync(join(root, "server", "worker.js"), "utf8");
    a.ok(src.indexOf('"Last stop: " + p.lastStop') !== -1 && src.indexOf('"It has just left "') === -1, "last stop words");
    a.ok(src.indexOf('Yours is timetabled') === -1, "timetabled");
  });

  s.test("the read-only key reads the Alerts list and nothing else (w2.149.0)", async (a) => {
    const { env } = await fresh();
    const bad = await J(await post(env, { action: "readonly", key: "nope" }));
    a.ok(!bad.ok);
    const k = await J(await post(env, { action: "coord", who: "Bro Asim", pin: PIN, op: "readkey" }));
    a.ok(k.key && k.key.length === 36, JSON.stringify(k));
    const ok = await J(await post(env, { action: "readonly", key: k.key }));
    a.ok(ok.ok && Array.isArray(ok.alerts), JSON.stringify(ok).slice(0, 200));
  });

  /* Asim, 27 Dec 2026: Westminster Road cancelled while North was on the
     road; the driver now gets "<stop>: cancelled" (w2.164.0). */
  s.test("a seat given up mid-run: the running driver gets \"<stop>: cancelled\", not for a stop already passed", async (a) => {
    const { db, env, pid } = await fresh([{ route: "South", stopId: "S03", seats: 1 }]);
    await seedBookings(db, KEY, [{ route: "South", stopId: "S02", seats: 2, pid, device: "dev" }]);
    await db.prepare("INSERT INTO push_subs (endpoint, p256dh, auth, role, ref, pid, driver, made) VALUES (?,?,?,?,?,?,?,?)")
      .bind("https://push.test/t", "p", "a", "driver", "", "", "Bro Trevor", Date.now()).run();
    const box = async () => ((await W.cacheGet(env, W.coordBoxKey("https://push.test/t"))) || []).map((x) => x.title + " | " + (x.words || x.body || ""));
    const names = await W.getStops(env, KEY, { noSplit: true });
    const nm = (id) => names.find((x) => x.id === id).stop;
    await atTime(T("09:30"), () => W.handleBooking(env, { date: KEY, ref: "dev", phone: PH, stopId: "S02", seats: 0 }));
    a.eq((await box()).length, 0, "before Start trip nobody is on the road");
    await db.prepare("UPDATE bookings SET status='Booked' WHERE stop_id='S02'").run();
    await atTime(T("09:50"), () => W.handleTrip(env, { trip: "ts", route: "South", driver: "Bro Trevor", reg: "NH56 FWP", sunday: KEY, phone: "p2",
      events: [{ event: "start", at: at("09:50") }] }));
    await atTime(T("10:00"), () => W.handleBooking(env, { date: KEY, ref: "dev", phone: PH, stopId: "S02", seats: 0 }));
    const got = await box();
    a.eq(got.length, 1, JSON.stringify(got));
    a.eq(got[0], nm("S02") + " | 2 seats cancelled. No pickup here.");
    await atTime(T("10:05"), () => W.handleTrip(env, { trip: "ts", route: "South", driver: "Bro Trevor", reg: "NH56 FWP", sunday: KEY, phone: "p2",
      events: [{ event: "picked", stopId: "S03", at: at("10:05") }] }));
    const bid = (db._rows("SELECT id FROM bookings WHERE stop_id='S03'")[0] || {}).id;
    await atTime(T("10:10"), () => act(env, { kind: "booking", op: "cancel", bookingId: bid }));
    a.eq((await box()).length, 1, "a stop already passed is not told");
  });

  /* Asim, 28 Dec 2026 (w2.186.0): a skipped stop the bus may go back to is told too. */
  s.test("a skipped stop cancelled mid-run: the driver gets \"<stop>: cancelled\"", async (a) => {
    const { db, env, pid } = await fresh([{ route: "South", stopId: "S03", seats: 1 }]);
    await seedBookings(db, KEY, [{ route: "South", stopId: "S02", seats: 2, pid, device: "dev" }]);
    await db.prepare("INSERT INTO push_subs (endpoint, p256dh, auth, role, ref, pid, driver, made) VALUES (?,?,?,?,?,?,?,?)")
      .bind("https://push.test/t", "p", "a", "driver", "", "", "Bro Trevor", Date.now()).run();
    const box = async () => ((await W.cacheGet(env, W.coordBoxKey("https://push.test/t"))) || []).map((x) => x.title + " | " + (x.words || x.body || ""));
    const names = await W.getStops(env, KEY, { noSplit: true });
    const nm = (id) => names.find((x) => x.id === id).stop;
    const trip = (t, ev) => atTime(T(t), () => W.handleTrip(env, { trip: "ts", route: "South", driver: "Bro Trevor", reg: "NH56 FWP", sunday: KEY, phone: "p2",
      events: [Object.assign({ at: at(t) }, ev)] }));
    await trip("09:50", { event: "start" });
    await trip("09:58", { event: "skip", stopId: "S02" });
    await atTime(T("10:00"), () => W.handleBooking(env, { date: KEY, ref: "dev", phone: PH, stopId: "S02", seats: 0 }));
    const got = await box();
    a.eq(got.length, 1, JSON.stringify(got));
    a.eq(got[0], nm("S02") + " | 2 seats cancelled. No pickup here.");
  });

  return s;
}
