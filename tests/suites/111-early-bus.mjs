/* AN EARLY BUS, 28 December 2026. server w2.182.0.

   Asim drove South on 27 Dec well ahead of the timetable and passengers were
   not told the minutes, where the bus was, or to be at their stop.
     A  the next BOOKED stop after a tap is always told (suite 14)
     B  Start trip clears what each phone was last told (suite 14)
     C  an early bus keeps its estimate while live location is answering
     D  "Be at your stop" from live location, about 2 minutes out, once */

import { join } from "node:path";
import { Suite } from "../lib/t.mjs";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday, seedBookings } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

const KEY = "2026-10-04";
const ME = "Bro Adrian";
const EXEC = "https://script.google.com/macros/s/LIVE/exec";
const at = (hhmm) => KEY + "T" + hhmm + ":00+01:00";
const T = (hhmm) => Date.parse(at(hhmm));
const FIX = { lat: 53.449, lng: -2.9363, acc: 20, age: 0 };

export default async function (root) {
  const s = new Suite("early bus");
  const G = installGlobals();
  const { mod: W } = await loadWorker(root);

  async function sub(db, stopId) {
    await db.prepare(
      "INSERT INTO push_subs (endpoint, p256dh, auth, role, ref, pid, driver, route, made, seen, fails, last) " +
      "VALUES (?,?,?,?,?,?,?,?,?,0,0,'')"
    ).bind("https://push.example/" + stopId, "p", "a", "passenger",
           "dev-" + stopId, "pid-" + stopId, "", "", Date.now()).run();
  }
  async function fresh() {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, KEY);
    await seedBookings(db, KEY, [{ route: "North", stopId: "N03", stop: "Litherland Rd" },
                                 { route: "North", stopId: "N08", stop: "Stanley Pk" }]);
    await sub(db, "N03"); await sub(db, "N08");
    await W.cachePut(env, "sheet_url", { url: EXEC }).run();
    await atTime(at("09:52"), () => W.handleTrip(env, { trip: "t1", route: "North", driver: ME,
      reg: "YS70 PWE", sunday: KEY, phone: "phoneA", events: [{ event: "start", at: T("09:52") }] }));
    return { db, env };
  }
  const board = (env, fix) => W.boardPayload(env, "North", "phoneA", ME, fix);
  function sheetSays(next, legs) {
    G.reset();
    G.reply((url, opts) => {
      if (url !== EXEC) return new Response("", { status: 201 });
      const q = JSON.parse(opts.body);
      const back = {};
      for (const l of q.legs || []) if (legs && legs[l.key] !== undefined) back[l.key] = { sec: legs[l.key], traffic: true };
      return new Response(JSON.stringify({ ok: true, next: { sec: next, traffic: true }, legs: back }), { status: 200 });
    });
  }
  const pushedTo = (id) => G.calls.filter((c) => c.url === "https://push.example/" + id).length;

  s.test("D: two minutes from the next booked stop by live location, its phones are woken", async (a) => {
    const { env, db } = await fresh();
    sheetSays(90, { "N03>N08": 900 });
    await atTime(at("10:10"), () => board(env, FIX));
    a.eq(pushedTo("N03"), 1, "Litherland Rd told");
    a.eq(pushedTo("N08"), 0, "Stanley Pk is not next");
    const row = db._one("SELECT * FROM push_subs WHERE ref=?", "dev-N03");
    a.has(row.last, "near|", "woken for being near");
    const p = await atTime(at("10:10"), () => W.pushWhat(env, row.endpoint));
    a.has(p.title, "Be at your stop", "the words say what to do");
  });

  s.test("D: once per stop, not on every poll", async (a) => {
    const { env } = await fresh();
    sheetSays(90, {});
    await atTime(at("10:10"), () => board(env, FIX));
    await atTime("2026-10-04T10:11:10+01:00", () => board(env, { lat: 53.4495, lng: -2.937, acc: 20, age: 0 }));
    a.eq(pushedTo("N03"), 1);
  });

  s.test("D: ten minutes away, nobody is woken", async (a) => {
    const { env } = await fresh();
    sheetSays(600, {});
    await atTime(at("10:10"), () => board(env, FIX));
    a.eq(pushedTo("N03"), 0);
  });

  s.test("D: no live location, nothing from the timetable alone", async (a) => {
    const { env } = await fresh();
    sheetSays(90, {});
    await atTime(at("10:23"), () => board(env, null));
    a.eq(pushedTo("N03"), 0);
  });

  s.test("C: far ahead of the timetable, the estimate stands while live location answers", async (a) => {
    const { env } = await fresh();
    /* Litherland Rd is due 10:24; marked at 10:02, over 20 minutes early. */
    await atTime(at("10:02"), () => W.handleTrip(env, { trip: "t1", route: "North", driver: ME,
      reg: "YS70 PWE", sunday: KEY, phone: "phoneA", events: [{ event: "picked", stopId: "N03", at: T("10:02") }] }));
    const before = await atTime(at("10:03"), () => W.tripPayload(env, "dev-N08", "", "", "pid-N08"));
    a.eq(before.mine, "wild", "no live location: the early limit still guards a wrong tap");
    sheetSays(900, {});
    const fixN03 = { lat: 53.450731, lng: -2.987178, acc: 15, age: 0 };
    await atTime(at("10:03"), () => board(env, fixN03));
    const p = await atTime(at("10:03"), () => W.tripPayload(env, "dev-N08", "", "", "pid-N08"));
    a.eq(p.mine, "eta", "from where the bus is");
    a.eq(p.etaWords, "10:18", "10:03 plus 15 minutes");
  });

  return s;
}
