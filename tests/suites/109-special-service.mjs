/* A SPECIAL SERVICE. 27 December 2026. pages v1.248.0 · server w2.163.0.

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
  const s = new Suite("a special service beside the Sunday");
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
      a.ok(/^Thu 31 Dec, North\. Leave Church \d\d:\d\d\.$/.test(m1[0].body), m1[0].body);
      a.eq(m1[0].names.join(), "Bro Moses");
      await act(env, Object.assign({}, base, { north: "Bro Moses" }));
      a.eq(mails().length, 1, "the same name again tells nobody");
      await act(env, Object.assign({}, base, { north: "Bro Tunde" }));
      const m3 = mails().slice(1);
      a.eq(m3.map((m) => m.title + "|" + m.names.join()).sort().join(";"),
           "You are driving: Crossover|Bro Tunde;You are not driving: Crossover|Bro Moses");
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

  s.test("everything ends at 00:00: an open run is ended, and its driver is reminded once to key the parked mileage", async (a) => {
    const REG = "YS70 PWE";
    let env, db, key;
    await atTime(NOW, async () => {
      ({ db, env } = await fresh());
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES ('Bro Moses','Driver','North',2,1,?)")
        .bind(await W.pinHashOf(env, "Bro Moses", "4321")).run();
      const sp = (await J(await coord(env, { op: "load" }))).specials[0];
      await act(env, { kind: "special", op: "save", sid: sp.id, name: sp.name, date: sp.date, church: sp.church,
                       closeDate: sp.closeDate, close: sp.close, north: "Bro Moses" });
      key = await W.keyFor(env, "Bro Moses");
    });
    const post = (body) => W.default.fetch(new Request("https://worker.test/", { method: "POST",
      body: JSON.stringify(Object.assign({ token: "minibusapp" }, body)) }), env, {}).then(J);
    await atTime("2026-12-31T19:45:00Z", async () => {
      await post({ action: "check", key, check: { id: "spc1", reg: REG, level: "ok", driver: "Bro Moses", miles: "57363" } });
      await post({ action: "trip", key, trip: { trip: "sp-t2", route: "North", driver: "Bro Moses", reg: REG, sunday: SP,
        events: [{ event: "start", at: Date.now() }] } });
      await db.prepare("INSERT INTO push_subs (endpoint, role, driver, route, made) VALUES ('https://push.example/moses', 'driver', 'Bro Moses', 'North', ?)")
        .bind(Date.now()).run();
    });
    const lastOf = () => db._one("SELECT last FROM push_subs WHERE endpoint='https://push.example/moses'").last;
    await atTime("2026-12-31T23:59:00Z", async () => {
      await W.wakeParkAsk(env);
      a.eq(lastOf(), "", "no reminder before 00:00");
    });
    await atTime("2027-01-01T00:00:30Z", async () => {
      await W.closeFinishedRuns(env);
      a.ok((await W.tripState(env, SP, "North", "latest")).ended, "ended at 00:00");
      const open = (await W.parkedOpen(env)).filter((o) => o.reg === REG);
      a.eq(open.length, 1, "the parked mileage is owed");
      a.eq(open[0].driver, "Bro Moses");
      await W.wakeParkAsk(env);
      a.eq(lastOf(), "parkask|" + SP + "|" + REG + "|00:00", "reminded at 00:00");
    });
    await db.prepare("UPDATE push_subs SET last=''").run();
    for (const t of ["2027-01-01T00:15:00Z", "2027-01-01T14:00:00Z"]) {
      await atTime(t, () => W.wakeParkAsk(env));
      a.eq(lastOf(), "", "once only: " + t);
    }
    a.eq((await atTime("2027-01-01T10:00:00Z", () => W.parkedOpen(env))).filter((o) => o.reg === REG).length, 1, "still open next morning");
  });

  return s;
}
