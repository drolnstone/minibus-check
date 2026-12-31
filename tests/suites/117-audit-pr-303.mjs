/* AUDIT OF PR 303. 28 December 2026. pages v1.276.0 · server w2.198.0 · sheet v1.172.0.

   Asim: "Go". The driver's "seat added" line says what changed, not the whole
   booking: extra seats only, a stop change as "moved from", nothing on a
   retried tap; and it is emailed when no Driver App takes it. Resilience:
   the 18:00 lines are sent late up to 15 min before the first departure;
   Remember your bus up to 30 min late; a missed Bus used ask catches up; a
   push refused with a server error is tried once more. The clock is fixed
   in every check. */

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
  const s = new Suite("audit PR 303: seat added says what changed, emailed if not heard");
  const G = installGlobals();
  const { mod: W } = await loadWorker(root);
  const J = async (r) => JSON.parse(await r.text());

  async function fresh(sun) {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, sun || SUN, { north: "Bro Moses", south: "Bro Tunde" });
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
  const act = (env, a) => coord(env, { op: "act", act: Object.assign({ id: "a303-" + (++n) }, a) });
  const book = (env, ref, phone, b) => post(env, { action: "booking", booking: Object.assign({ ref, phone }, b) });
  async function passenger(env, db, ref, phone, ep) {
    const pid = await W.passengerId(env, W.normalisePhone(phone));
    await db.prepare("INSERT INTO push_subs (endpoint, role, ref, pid, made) VALUES (?,'passenger',?,?,?)").bind(ep, ref, pid, Date.now()).run();
  }
  const lastOf = (db, ep) => db._one("SELECT last FROM push_subs WHERE endpoint=?", ep).last;
  const tripPost = async (env, who, route, tid, day, ev) => post(env, { action: "trip", key: await W.keyFor(env, who),
    trip: { trip: tid, route, driver: who, reg: route === "North" ? "YS70 PWE" : "NH56 FWP", sunday: day,
            events: [Object.assign({ at: Date.now() }, ev)] } });
  async function named(env) {
    await W.loadSpecials(env);
    const sp = (await coord(env, { op: "load" })).specials[0];
    await act(env, { kind: "special", op: "save", sid: sp.id, name: sp.name, date: sp.date, church: sp.church,
                     closeDate: sp.closeDate, close: sp.close, north: "Bro Moses", south: "Bro Tunde" });
  }
  const box = async (env, who) => ((await W.cacheGet(env, W.coordBoxKey("https://push.example/d/" + who))) || []);

  const fs = await import("node:fs");
  const page = fs.readFileSync(join(root, "index.html"), "utf8");
  const gs = fs.readFileSync(join(root, "Code.gs"), "utf8");
  const added = async (env, who) => (await box(env, who)).filter((x) => /added|moved from/.test(x.title));
  async function night() {
    let env, db;
    await atTime("2026-12-28T13:00:00Z", async () => { ({ db, env } = await fresh()); await named(env); });
    return { env, db };
  }

  s.test("More seats for a number already booked: only the extra seats told", async (a) => {
    const { env } = await night();
    await atTime("2026-12-31T17:00:00Z", () => act(env, { kind: "booking", op: "add", sunday: SP, stopId: "N03", seats: 1, phone: "07700 900111" }));
    await atTime("2026-12-31T19:00:00Z", () => act(env, { kind: "booking", op: "add", sunday: SP, stopId: "N03", seats: 2, phone: "07700 900111" }));
    const m = await added(env, "Bro Moses");
    a.eq(m.length, 1, JSON.stringify(m));
    a.ok(/: 1 seat added$/.test(m[0].title), m[0].title);
    a.eq(m[0].body, "North. 2 booked.");
    await atTime("2026-12-31T19:05:00Z", () => act(env, { kind: "booking", op: "add", sunday: SP, stopId: "N03", seats: 2, phone: "07700 900111" }));
    await atTime("2026-12-31T19:06:00Z", () => act(env, { kind: "booking", op: "add", sunday: SP, stopId: "N03", seats: 1, phone: "07700 900111" }));
    a.eq((await added(env, "Bro Moses")).length, 1, "same or fewer seats: nothing more");
  });

  s.test("A retried tap is told once", async (a) => {
    const { env } = await night();
    const one = { id: "a303-retry", kind: "booking", op: "add", sunday: SP, stopId: "N01", seats: 2, phone: "07700 900112" };
    await atTime("2026-12-31T19:00:00Z", () => act(env, one));
    await atTime("2026-12-31T19:00:20Z", () => act(env, one));
    const m = await added(env, "Bro Moses");
    a.eq(m.length, 1, JSON.stringify(m));
    a.ok(/: 2 seats added$/.test(m[0].title), m[0].title);
  });

  s.test("Moved to another stop on the route: said as moved, not added", async (a) => {
    const { env } = await night();
    await atTime("2026-12-31T17:00:00Z", () => act(env, { kind: "booking", op: "add", sunday: SP, stopId: "N03", seats: 1, phone: "07700 900111" }));
    await atTime("2026-12-31T19:00:00Z", () => act(env, { kind: "booking", op: "add", sunday: SP, stopId: "N01", seats: 1, phone: "07700 900111" }));
    const m = await added(env, "Bro Moses");
    a.eq(m.length, 1, JSON.stringify(m));
    a.ok(/: 1 seat, moved from .+$/.test(m[0].title) && !/added/.test(m[0].title), m[0].title);
    a.eq(m[0].body, "North. 1 booked.");
  });

  s.test("Moved to the other route: the new route's driver told it is added", async (a) => {
    const { env } = await night();
    await atTime("2026-12-31T17:00:00Z", () => act(env, { kind: "booking", op: "add", sunday: SP, stopId: "N03", seats: 1, phone: "07700 900111" }));
    await atTime("2026-12-31T19:00:00Z", () => act(env, { kind: "booking", op: "add", sunday: SP, stopId: "S02", seats: 1, phone: "07700 900111" }));
    const m = await added(env, "Bro Tunde");
    a.eq(m.length, 1, JSON.stringify(m));
    a.ok(/: 1 seat added$/.test(m[0].title), m[0].title);
    a.eq((await added(env, "Bro Moses")).length, 0, "not on the road: North not told");
  });

  s.test("No Driver App took it: emailed", async (a) => {
    const { env, db } = await night();
    await db.prepare("DELETE FROM push_subs WHERE driver=?").bind("Bro Moses").run();
    await atTime("2026-12-31T19:00:00Z", () => act(env, { kind: "booking", op: "add", sunday: SP, stopId: "N01", seats: 1, phone: "07700 900112" }));
    const mails = db._rows("SELECT body FROM coord_actions WHERE kind='mail'").map((r) => JSON.parse(r.body))
      .filter((b) => /added/.test(b.title));
    a.eq(mails.length, 1, JSON.stringify(mails));
    a.eq(mails[0].names.join(","), "Bro Moses");
  });

  const tick = (env) => W.default.scheduled({}, env, { waitUntil() {} });
  async function booked() {
    let env, db;
    await atTime("2026-12-28T13:00:00Z", async () => {
      ({ db, env } = await fresh());
      await named(env);
      await book(env, "dev1", "07700 900111", { date: SP, stopId: "N03", seats: 1, home: true });
      await passenger(env, db, "dev1", "07700 900111", "https://push.example/p1");
    });
    return { env, db };
  }

  s.test("Server back at 19:50 after a stop at close: the 18:00 lines still go", async (a) => {
    const { env, db } = await booked();
    await atTime("2026-12-31T19:50:01Z", () => tick(env));
    a.eq(lastOf(db, "https://push.example/p1"), "morn|" + SP + "|North", "passenger told late");
    a.ok((await box(env, "Bro Moses")).some((x) => /You are driving tonight/.test(x.title)), "driver told late");
  });

  s.test("Back only within 15 min of the first (planned) departure: not sent", async (a) => {
    const { env, db } = await booked();
    /* The night's plan from booked stops (w2.209.0) sets the departure. */
    let at = "";
    await atTime("2026-12-31T18:00:30Z", async () => {
      await W.sweepDayPlan(env);
      const sp = W.specialList().find((x) => x.key === SP);
      const dep = (await W.nightStops(env, sp)).find((x) => x.route === "North" && x.depart).time;
      const m = Number(dep.slice(0, 2)) * 60 + Number(dep.slice(3)) - 14;
      at = "2026-12-31T" + String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0") + ":01Z";
    });
    await atTime(at, () => tick(env));
    a.eq(lastOf(db, "https://push.example/p1"), "", "passenger not told");
    a.ok(!(await box(env, "Bro Moses")).some((x) => /You are driving tonight/.test(x.title)), "driver not told");
  });

  s.test("Remember your bus up to 30 min late, not after", async (a) => {
    for (const [iso, want] of [["2027-01-01T00:25:00Z", "after|" + SP + "|North"], ["2027-01-01T00:31:00Z", ""]]) {
      const { env, db } = await booked();
      await atTime("2026-12-31T20:17:00Z", () => tripPost(env, "Bro Moses", "North", "x-n", SP, { event: "start" }));
      await db.prepare("UPDATE push_subs SET last=''").run();
      await atTime(iso, () => W.wakeAfterService(env));
      a.eq(lastOf(db, "https://push.example/p1"), want, iso);
    }
  });

  s.test("Parked mileage ask: missed at 00:00 and 00:30, asked once at 00:45; not after 02:30", async (a) => {
    for (const [iso, want] of [["2027-01-01T00:45:00Z", 1], ["2027-01-01T02:31:00Z", 0]]) {
      const { env, db } = await booked();
      await atTime("2026-12-31T20:17:00Z", () => tripPost(env, "Bro Moses", "North", "x-n", SP, { event: "start" }));
      await atTime("2026-12-31T21:30:00Z", () => tripPost(env, "Bro Moses", "North", "x-n", SP, { event: "end" }));
      await atTime(iso, () => W.wakeUsedAsk(env));
      await atTime(iso, () => W.wakeUsedAsk(env));
      a.eq(db._one("SELECT count(*) AS n FROM settings WHERE k LIKE 'parkask:%@%'").n, want, iso);
      if (want) a.eq(lastOf(db, "https://push.example/d/Bro Moses"), "parkask|" + SP + "|YS70 PWE|end30", "the second ask, once");
    }
  });

  s.test("A push refused with a server error is tried once more", async (a) => {
    const { env, db } = await booked();
    G.reset();
    const real = globalThis.fetch;
    let failed = 0;
    globalThis.fetch = async (url, opts) => {
      if (String(url) === "https://push.example/p1" && !failed) { failed = 1; G.calls.push({ url: String(url), opts: opts || {} }); return new Response("", { status: 503 }); }
      return real(url, opts);
    };
    try { await atTime("2026-12-31T18:00:01Z", () => tick(env)); } finally { globalThis.fetch = real; }
    a.eq(lastOf(db, "https://push.example/p1"), "morn|" + SP + "|North", "delivered on the second try");
    a.eq(G.calls.filter((c) => c.url === "https://push.example/p1").length, 2, "two tries");
  });

  s.test("Sunday: server back at 09:20 after a stop at 06:58: Your bus today and You are driving today still go; not after 09:30", async (a) => {
    for (const [iso, want] of [["2027-01-03T09:20:01Z", true], ["2027-01-03T09:31:01Z", false]]) {
      let env, db;
      await atTime("2026-12-29T10:00:00Z", async () => {
        ({ db, env } = await fresh()); await W.loadSpecials(env);
        await book(env, "dev1", "07700 900111", { date: SUN, stopId: "N03", seats: 1 });
        await passenger(env, db, "dev1", "07700 900111", "https://push.example/p1");
      });
      await atTime(iso, () => tick(env));
      a.eq(/^morn/.test(lastOf(db, "https://push.example/p1")), want, "passenger " + iso);
      a.eq((await box(env, "Bro Moses")).some((x) => /You are driving today/.test(x.title)) ||
           /^duty/.test(db._one("SELECT last FROM push_subs WHERE endpoint=?", "https://push.example/d/Bro Moses").last || ""), want, "driver " + iso);
    }
  });

  return s;
}
