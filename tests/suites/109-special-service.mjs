/* A SPECIAL EVENT. 27 December 2026. pages v1.248.0 · server w2.163.0.

   Asim: the crossover service on Thursday 31 December, buses at Church for
   21:55, booked ahead beside the Sunday from the date line. Same routes and
   stops, every time moved by the same amount; bookings close at 18:00 on
   the day. The Sunday is untouched. The clock is fixed in every check. */

import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const NOW = "2026-12-27T13:00:00Z";
const SUN = "2026-12-27";
const SP = "2026-12-31";
const PIN = "1234";

export default async function (root) {
  const s = new Suite("a special event beside the Sunday");
  installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());

  async function fresh() {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, SUN);
    await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,?,1,1,?)")
      .bind("Bro Asim", "Coordinator", "North", await W.pinHashOf(env, "Bro Asim", PIN)).run();
    await W.cachePut(env, "auth_rules", { roles: ["coordinator"], sameHandBothWays: true }).run();
    return { db, env };
  }
  const get = (env, q) => W.default.fetch(new Request("https://worker.test/?bus=1&ref=dev1" + (q || "")), env, {});
  const book = (env, b) => W.default.fetch(new Request("https://worker.test/", {
    method: "POST", body: JSON.stringify({ token: "minibusapp", action: "booking",
      booking: Object.assign({ ref: "dev1", phone: "07700 900111" }, b) }) }), env, {});
  const coord = (env, body) => W.default.fetch(new Request("https://worker.test/", {
    method: "POST", body: JSON.stringify(Object.assign({ token: "minibusapp", action: "coord", who: "Bro Asim", pin: PIN }, body)) }), env, {});

  s.test("the page opens on the first date that comes; the Sunday is a choice away and unchanged", async (a) => {
    await atTime(NOW, async () => {
      const { env } = await fresh();
      const out = await J(await get(env));
      a.ok(out.ok, JSON.stringify(out));
      a.eq(out.date, SP, "the Crossover comes first");
      a.ok(out.sunday > SP, out.sunday);
      a.eq(out.special && out.special.name, "Crossover");
      const sun = await J(await get(env, "&date=" + out.sunday));
      a.eq(sun.date, out.sunday);
      a.eq(sun.stops.find((x) => x.id === "N01").time, (await W.getStopsRaw(env)).find((x) => x.id === "N01").time);
    });
  });

  s.test("its own page: every time moved so Church is 21:25; bookings close Thursday 18:00", async (a) => {
    await atTime(NOW, async () => {
      const { env } = await fresh();
      const out = await J(await get(env, "&date=" + SP));
      a.eq(out.date, SP);
      a.ok(!out.closed);
      a.eq(out.cutoff, "Thursday 18:00");
      a.eq(out.arrivals.find((x) => x.route === "North").time, "21:25");
      a.eq(out.arrivals.find((x) => x.route === "South").time, "21:25");
      const raw = await W.getStopsRaw(env);
      const min = (t) => +t.slice(0, 2) * 60 + +t.slice(3);
      for (const st of out.stops) {
        const was = raw.find((x) => x.id === st.id);
        a.eq(min(st.time) - min(was.time), 21 * 60 + 25 - 11 * 60, st.id);
      }
    });
  });

  s.test("a seat on it is its own booking, and the Sunday's list is untouched", async (a) => {
    await atTime(NOW, async () => {
      const { db, env } = await fresh();
      const r = await J(await book(env, { date: SP, stopId: "N03", seats: 2 }));
      a.ok(r.ok, JSON.stringify(r));
      const rows = db._rows("SELECT sunday, seats FROM bookings");
      a.eq(rows.length, 1); a.eq(rows[0].sunday, SP);
      const pid = await W.passengerId(env, W.normalisePhone("07700 900111"));
      const mine = await J(await get(env, "&date=" + SP + "&pid=" + pid));
      a.eq(mine.mine && mine.mine.seats, 2, JSON.stringify(mine.mine));
      const sun = await J(await get(env, "&pid=" + pid + "&date=" + mine.sunday));
      a.eq(sun.date, mine.sunday);
      a.eq(sun.mine, null);
      const ck = await J(await coord(env, { op: "bookings", sunday: SP }));
      a.ok(ck.ok, JSON.stringify(ck));
      const n03 = ck.routes.find((x) => x.route === "North").stops.find((x) => x.id === "N03");
      a.eq(n03.seats, 2, "coord");
      const load = await J(await coord(env, { op: "load" }));
      a.eq(load.special && load.special.date, SP, "load " + JSON.stringify(load).slice(0,200));
      /* Its own first-screen card (w2.173.0): seats and bus per route. */
      const spc = load.specials.find((x) => x.date === SP);
      a.eq(spc.routes.North.booked, 2, "North booked");
      a.eq(spc.routes.South.booked, 0, "South booked");
    });
  });

  s.test("after 18:00 on the day: no new seat, but a seat can still be given up", async (a) => {
    const { env } = await atTime(NOW, async () => {
      const f = await fresh();
      await J(await book(f.env, { date: SP, stopId: "N03", seats: 1 }));
      return f;
    });
    await atTime("2026-12-31T18:01:00Z", async () => {
      const no = await J(await book(env, { date: SP, stopId: "N04", seats: 1, ref: "dev2", phone: "07700 900222" }));
      a.ok(!no.ok); a.eq(no.error, "Bookings for Crossover have closed.");
      const off = await J(await book(env, { date: SP, stopId: "", seats: 0 }));
      a.ok(off.ok && off.cancelled, JSON.stringify(off));
    });
  });

  s.test("over at 00:00: the page is the Sunday again", async (a) => {
    await atTime("2027-01-01T00:01:00Z", async () => {
      const { env } = await fresh();
      const out = await J(await get(env, "&date=" + SP));
      a.ok(out.date !== SP, out.date);
      a.eq(out.special, null);
    });
  });

  /* MADE IN THE COORDINATOR APP (w2.165.0). */
  let n = 0;
  const act = async (env, a) => J(await coord(env, { op: "act", act: Object.assign({ id: "spec-act-" + (++n) }, a) }));

  s.test("a coordinator makes one at any date and time; it replaces the Crossover", async (a) => {
    await atTime(NOW, async () => {
      const { db, env } = await fresh();
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active) VALUES ('Bro Moses','Driver','North',2,1)").run();
      const bad = await act(env, { kind: "special", op: "save", name: "Vigil", date: "2027-01-08", church: "22:00", close: "23:00" });
      a.ok(!bad.ok); a.eq(bad.error, "Bookings must close before the time at Church.");
      const sun = await act(env, { kind: "special", op: "save", name: "Vigil", date: "2027-01-03", church: "22:00", close: "18:00" });
      a.eq(sun.error, "That is a Sunday.");
      const ok = await act(env, { kind: "special", op: "save", name: "Vigil", date: "2027-01-08", church: "22:00",
                                  close: "18:00", north: "bro moses" });
      a.ok(ok.ok, JSON.stringify(ok));
      const load = await J(await coord(env, { op: "load" }));
      a.eq(load.specials.length, 2, "beside the Crossover");
      const v = load.specials.find((x) => x.name === "Vigil");
      a.eq(v.north, "Bro Moses");
      const pg = await J(await get(env));
      a.eq(pg.specials.map((x) => x.date).join(","), SP + ",2027-01-08");
      const page = await J(await get(env, "&date=2027-01-08"));
      a.eq(page.date, "2027-01-08");
      a.eq(page.arrivals[0].time, "22:00");
      a.eq(page.cutoff, "Friday 18:00");
    });
  });

  s.test("opening at a set time: not offered to passengers until then", async (a) => {
    const env = await atTime(NOW, async () => {
      const f = await fresh();
      const ok = await act(f.env, { kind: "special", op: "save", name: "Vigil", date: "2027-01-08", church: "22:00",
                                    close: "18:00", openDate: "2026-12-29", openTime: "09:00" });
      a.ok(ok.ok, JSON.stringify(ok));
      const page = await J(await get(f.env));
      a.ok(!page.specials.some((x) => x.date === "2027-01-08"), "not yet");
      const no = await J(await book(f.env, { date: "2027-01-08", stopId: "N03", seats: 1 }));
      a.ok(!no.ok, JSON.stringify(no));
      return f.env;
    });
    await atTime("2026-12-29T09:01:00Z", async () => {
      const page = await J(await get(env));
      a.ok(page.specials.some((x) => x.date === "2027-01-08"), "open now");
    });
  });

  s.test("a stop for that night only: on its page, bookable, never on the Sunday", async (a) => {
    await atTime(NOW, async () => {
      const { env } = await fresh();
      const sid = (await J(await coord(env, { op: "load" }))).specials[0].id;
      const ok = await act(env, { kind: "special", op: "addstop", sid, route: "North", after: "N03", stop: "Tesco Old Swan", where: "L13" });
      a.ok(ok.ok, JSON.stringify(ok));
      const page = await J(await get(env, "&date=" + SP));
      const i = page.stops.findIndex((x) => x.stop === "Tesco Old Swan");
      a.ok(i > 0, "listed");
      a.eq(page.stops[i - 1].id, "N03");
      const t = (x) => +x.slice(0, 2) * 60 + +x.slice(3);
      a.ok(t(page.stops[i].time) > t(page.stops[i - 1].time) && t(page.stops[i].time) < t(page.stops[i + 1].time), page.stops[i].time);
      const r = await J(await book(env, { date: SP, stopId: page.stops[i].id, seats: 1 }));
      a.ok(r.ok, JSON.stringify(r));
      const sunday = await J(await get(env, "&date=" + page.sunday));
      a.ok(!sunday.stops.some((x) => x.stop === "Tesco Old Swan"), "not on the Sunday");
      const drop = await act(env, { kind: "special", op: "dropstop", sid, stopId: page.stops[i].id });
      a.ok(!drop.ok); a.ok(/Cancel them first/.test(drop.error), drop.error);
      const gone = await act(env, { kind: "special", op: "remove", sid });
      a.ok(!gone.ok, "not with seats booked");
    });
  });

  s.test("a driver named is told once, with the day and leaving Church; one taken off is told too", async (a) => {
    await atTime(NOW, async () => {
      const { db, env } = await fresh();
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active) VALUES ('Bro Moses','Driver','North',2,1)").run();
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active) VALUES ('Bro Tunde','Driver','South',3,1)").run();
      const sp = (await J(await coord(env, { op: "load" }))).specials[0];
      const base = { kind: "special", op: "save", sid: sp.id, name: sp.name, date: sp.date, church: sp.church, closeDate: sp.closeDate, close: sp.close };
      const ok = await act(env, Object.assign({}, base, { north: "Bro Moses" }));
      a.ok(ok.ok, JSON.stringify(ok));
      const mails = () => db._rows("SELECT body FROM coord_actions WHERE kind='mail' ORDER BY rowid").map((r) => JSON.parse(r.body));
      const m1 = mails();
      a.eq(m1.length, 1, JSON.stringify(m1));
      a.eq(m1[0].title, "You are driving: Crossover");
      a.ok(/^Thu 31 Dec, North\. Depart \d\d:\d\d\.$/.test(m1[0].body), m1[0].body);
      a.eq(m1[0].names.join(), "Bro Moses");
      await act(env, Object.assign({}, base, { north: "Bro Moses" }));
      a.eq(mails().length, 1, "the same name again tells nobody");
      await act(env, Object.assign({}, base, { north: "Bro Tunde" }));
      const m3 = mails().slice(1);
      a.eq(m3.map((m) => m.title + "|" + m.names.join()).sort().join(";"),
           "You are driving: Crossover|Bro Tunde;You are not driving: Crossover|Bro Moses");
    });
  });

  s.test("a driver change names itself to coordinators; a coordinator told as its driver has that line only (w2.217.0)", async (a) => {
    await atTime(NOW, async () => {
      const { db, env } = await fresh();
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active) VALUES ('Pst Kehinde','Coordinator','South',2,1)").run();
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active) VALUES ('Bro Calvin','Coordinator','North',3,1)").run();
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active) VALUES ('Bro Tunde','Driver','South',4,1)").run();
      const sp = (await J(await coord(env, { op: "load" }))).specials[0];
      const base = { kind: "special", op: "save", sid: sp.id, name: sp.name, date: sp.date, church: sp.church, closeDate: sp.closeDate, close: sp.close };
      a.ok((await act(env, Object.assign({}, base, { south: "Pst Kehinde" }))).ok);
      const mails = () => db._rows("SELECT body FROM coord_actions WHERE kind='mail' ORDER BY rowid").map((r) => JSON.parse(r.body));
      const n0 = mails().length;
      const ok = await act(env, Object.assign({}, base, { south: "Bro Tunde" }));
      a.ok(ok.ok, JSON.stringify(ok));
      const m = mails().slice(n0).map((x) => x.title + "|" + x.names.join() + "|" + x.body).sort();
      a.eq(m.join(";"),
           "Change by Bro Asim|Bro Calvin|Crossover, Thu 31 Dec: South Bro Tunde (was Pst Kehinde).;" +
           "You are driving: Crossover|Bro Tunde|" + m.find((x) => x.indexOf("You are driving") === 0).split("|")[2] + ";" +
           "You are not driving: Crossover|Pst Kehinde|Thu 31 Dec, South.");
    });
  });

  s.test("Bus home too? is kept with each booking and counted for the coordinators", async (a) => {
    await atTime(NOW, async () => {
      const { env } = await fresh();
      const pid = await W.passengerId(env, W.normalisePhone("07700 900111"));
      const page0 = await J(await get(env, "&date=" + SP));
      a.eq(page0.homeAsk, true);
      a.eq((await J(await get(env, "&date=" + page0.sunday))).homeAsk, false, "not asked on a Sunday");
      const r = await J(await book(env, { date: SP, stopId: "N03", seats: 3, home: true }));
      a.eq(r.mine && r.mine.home, true, JSON.stringify(r));
      const pg = await J(await get(env, "&date=" + SP + "&pid=" + pid));
      a.eq(pg.mine.home, true);
      await J(await book(env, { date: SP, stopId: "N04", seats: 1, ref: "dev2", phone: "07700 900222", home: false }));
      const made = await act(env, { kind: "booking", op: "add", sunday: SP, stopId: "N05", seats: 2, phone: "07700 900333", home: true });
      a.ok(made.ok, JSON.stringify(made));
      const ck = await J(await coord(env, { op: "bookings", sunday: SP }));
      a.eq(ck.routes.find((x) => x.route === "North").home, 5);
      const n04 = ck.routes.find((x) => x.route === "North").stops.find((x) => x.id === "N04");
      a.eq(n04.bookings[0].home, false);
      await J(await book(env, { date: SP, stopId: "N03", seats: 3, home: false }));
      const ck2 = await J(await coord(env, { op: "bookings", sunday: SP }));
      a.eq(ck2.routes.find((x) => x.route === "North").home, 2, "changed to No");
    });
  });

  s.test("Edit booking changes Drop-off alone (w2.215.0, UI check 30 Dec 2026)", async (a) => {
    await atTime(NOW, async () => {
      const { env } = await fresh();
      const made = await act(env, { kind: "booking", op: "add", sunday: SP, stopId: "N05", seats: 2, phone: "07700 900333", home: false });
      a.ok(made.ok, JSON.stringify(made));
      const ck = await J(await coord(env, { op: "bookings", sunday: SP }));
      const bk = ck.routes.find((x) => x.route === "North").stops.find((x) => x.id === "N05").bookings[0];
      const same = await act(env, { kind: "booking", op: "edit", bookingId: bk.id, stopId: "N05", seats: 2, home: false });
      a.eq(same.ok, false, "nothing changed is still refused");
      const ed = await act(env, { kind: "booking", op: "edit", bookingId: bk.id, stopId: "N05", seats: 2, home: true });
      a.ok(ed.ok, JSON.stringify(ed));
      const ck2 = await J(await coord(env, { op: "bookings", sunday: SP }));
      a.eq(ck2.routes.find((x) => x.route === "North").stops.find((x) => x.id === "N05").bookings[0].home, true);
    });
  });

  s.test("a saved Crossover still at 21:55 moves to 21:25 once; a time changed by hand stands", async (a) => {
    await atTime(NOW, async () => {
      const { env } = await fresh();
      await W.cachePut(env, "special_services", [{ id: "sp1", name: "Crossover", key: SP, church: "21:55", closeDate: SP, close: "18:00", openAt: 0, stops: [] }]).run();
      const out = await J(await get(env, "&date=" + SP));
      a.eq(out.arrivals[0].time, "21:25");
      await W.cachePut(env, "special_services", [{ id: "sp1", name: "Crossover", key: SP, church: "21:55", closeDate: SP, close: "18:00", openAt: 0, stops: [] }]).run();
      const again = await J(await get(env, "&date=" + SP));
      a.eq(again.arrivals[0].time, "21:55", "once only");
    });
  });

  s.test("the named driver gets that night's list with numbers; nobody else does", async (a) => {
    await atTime(NOW, async () => {
      const { db, env } = await fresh();
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES ('Bro Moses','Driver','North',2,1,?)")
        .bind(await W.pinHashOf(env, "Bro Moses", "4321")).run();
      const sp = (await J(await coord(env, { op: "load" }))).specials[0];
      await act(env, { kind: "special", op: "save", sid: sp.id, name: sp.name, date: sp.date, church: sp.church,
                       closeDate: sp.closeDate, close: sp.close, north: "Bro Moses" });
      await J(await book(env, { date: SP, stopId: "N03", seats: 2, home: true }));
      const ask = (who) => W.default.fetch(new Request("https://worker.test/", { method: "POST",
        body: JSON.stringify({ token: "minibusapp", action: "specialpeople", who }) }), env, {}).then(J);
      const ro = await J(await W.default.fetch(new Request("https://worker.test/?rota=1&weeks=2"), env, {}));
      if (ro.ok) a.eq(ro.specials[0].north, "Bro Moses");
      const r = await ask({ driver: "Bro Moses", pin: "4321", date: SP });
      a.ok(r.ok, JSON.stringify(r));
      a.eq(r.route, "North"); a.eq(r.church, "21:25");
      const n03 = r.stops.find((x) => x.id === "N03");
      a.eq(n03.seats, 2); a.eq(n03.people[0].phone, "07700900111"); a.eq(n03.people[0].home, true);
      a.ok(/^\d\d:\d\d$/.test(r.leave), r.leave);
      a.eq((await ask({ driver: "Bro Moses", pin: "0000", date: SP })).error, "bad pin");
      a.eq((await ask({ driver: "Bro Asim", pin: PIN, date: SP })).error, "not your run");
    });
  });

  s.test("its night runs live like a Sunday: board, Start trip, taps, the passenger's page; the Sunday is back at 00:00", async (a) => {
    let env, db;
    await atTime(NOW, async () => {
      ({ db, env } = await fresh());
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES ('Bro Moses','Driver','North',2,1,?)")
        .bind(await W.pinHashOf(env, "Bro Moses", "4321")).run();
      const sp = (await J(await coord(env, { op: "load" }))).specials[0];
      await act(env, { kind: "special", op: "save", sid: sp.id, name: sp.name, date: sp.date, church: sp.church,
                       closeDate: sp.closeDate, close: sp.close, north: "Bro Moses" });
      await J(await book(env, { date: SP, stopId: "N03", seats: 2, home: true }));
    });
    const board = async () => J(await W.default.fetch(new Request("https://worker.test/?board=1&route=North"), env, {}));
    await atTime("2026-12-31T11:00:00Z", async () => {
      const b = await board();
      a.ok(b.date > SP, "before noon the run is the Sunday's: " + b.date);
      a.eq((await J(await get(env))).runDay, b.date);
    });
    await atTime("2026-12-31T19:30:00Z", async () => {
      const b = await board();
      a.eq(b.date, SP, "the night's run");
      a.eq((b.stops || []).find((x) => x.route === "North" && x.arrival).time, "21:25");
      a.eq((await J(await get(env))).runDay, SP);
      a.eq((await W.getRotaRow(env, SP)).north, "Bro Moses");
    });
    await atTime("2026-12-31T20:21:00Z", async () => {
      const key = await W.keyFor(env, "Bro Moses");
      const post = (body) => W.default.fetch(new Request("https://worker.test/", { method: "POST",
        body: JSON.stringify(Object.assign({ token: "minibusapp" }, body)) }), env, {}).then(J);
      const r = await post({ action: "trip", key, trip: { trip: "sp-t1", route: "North", driver: "Bro Moses", sunday: SP,
        events: [{ event: "start", at: Date.now() - 30000 }, { event: "picked", stopId: "N03", at: Date.now() }] } });
      a.ok(r.ok, JSON.stringify(r));
      const st = await W.tripState(env, SP, "North");
      a.ok(st && st.started && !st.ended, JSON.stringify(st));
      a.ok(st.served && st.served.N03, "N03 marked");
      const b = await board();
      a.ok(b.trip && b.trip.started, "the board shows the run");
      const pid = await W.passengerId(env, W.normalisePhone("07700 900111"));
      const tp = await J(await W.default.fetch(new Request("https://worker.test/?trip=1&ref=dev1&pid=" + pid), env, {}));
      a.ok(tp.started, "the passenger's page follows it: " + JSON.stringify(tp).slice(0, 200));
    });
    await atTime("2027-01-01T00:30:00Z", async () => {
      const b = await board();
      a.eq(b.date, "2027-01-03", "the Sunday again");
      a.eq((await W.tripState(env, "2027-01-03", "North")) && (await W.tripState(env, "2027-01-03", "North")).started || 0, 0, "no run carried over");
    });
  });

  /* Audit 27 Dec 2026, w2.172.0 (Asim): the night is a Bus used, not a
     Sunday morning. */
  const named = async (env, db, who) => {
    await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,'Driver','North',2,1,?)")
      .bind(who, await W.pinHashOf(env, who, "4321")).run();
    const sp = (await J(await coord(env, { op: "load" }))).specials[0];
    await act(env, { kind: "special", op: "save", sid: sp.id, name: sp.name, date: sp.date, church: sp.church,
                     closeDate: sp.closeDate, close: sp.close, north: who });
    await W.cachePut(env, "coord_shelf", { builtAt: Date.now() - 60000, readAt: Date.now() - 60000, requests: [], defects: [],
      vehicles: { log: {}, jobs: {} } }).run();
    return await W.keyFor(env, who);
  };
  const post = (env, body) => W.default.fetch(new Request("https://worker.test/", { method: "POST",
    body: JSON.stringify(Object.assign({ token: "minibusapp" }, body)) }), env, {}).then(J);

  /* Asim, 31 Dec 2026 (w2.223.0): every planned event ends as a Sunday
     does, with parked mileage and fuel; Bus used stays for unplanned use. */
  s.test("everything ends at 00:00: an open run is ended, and its driver is asked for parked mileage, against the walkaround", async (a) => {
    const REG = "YS70 PWE";
    let env, db, key;
    await atTime(NOW, async () => { ({ db, env } = await fresh()); key = await named(env, db, "Bro Moses"); });
    await atTime("2026-12-31T19:45:00Z", async () => {
      await post(env, { action: "check", key, check: { id: "spc1", reg: REG, level: "ok", driver: "Bro Moses", miles: "57363" } });
      await post(env, { action: "trip", key, trip: { trip: "sp-t2", route: "North", driver: "Bro Moses", reg: REG, sunday: SP,
        events: [{ event: "start", at: Date.now() }] } });
      await db.prepare("INSERT INTO push_subs (endpoint, role, driver, route, made) VALUES ('https://push.example/moses', 'driver', 'Bro Moses', 'North', ?)")
        .bind(Date.now()).run();
      a.eq((await W.parkedOpen(env)).length, 0, "nothing owed while the run is on");
    });
    const lastOf = () => db._one("SELECT last FROM push_subs WHERE endpoint='https://push.example/moses'").last;
    await atTime("2026-12-31T23:59:00Z", async () => {
      await W.wakeUsedAsk(env);
      a.eq(lastOf(), "", "nothing before 00:00");
    });
    await atTime("2027-01-01T00:00:30Z", async () => {
      await W.closeFinishedRuns(env);
      a.ok((await W.tripState(env, SP, "North", "latest")).ended, "ended at 00:00");
      const open = await W.parkedOpen(env);
      a.eq(open.length, 1, "parked mileage owed: " + JSON.stringify(open));
      a.eq(open[0].checkId, "spc1", "against that day's walkaround, as on a Sunday");
      a.eq(open[0].miles, 57363);
      a.eq(open[0].driver, "Bro Moses");
      await W.wakeUsedAsk(env);
      a.eq(lastOf(), "parkask|" + SP + "|" + REG + "|end", "parked mileage asked at 00:00");
      const w = await W.pushWhat(env, "https://push.example/moses");
      a.eq(w.title, "Parked mileage not received");
      a.eq(w.body, REG + ".");
    });
    await db.prepare("UPDATE push_subs SET last=''").run();
    await atTime("2027-01-01T00:05:00Z", () => W.wakeUsedAsk(env));
    a.eq(lastOf(), "", "once only at 00:00");
    await atTime("2027-01-01T00:30:30Z", () => W.wakeUsedAsk(env));
    a.eq(lastOf(), "parkask|" + SP + "|" + REG + "|end30", "again at 00:30");
    await atTime("2027-01-01T00:40:00Z", async () => {
      const r = await W.handleParked(env, { reg: REG, checkId: "spc1", driver: "Bro Moses", miles: 57380, fuel: "1/2 tank" }, "key");
      a.ok(r.ok, JSON.stringify(r));
      a.eq(db._rows("SELECT count(*) AS n FROM coord_actions WHERE kind='vlog'")[0].n, 0, "on the Checks tab, not the Vehicle Log");
    });
  });

  s.test("parked mileage to a driver with no Driver App alerts goes by email", async (a) => {
    const REG = "YS70 PWE";
    let env, db, key;
    await atTime(NOW, async () => { ({ db, env } = await fresh()); key = await named(env, db, "Bro Moses"); });
    await atTime("2026-12-31T19:45:00Z", async () => {
      await post(env, { action: "trip", key, trip: { trip: "sp-t9", route: "North", driver: "Bro Moses", reg: REG, sunday: SP,
        events: [{ event: "start", at: Date.now() }] } });
    });
    await atTime("2027-01-01T00:00:30Z", async () => {
      await W.closeFinishedRuns(env);
      await W.wakeUsedAsk(env);
      const m = db._one("SELECT body FROM coord_actions WHERE kind='mail' AND body LIKE '%Parked mileage not received%'");
      a.ok(m, "an email is queued");
      const b = JSON.parse(m.body);
      a.eq(b.names.join(","), "Bro Moses");
      a.eq(b.body, REG + ", Crossover Thu 31 Dec.");
    });
    await atTime("2027-01-01T00:05:00Z", () => W.wakeUsedAsk(env));
    a.eq(db._one("SELECT count(*) AS n FROM coord_actions WHERE kind='mail' AND body LIKE '%Parked mileage not received%'").n, 1, "once");
  });

  s.test("the Coordinator App keeps the night's card until 06:00 the morning after, over: no bookings (w2.177.0)", async (a) => {
    let env;
    await atTime(NOW, async () => { ({ env } = await fresh()); });
    const specials = async () => (await J(await coord(env, { op: "load" }))).specials || [];
    await atTime("2026-12-31T22:00:00Z", async () => {
      const l = await specials();
      a.eq(l.length, 1); a.ok(!l[0].over, "not over before 00:00");
    });
    await atTime("2027-01-01T03:00:00Z", async () => {
      const l = await specials();
      a.eq(l.length, 1, "kept after 00:00");
      a.ok(l[0].over, "over"); a.ok(!l[0].open, "no Bookings");
    });
    await atTime("2027-01-01T06:00:30Z", async () => {
      a.eq((await specials()).length, 0, "gone at 06:00");
    });
  });

  s.test("Vehicle check needed: unticked by default, ticked for a journey, carried to the Driver App (w2.178.0)", async (a) => {
    await atTime(NOW, async () => {
      const { env } = await fresh();
      const one = await act(env, { kind: "special", op: "save", name: "Vigil", date: "2027-01-08", church: "22:00", close: "18:00" });
      a.ok(one.ok, JSON.stringify(one));
      let v = (await J(await coord(env, { op: "load" }))).specials.find((x) => x.name === "Vigil");
      a.eq(v.check, false, "unticked by default");
      const two = await act(env, { kind: "special", op: "save", sid: v.id, name: "Trip to London", date: "2027-01-08", church: "22:00", close: "18:00", check: true });
      a.ok(two.ok, JSON.stringify(two));
      v = (await J(await coord(env, { op: "load" }))).specials.find((x) => x.id === v.id);
      a.eq(v.check, true, "ticked");
      await W.loadSpecials(env);
      a.eq(W.specialsForDrivers().find((x) => x.date === "2027-01-08").check, true, "the Driver App is told");
      a.eq(W.specialsForDrivers().find((x) => x.date === SP).check, false, "the Crossover asks for none");
    });
  });

  s.test("the run report's plan carries the night's own stops (w2.177.0)", async (a) => {
    await atTime(NOW, async () => {
      const { env } = await fresh();
      const add = await act(env, { kind: "special", op: "addstop", sid: "sp1", route: "North", stop: "Night Corner", after: "", time: "" });
      a.ok(add.ok, JSON.stringify(add));
      await W.loadSpecials(env);
      const plan = await W.dayPlanFor(env, SP);
      a.eq(plan.special, "Crossover");
      a.eq(JSON.stringify(plan.nightStops), JSON.stringify([{ id: "X1", route: "North", stop: "Night Corner", after: "" }]));
      a.eq((await W.dayPlanFor(env, "2027-01-03")).nightStops.length, 0, "a Sunday has none");
    });
  });

  s.test("Bus used already recorded for that bus and night: nobody is reminded", async (a) => {
    const REG = "YS70 PWE";
    let env, db, key;
    await atTime(NOW, async () => { ({ db, env } = await fresh()); key = await named(env, db, "Bro Moses"); });
    await atTime("2026-12-31T19:45:00Z", async () => {
      await post(env, { action: "trip", key, trip: { trip: "sp-t3", route: "North", driver: "Bro Moses", reg: REG, sunday: SP,
        events: [{ event: "start", at: Date.now() }] } });
      await db.prepare("INSERT INTO push_subs (endpoint, role, driver, route, made) VALUES ('https://push.example/moses', 'driver', 'Bro Moses', 'North', ?)")
        .bind(Date.now()).run();
    });
    await atTime("2026-12-31T23:50:00Z", async () => {
      const out = await post(env, { action: "busused", key, used: { id: "used-sp1", reg: REG, day: SP, miles: 57400,
        fuel: "3/8 tank", driver: "Bro Moses" } });
      a.ok(out.ok, JSON.stringify(out));
    });
    await atTime("2027-01-01T00:01:00Z", async () => {
      await W.closeFinishedRuns(env);
      await W.wakeUsedAsk(env);
      a.eq(db._one("SELECT last FROM push_subs WHERE endpoint='https://push.example/moses'").last, "", "already recorded");
    });
  });

  s.test("passengers: book reminders the day before and on the day at 12:00, only to phones with no seat; Your bus tonight after the close", async (a) => {
    let env, db;
    await atTime(NOW, async () => {
      ({ db, env } = await fresh());
      await J(await book(env, { date: SP, stopId: "N03", seats: 1 }));
      const pid = await W.passengerId(env, W.normalisePhone("07700 900111"));
      await db.prepare("INSERT INTO push_subs (endpoint, role, ref, pid, made) VALUES ('https://push.example/p1','passenger','dev1',?,?)").bind(pid, Date.now()).run();
      await db.prepare("INSERT INTO push_subs (endpoint, role, ref, pid, made) VALUES ('https://push.example/p2','passenger','dev2','',?)").bind(Date.now()).run();
    });
    const last = (e) => db._one("SELECT last FROM push_subs WHERE endpoint='" + e + "'").last;
    await atTime("2026-12-30T11:59:00Z", () => W.wakeSpecialPassengers(env));
    a.eq(last("https://push.example/p2"), "", "not before 12:00");
    await atTime("2026-12-30T12:00:30Z", async () => {
      await W.wakeSpecialPassengers(env);
      a.eq(last("https://push.example/p2"), "spbook|" + SP + "|1", "the day before");
      a.eq(last("https://push.example/p1"), "", "a phone with a seat is not nudged");
      const w = await W.pushWhat(env, "https://push.example/p2");
      a.eq(w.title, "Book your seat(s) for Crossover, Thu 31 Dec");
      a.eq(w.body, "Bookings close at 18:00 on Thu 31 Dec.");
    });
    await db.prepare("UPDATE push_subs SET last=''").run();
    await atTime("2026-12-30T12:30:00Z", () => W.wakeSpecialPassengers(env));
    a.eq(last("https://push.example/p2"), "", "once");
    await atTime("2026-12-31T12:05:00Z", async () => {
      await W.wakeSpecialPassengers(env);
      a.eq(last("https://push.example/p2"), "spbook|" + SP + "|2");
      const w = await W.pushWhat(env, "https://push.example/p2");
      a.eq(w.title, "Book your seat(s) for Crossover", "calm, as the Sunday's");
      a.eq(w.body, "Bookings close at 18:00 today.");
    });
    await atTime("2026-12-31T17:59:00Z", () => W.wakeSpecialPassengers(env));
    a.eq(last("https://push.example/p1"), "", "nothing before the close");
    await atTime("2026-12-31T18:00:30Z", async () => {
      await W.wakeSpecialPassengers(env);
      a.eq(last("https://push.example/p1"), "morn|" + SP + "|North", "Your bus tonight");
      a.eq(last("https://push.example/p2"), "spbook|" + SP + "|2", "no seat, nothing");
      const w = await W.pushWhat(env, "https://push.example/p1");
      a.ok(/^Your bus tonight at \d\d:\d\d$/.test(w.title), w.title);
    });
    await db.prepare("UPDATE push_subs SET last=''").run();
    await atTime("2026-12-31T18:10:00Z", () => W.wakeSpecialPassengers(env));
    a.eq(last("https://push.example/p1"), "", "once");
  });

  s.test("North off on the Crossover (w2.176.0): its passengers told once, no Your bus tonight, no new seats; South untouched; back on", async (a) => {
    let env, db;
    await atTime(NOW, async () => {
      ({ db, env } = await fresh());
      await J(await book(env, { date: SP, stopId: "N03", seats: 1 }));
      const pid = await W.passengerId(env, W.normalisePhone("07700 900111"));
      await db.prepare("INSERT INTO push_subs (endpoint, role, ref, pid, made) VALUES ('https://push.example/p1','passenger','dev1',?,?)").bind(pid, Date.now()).run();
      const bad = await act(env, { kind: "special", op: "status", sid: "sp1", mode: "East" });
      a.ok(!bad.ok, "an unknown mode is refused");
      const off = await act(env, { kind: "special", op: "status", sid: "sp1", mode: "North" });
      a.ok(off.ok, JSON.stringify(off));
      await W.loadSpecials(env);
      a.eq(W.specialList()[0].status, "North cancelled");
      a.ok(W.routeCancelled(await W.getRotaRow(env, SP), "North"), "North off on the night's row");
      a.ok(!W.routeCancelled(await W.getRotaRow(env, SP), "South"), "South runs");
      const load = await J(await coord(env, { op: "load" }));
      a.eq(load.specials[0].status, "North cancelled", "the Coordinator App reads it");
      const again = await J(await book(env, { ref: "dev9", phone: "07700 900999", date: SP, stopId: "N04", seats: 1 }));
      a.ok(!again.ok, "no new seat on North");
      a.eq(again.error, "The North bus is not running for Crossover.");
    });
    const last = (e) => db._one("SELECT last FROM push_subs WHERE endpoint='" + e + "'").last;
    await atTime("2026-12-28T10:00:00Z", async () => {
      await W.loadSpecials(env);
      await W.wakeCancelled(env);
      a.eq(last("https://push.example/p1"), "off|" + SP + "|North", "told the day it is called off");
      const w = await W.pushWhat(env, "https://push.example/p1");
      a.eq(w.title, "No bus to " + (await W.getStops(env, SP)).find((x) => x.id === "N03").stop + " on Thu 31 Dec");
      a.eq(w.body, "The North bus is not running for Crossover.");
    });
    await db.prepare("UPDATE push_subs SET last=''").run();
    await atTime("2026-12-28T10:05:00Z", async () => { await W.loadSpecials(env); await W.wakeCancelled(env); });
    a.eq(last("https://push.example/p1"), "", "once");
    await atTime("2026-12-31T18:00:30Z", async () => { await W.loadSpecials(env); await W.wakeSpecialPassengers(env); });
    a.eq(last("https://push.example/p1"), "", "no Your bus tonight on an off route");
    await atTime("2026-12-28T11:00:00Z", async () => {
      await W.loadSpecials(env);
      const on = await act(env, { kind: "special", op: "status", sid: "sp1", mode: "on" });
      a.ok(on.ok, JSON.stringify(on));
      await W.loadSpecials(env);
      a.ok(!W.routeCancelled(await W.getRotaRow(env, SP), "North"), "back on");
    });
  });

  s.test("a seat booked for someone by a coordinator on the night is said as booked, after its Sunday has gone by", async (a) => {
    await atTime("2026-12-28T10:00:00Z", async () => {
      const { db, env } = await fresh();
      const pid = await W.passengerId(env, W.normalisePhone("07700 900333"));
      await db.prepare("INSERT INTO push_subs (endpoint, role, ref, pid, made) VALUES ('https://push.example/p3','passenger','dev3',?,?)").bind(pid, Date.now()).run();
      const r = await act(env, { kind: "booking", op: "add", sunday: SP, stopId: "N03", seats: 2, phone: "07700 900333", home: true });
      a.ok(r.ok, JSON.stringify(r));
      const w = await W.pushWhat(env, "https://push.example/p3");
      a.eq(w.title, "2 seats have been booked for you for Thursday 31 Dec", JSON.stringify(w));
    });
  });

  s.test("the Coordinator App sees the night's runs; the run report knows the night", async (a) => {
    let env, db, key;
    await atTime(NOW, async () => { ({ db, env } = await fresh()); key = await named(env, db, "Bro Moses"); });
    await atTime("2026-12-31T19:45:00Z", async () => {
      await post(env, { action: "trip", key, trip: { trip: "sp-t4", route: "North", driver: "Bro Moses", reg: "YS70 PWE", sunday: SP,
        events: [{ event: "start", at: Date.now() }] } });
      const load = await J(await coord(env, { op: "load" }));
      a.eq(load.night && load.night.key, SP);
      a.eq(load.night.runs.North.driver, "Bro Moses");
      a.ok(load.night.runs.North.started && !load.night.runs.North.ended);
      a.eq(load.night.runs.North.arrival, "21:25");
      const plan = await W.dayPlanFor(env, SP);
      a.eq(plan.special, "Crossover");
      a.eq((await W.dayPlanFor(env, "2027-01-03")).special, "");
    });
  });

  s.test("a stop moved for the coming Sunday stays off the night's list", async (a) => {
    await atTime("2026-12-28T10:00:00Z", async () => {
      const { env } = await fresh();
      const raw = await W.getStopsRaw(env);
      const n03 = raw.find((x) => x.id === "N03");
      await W.cachePut(env, "stop_moves", { "2027-01-03": [{ id: "N03", to: "South", time: "10:20" }] }).run();
      const sp = W.specialList()[0];
      const night = await W.nightStops(env, sp);
      a.eq(night.find((x) => x.id === "N03").route, n03.route, "not moved on the night");
    });
  });

  s.test("the night's Church time changed after a seat was taken: the seat takes the new time, once", async (a) => {
    let env, db;
    await atTime(NOW, async () => {
      ({ db, env } = await fresh());
      await J(await book(env, { date: SP, stopId: "N03", seats: 1 }));
      await W.fitBookingsToStops(env);
    });
    const was = db._one("SELECT sched FROM bookings").sched;
    await atTime("2026-12-27T13:20:00Z", () => W.fitBookingsToStops(env));
    a.eq(db._one("SELECT sched FROM bookings").sched, was, "nothing changed, nothing moved");
    await atTime("2026-12-27T13:30:00Z", async () => {
      const sp = (await J(await coord(env, { op: "load" }))).specials[0];
      const r = await act(env, { kind: "special", op: "save", sid: sp.id, name: sp.name, date: sp.date, church: "21:35",
                                 closeDate: sp.closeDate, close: sp.close });
      a.ok(r.ok, JSON.stringify(r));
      await W.loadSpecials(env);
      await W.fitBookingsToStops(env);
    });
    await atTime("2026-12-27T13:45:00Z", async () => { await W.loadSpecials(env); await W.fitBookingsToStops(env); });
    const now = db._one("SELECT sched FROM bookings").sched;
    const min = (t) => +t.slice(0, 2) * 60 + +t.slice(3);
    a.eq(min(now) - min(was), 10, was + " -> " + now);
  });

  s.test("Sunday after 16:00: the Sunday after next opens in Bookings, as it can be booked", async (a) => {
    await atTime("2026-12-27T16:54:00Z", async () => {
      const { env } = await fresh();
      const ok = await J(await coord(env, { op: "bookings", sunday: "2027-01-10" }));
      a.ok(ok.ok, JSON.stringify(ok).slice(0, 200));
      const no = await J(await coord(env, { op: "bookings", sunday: "2027-01-17" }));
      a.ok(!no.ok, "three weeks out still refused");
    });
    await atTime("2026-12-27T15:00:00Z", async () => {
      const { env } = await fresh();
      a.ok(!(await J(await coord(env, { op: "bookings", sunday: "2027-01-10" }))).ok, "before 16:00, next Sunday only");
    });
  });

  /* w2.175.0 (Asim, 27 Dec 2026): Message from its own page goes to the
     passengers booked for that night, not the Sunday's. */
  s.test("Message on its own page reaches the night's booked phones only", async (a) => {
    await atTime(NOW, async () => {
      const { db, env } = await fresh();
      const r = await J(await book(env, { date: SP, stopId: "N03", seats: 1 }));
      a.ok(r.ok, JSON.stringify(r));
      await db.prepare("INSERT INTO push_subs (endpoint, p256dh, auth, role, ref, pid, made) VALUES (?,?,?,?,?,?,?)")
        .bind("https://push.test/sp", "p", "a", "passenger", "dev1", await W.passengerId(env, W.normalisePhone("07700 900111")), Date.now()).run();
      const box = async () => ((await W.cacheGet(env, W.coordBoxKey("https://push.test/sp"))) || []).map((m) => m.body);
      const sun = await act(env, { kind: "message", text: "Sunday word", to: ["booked"], route: "North" });
      a.ok(sun.ok, JSON.stringify(sun));
      const night = await act(env, { kind: "message", text: "Night word", to: ["booked"], route: "North", date: SP });
      a.ok(night.ok, JSON.stringify(night));
      const stop = await act(env, { kind: "message", text: "Stop word", to: ["booked"], stopId: "N03", date: SP });
      a.ok(stop.ok, JSON.stringify(stop));
      const got = await box();
      a.eq(got.indexOf("Sunday word"), -1, JSON.stringify(got));
      a.ok(got.indexOf("Night word") !== -1 && got.indexOf("Stop word") !== -1, JSON.stringify(got));
      const bad = await act(env, { kind: "message", text: "x", to: ["booked"], route: "North", date: "2027-01-08" });
      a.ok(!bad.ok, JSON.stringify(bad));
    });
  });

  /* w2.179.0 (Asim, 28 Dec 2026): Stops and bookings shows the earliest day,
     so the Driver App may ask the board for a special before the Sunday. */
  s.test("the board shows a special's counts and stops when asked, the run stays the Sunday's", async (a) => {
    await atTime(NOW, async () => {
      const { env } = await fresh();
      await J(await book(env, { date: SP, stopId: "N03", seats: 2 }));
      const ask = async (q) => J(await W.default.fetch(new Request("https://worker.test/?board=1&route=North" + q), env, {}));
      const sun = await ask("");
      a.ok(sun.date !== SP, "no date: the Sunday " + sun.date);
      a.ok(!(sun.counts || {}).N03, "the Sunday has no N03 booking");
      const sp = await ask("&date=" + SP);
      a.eq(sp.date, SP);
      a.eq((sp.counts || {}).N03, 2);
      a.eq((sp.stops || []).find((x) => x.route === "North" && x.arrival).time, "21:25");
      a.ok(sp.seats && sp.seats.North, JSON.stringify(sp.seats));
      a.eq((await J(await get(env))).runDay, sun.date, "the run day is unchanged");
      a.eq((await ask("&date=2027-01-08")).date, sun.date, "not a special: the Sunday");
    });
  });

  /* Asim, 28 Dec 2026 (w2.188.0): the driver keeps the night's list until
     06:00. Asim, 31 Dec 2026 (w2.227.0): Church Bus moves on early only
     when the buses are back and no drop-off is to come, else at its end; always to the coming Sunday, never the
     Sunday after (it showed 10 January at 22:03 on the Crossover). */
  s.test("after the night: the driver's list until 06:00; Church Bus keeps the event while a drop-off is to come, then the coming Sunday", async (a) => {
    let env, db;
    await atTime(NOW, async () => {
      ({ db, env } = await fresh());
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES ('Bro Moses','Driver','North',2,1,?)")
        .bind(await W.pinHashOf(env, "Bro Moses", "4321")).run();
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES ('Bro Tunde','Driver','South',3,1,?)")
        .bind(await W.pinHashOf(env, "Bro Tunde", "4321")).run();
      const sp = (await J(await coord(env, { op: "load" }))).specials[0];
      await act(env, { kind: "special", op: "save", sid: sp.id, name: sp.name, date: sp.date, church: sp.church,
                       closeDate: sp.closeDate, close: sp.close, north: "Bro Moses", south: "Bro Tunde" });
      await J(await book(env, { date: SP, stopId: "N03", seats: 2, home: true }));
    });
    const ask = () => W.default.fetch(new Request("https://worker.test/", { method: "POST",
      body: JSON.stringify({ token: "minibusapp", action: "specialpeople", who: { driver: "Bro Moses", pin: "4321", date: SP } }) }), env, {}).then(J);
    const dates = async () => { const o = await J(await get(env)); return { date: o.date, rolled: o.rolled, sunday: o.sunday, sundays: o.sundays, sp: (o.specials || []).map((x) => x.date) }; };
    const run = (rt, ev, t) => W.handleTrip(env, { trip: "t" + rt, route: rt, driver: rt === "North" ? "Bro Moses" : "Bro Tunde",
      reg: "YS70 PWE", sunday: SP, phone: "", events: [{ event: ev, at: Date.parse(t) }] });
    await atTime("2026-12-31T20:20:00Z", () => run("North", "start", "2026-12-31T20:20:00Z"));
    await atTime("2026-12-31T20:20:30Z", () => run("South", "start", "2026-12-31T20:20:30Z"));
    await atTime("2026-12-31T21:30:00Z", async () => {
      a.eq((await dates()).date, SP, "the booked bus still out: the Crossover stands");
      await run("North", "end", "2026-12-31T21:30:00Z");
      const d = await dates();
      a.eq(d.date, SP, "the booked route back, the service still on: the Crossover stands, " + JSON.stringify(d));
      a.eq(d.sunday, "2027-01-03", "its Sunday is the coming one");
      a.eq((d.sundays || [])[0], "2027-01-03", "the date list starts on 3 January, " + JSON.stringify(d.sundays));
      a.eq((await J(await coord(env, { op: "load" }))).open, "2027-01-03", "the Coordinator App books 3 January");
      /* The drop-off is the trip still to come. Without one, the buses back
         is the end of it: the coming Sunday, with no "buses are back". */
      const homes = await W.specialHomes(env, SP);
      for (const id of Object.keys(homes)) await W.specialHomeSet(env, SP, id, false);
      const d2 = await dates();
      a.eq(d2.date, "2027-01-03", "no drop-off, buses back: 3 January, " + JSON.stringify(d2));
      a.ok(!d2.rolled, "no \"buses are back\" line");
      for (const id of Object.keys(homes)) await W.specialHomeSet(env, SP, id, true);
      a.eq((await dates()).date, SP, "drop-off booked again: the Crossover");
    });
    await atTime("2026-12-31T23:59:00Z", async () => {
      a.eq((await dates()).date, SP, "23:59: still the Crossover");
    });
    await atTime("2027-01-01T00:00:30Z", async () => {
      const d = await dates();
      a.eq(d.date, "2027-01-03", "00:00: the coming Sunday, " + JSON.stringify(d));
      a.ok(!d.rolled, "no \"buses are back\" line");
      a.ok(d.sp.indexOf(SP) === -1, "the Crossover gone from the list");
    });
    await atTime("2027-01-01T01:30:00Z", async () => {
      const r = await ask();
      a.ok(r.ok && r.stops.length, "01:30: the driver still has the list, " + JSON.stringify(r).slice(0, 120));
    });
    await atTime("2027-01-01T06:00:30Z", async () => {
      a.eq((await ask()).error, "not on the live server", "06:00: gone");
    });
  });

  /* Asim, 28 Dec 2026 (w2.190.0): each event's own times. */
  s.test("Event ends: a Tarry night to 01:00 runs past midnight; a morning event starts early; kept when not sent", async (a) => {
    await atTime(NOW, async () => {
      const { env } = await fresh();
      const sp = (await J(await coord(env, { op: "load" }))).specials[0];
      const save = (x) => act(env, Object.assign({ kind: "special", op: "save", sid: sp.id, name: sp.name, date: sp.date, church: sp.church,
                                                  closeDate: sp.closeDate, close: sp.close }, x));
      await save({ ends: "01:00" });
      await W.loadSpecials(env);
      const one = W.specialList()[0];
      a.eq(one.ends, "01:00");
      a.eq(W.specialEnd(one).toISOString(), "2027-01-01T01:00:00.000Z", "next day");
      a.ok(!W.specialOver(one, Date.parse("2027-01-01T00:30:00Z")), "00:30 not over");
      a.ok(W.specialOver(one, Date.parse("2027-01-01T01:00:00Z")), "01:00 over");
      a.eq(W.spDayWord(SP), "tonight");
      await save({});
      await W.loadSpecials(env);
      a.eq(W.specialList()[0].ends, "01:00", "a save without the box keeps it");
      await save({ ends: "" });
      await W.loadSpecials(env);
      a.eq(W.specialEnd(W.specialList()[0]).toISOString(), "2027-01-01T00:00:00.000Z", "cleared: 00:00 as before");
      const bad = await save({ ends: "25:00" });
      a.ok(!bad.ok, JSON.stringify(bad));
      const morning = { key: "2027-01-02", church: "10:30", ends: "13:00" };
      a.eq(W.specialStart(morning).toISOString(), "2027-01-02T06:30:00.000Z", "four hours before Church");
      a.eq(W.specialEnd(morning).toISOString(), "2027-01-02T13:00:00.000Z", "same day");
      a.eq(W.specialStart({ key: SP, church: "21:25" }).toISOString(), "2026-12-31T12:00:00.000Z", "a night: 12:00 as before");
    });
  });

  /* Asim, 28 Dec 2026 (w2.191.0): a journey, e.g. Festival of Life. */
  s.test("Journey: one Church, Bus 1 fills first then Bus 2, then Bus full and one coordinator line; Bus 3 reopens", async (a) => {
    await atTime(NOW, async () => {
      const { db, env } = await fresh();
      const r = await act(env, { kind: "special", op: "save", name: "Festival of Life", date: "2027-01-08", church: "07:00",
                                 ends: "22:00", closeDate: "2027-01-07", close: "18:00", spKind: "journey", check: true });
      a.ok(r.ok !== false, JSON.stringify(r));
      await W.loadSpecials(env);
      const one = W.specialList().find((x) => x.key === "2027-01-08");
      a.eq(one.kind, "journey"); a.eq(one.northBus, "YS70 PWE"); a.eq(one.southBus, "NH56 FWP");
      const page = await J(await get(env, "&date=2027-01-08"));
      a.eq(page.stops.length, 1, "one Church");
      a.eq(page.stops[0].id, "JC");
      a.eq(page.stops[0].time, "07:00");
      a.ok(page.journey);
      const bk = (ref, phone, seats) => W.default.fetch(new Request("https://worker.test/", {
        method: "POST", body: JSON.stringify({ token: "minibusapp", action: "booking",
          booking: { ref, phone, date: "2027-01-08", stopId: "JC", seats, home: true } }) }), env, {});
      const b1 = await J(await bk("d1", "07700 900201", 12));
      a.eq(b1.mine.bus, "Bus 1"); a.eq(b1.mine.stopId, "JC");
      const b2 = await J(await bk("d2", "07700 900202", 6));
      a.eq(b2.mine.bus, "Bus 2", "16 seats on Bus 1: 6 more go on Bus 2");
      const b3 = await J(await bk("d3", "07700 900203", 4));
      a.eq(b3.mine.bus, "Bus 1", "4 still fit on Bus 1");
      const b4 = await J(await bk("d4", "07700 900204", 9));
      a.ok(!b4.ok && b4.error === "Bus full.", JSON.stringify(b4));
      /* Only once every bus is full (w2.192.0, audit of PRs 292-297). */
      a.ok(!/Festival of Life: Bus 1 and Bus 2 full/.test(JSON.stringify(db._rows("SELECT v FROM settings"))), "8 left on Bus 2: nobody told");
      const b6 = await J(await bk("d6", "07700 900206", 8));
      a.eq(b6.mine && b6.mine.bus, "Bus 2");
      const all = JSON.stringify(db._rows("SELECT v FROM settings"));
      a.ok(/Festival of Life: Bus 1 and Bus 2 full/.test(all), "coordinators told");
      const pid2 = await W.passengerId(env, W.normalisePhone("07700 900202"));
      const mine = await J(await W.default.fetch(new Request("https://worker.test/?bus=1&ref=d2&date=2027-01-08&pid=" + pid2), env, {}));
      a.eq(mine.mine && mine.mine.stopId, "JC"); a.eq(mine.mine && mine.mine.bus, "Bus 2");
      a.eq(mine.counts.JC, 30);
      const sp1 = (await J(await coord(env, { op: "load" }))).specials.find((x) => x.date === "2027-01-08");
      const r3 = await act(env, { kind: "special", op: "save", sid: sp1.id, name: sp1.name, date: sp1.date, church: "07:00",
                                  closeDate: "2027-01-07", close: "18:00", bus3: 12 });
      a.ok(r3.ok !== false, JSON.stringify(r3));
      await W.loadSpecials(env);
      const b5 = await J(await bk("d4", "07700 900204", 9));
      a.eq(b5.mine && b5.mine.bus, "Bus 3", JSON.stringify(b5));
      const v = (await J(await coord(env, { op: "load" }))).specials.find((x) => x.date === "2027-01-08");
      a.eq(v.kind, "journey"); a.eq(v.routes.Hired.booked, 9); a.eq(v.routes.North.booked, 16); a.eq(v.routes.South.booked, 14);
      a.eq(W.specialRunning(Date.parse("2027-01-08T08:00:00Z")), null, "no live run for a journey");
    });
  });

  return s;
}
