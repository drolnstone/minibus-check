/* THE GRID. 28 December 2026, audit PR 1-304, Asim: "My goal is about
   anytime, anywhere, any route, any setting."

   Every change somebody can make (coordinator, driver, passenger), at every
   point of the day (bookings open, closed, run out, run ended, after
   service), on every kind of day (Sunday, Sunday with two trips, a night
   event, a day event, a journey), with both routes running or North called
   off. For each cell the real server is set to that moment, the change is
   made, and the clock runs on 30 minutes, a minute at a time. The same
   moment is also run with no change (the control), so what the change
   itself sent is the difference.

   Four checks on every cell:
     A. Answered: ok, or refused with words a person can read.
     B. Sent once: the same tap sent again sends nothing more.
     C. Nobody hears the same thing twice.
     D. Told or refused: a change that alters a booked run after bookings
        close tells somebody on it (a passenger or its driver), or is
        refused. A silence is listed; only silences Asim has ruled on pass.
     E. A driver's cover request reaches a coordinator, sheet or no sheet.

       node tests/grid/grid.mjs            the whole grid, a report
       node tests/grid/grid.mjs sun night  only those days                   */

import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { makeDB } from "../lib/d1.mjs";
import { loadWorker, env as makeEnv, installGlobals } from "../lib/worker.mjs";
import { seedSunday, STOPS } from "../lib/seed.mjs";
import { atTime } from "../lib/clock.mjs";

process.env.TZ = "Europe/London";
const PIN = "1234";
const MIN = 60000;
const iso = (ms) => new Date(ms).toISOString();

/* The days. Times are UTC instants (London is UTC in winter). */
export const DAYS = {
  sun:   { key: "2027-01-03", kind: "sunday", setup: "2027-01-01T12:00:00Z",
           phases: { open: "2027-01-02T12:00:00Z", dawn: "2027-01-03T03:00:00Z", early: "2027-01-03T06:30:00Z", closed: "2027-01-03T07:30:00Z", running: "2027-01-03T10:30:00Z",
                     ended: "2027-01-03T11:30:00Z", after: "2027-01-03T14:30:00Z" },
           starts: { North: "2027-01-03T09:50:00Z", South: "2027-01-03T09:45:00Z" } },
  split: { key: "2027-01-03", kind: "sunday", split: true, setup: "2027-01-01T12:00:00Z",
           phases: { open: "2027-01-02T12:00:00Z", dawn: "2027-01-03T03:00:00Z", early: "2027-01-03T06:30:00Z", closed: "2027-01-03T07:30:00Z", running: "2027-01-03T10:30:00Z",
                     ended: "2027-01-03T12:40:00Z", after: "2027-01-03T14:30:00Z" },
           starts: { North: "2027-01-03T09:50:00Z", South: "2027-01-03T09:45:00Z" } },
  night: { key: "2026-12-31", kind: "special", sp: "sp1", setup: "2026-12-28T13:00:00Z", book: "2026-12-30T12:00:00Z",
           phases: { dayof: "2026-12-31T09:00:00Z", open: "2026-12-31T12:00:00Z", closed: "2026-12-31T19:00:00Z", running: "2026-12-31T20:55:00Z",
                     ended: "2026-12-31T21:45:00Z", after: "2027-01-01T00:40:00Z" },
           starts: { North: "2026-12-31T20:17:00Z", South: "2026-12-31T20:25:00Z" } },
  day:   { key: "2027-01-06", kind: "special", setup: "2027-01-02T12:00:00Z",
           save: { name: "Day service", date: "2027-01-06", church: "11:00", closeDate: "2027-01-05", close: "18:00", ends: "13:00" },
           phases: { open: "2027-01-05T12:00:00Z", dayof: "2027-01-06T06:00:00Z", closed: "2027-01-06T08:00:00Z", running: "2027-01-06T10:30:00Z",
                     ended: "2027-01-06T11:30:00Z", after: "2027-01-06T13:40:00Z" },
           starts: { North: "2027-01-06T09:50:00Z", South: "2027-01-06T09:50:00Z" } },
  journey: { key: "2027-01-09", kind: "journey", setup: "2027-01-02T12:00:00Z",
           save: { name: "Festival of Life", date: "2027-01-09", church: "07:00", closeDate: "2027-01-07", close: "18:00", ends: "22:00", spKind: "journey" },
           phases: { open: "2027-01-07T12:00:00Z", closed: "2027-01-08T12:00:00Z", dayof: "2027-01-09T04:00:00Z", running: "2027-01-09T08:00:00Z",
                     after: "2027-01-09T22:40:00Z" } }
};

/* Who is who. Bro Asim makes the coordinator's changes and drives nothing;
   Pst Kehinde is the other coordinator. */
const DRIVERS = { North: "Bro Moses", South: "Bro Adebola" };
const PASS = [["P1", "07700 900111", "N03", 1], ["P2", "07700 900112", "S03", 2], ["P3", "07700 900113", "N05", 1]];

/* The changes. day(d) says where it applies; affects marks a change to a
   booked run, for check D. */
export const ACTIONS = [
  { id: "seat-add", who: "coordinator", affects: true, day: () => true },
  { id: "seat-move", who: "coordinator", affects: true, day: (d) => d.kind !== "journey" },
  { id: "seat-cancel", who: "coordinator", affects: true, day: () => true },
  { id: "driver-change", who: "coordinator", affects: true, day: () => true },
  { id: "bus-change", who: "coordinator", affects: true, day: () => true },
  { id: "call-off", who: "coordinator", affects: true, day: () => true },
  { id: "put-back", who: "coordinator", affects: true, day: () => true, needsOff: true },
  /* On a Sunday this is the Bus Stops timetable: after the 06:00 close the
     day runs on its plan, so today's passengers are not told (Asim's rule). */
  { id: "time-change", who: "coordinator", affects: (d) => d.kind !== "sunday", day: () => true },
  { id: "stop-move", who: "coordinator", affects: true, day: (d) => d.kind === "sunday" },
  { id: "stop-add", who: "coordinator", affects: false, day: (d) => d.kind === "special" },
  { id: "message", who: "coordinator", affects: true, day: () => true },
  { id: "p-book", who: "passenger", affects: false, day: () => true },
  { id: "p-cancel", who: "passenger", affects: false, day: () => true },
  /* Must reach a coordinator even with the sheet down (this grid has no sheet). */
  { id: "cover-ask", who: "driver", affects: false, coord: true, day: (d) => d.kind === "sunday" },
  { id: "start", who: "driver", affects: false, day: (d) => d.kind !== "journey" },
  { id: "bus-used", who: "driver", affects: false, day: () => true },

  /* HAND OVER DURING A RUN (grid, part two). Only today's Sunday run can
     be handed over; on any other day it must be refused in words. tell:
     who must hear of it. */
  { id: "hand-over", who: "coordinator", affects: true, tell: ["Bro Tunde"], day: () => true },
  { id: "hand-morning", who: "coordinator", affects: true, tell: ["Bro Tunde"], day: () => true },
  { id: "hand-ask", who: "driver", affects: false, coord: true, day: () => true },
  { id: "hand-yes", who: "coordinator", pre: "hand-ask", affects: true, tell: ["Bro Tunde"], day: () => true },
  { id: "hand-no", who: "coordinator", pre: "hand-ask", affects: false, tell: ["Bro Moses"], day: () => true },

  /* VEHICLE CHECKS AND DEFECTS. A walkaround that finds something reaches
     a coordinator, sheet or no sheet; the stop shows the same everywhere. */
  { id: "check-ok", who: "driver", affects: false, day: () => true },
  { id: "check-advisory", who: "driver", affects: false, coord: true, day: () => true },
  { id: "check-defect", who: "driver", affects: false, coord: true, day: () => true },
  { id: "check-stop", who: "driver", affects: false, coord: true, day: () => true },
  { id: "authorise", who: "coordinator", pre: "check-stop", affects: false, day: () => true },
  { id: "defect-close", who: "coordinator", affects: false, day: () => true },

  /* THE ROTA PLAN, COVER AND SWAPS. A driver's request reaches a
     coordinator; the answer reaches the driver, and a cover named reaches
     the cover, sheet or no sheet. */
  { id: "plan-save", who: "coordinator", affects: false, tell: ["Bro Tunde", "Bro Moses"], day: () => true },
  { id: "cover-yes", who: "coordinator", pre: "cover-ask", affects: false, tell: ["Bro Moses", "Bro Tunde"], day: (d) => d.kind === "sunday" },
  { id: "cover-no", who: "coordinator", pre: "cover-ask", affects: false, tell: ["Bro Moses"], day: (d) => d.kind === "sunday" },
  { id: "swap-ask", who: "driver", affects: false, coord: true, day: (d) => d.kind === "sunday" },
  { id: "swap-yes", who: "coordinator", pre: "swap-ask", affects: false, tell: ["Bro Moses"], day: (d) => d.kind === "sunday" }
];
/* PUT TO ASIM, NOT YET RULED. What the grid found where his rules do not
   say what should happen. Listed, reported apart, and not counted as a
   fault until he answers; then each one is either fixed or ruled fine and
   taken off. */
export const ASKED = [
];
export const AREAS = {
  server: ["seat-add", "seat-move", "seat-cancel", "driver-change", "bus-change", "call-off", "put-back", "time-change",
           "stop-move", "stop-add", "message", "p-book", "p-cancel", "cover-ask", "start", "bus-used"],
  hand: ["hand-over", "hand-morning", "hand-ask", "hand-yes", "hand-no"],
  checks: ["check-ok", "check-advisory", "check-defect", "check-stop", "authorise", "defect-close"],
  rota: ["plan-save", "cover-yes", "cover-no", "swap-ask", "swap-yes"]
};

export async function runGrid(root, opts) {
  const o = opts || {};
  const G = installGlobals();
  const { mod: W } = await loadWorker(root);
  /* H. A FAILED PUSH IS TRIED AGAIN (audit PR 313, Asim: "proceed"). With
     o.fail, every alert's first push to each phone fails (the whole minute,
     the server's own quick retry too) and works from the next minute. Each
     one must still arrive, unless a newer alert to that phone replaced it,
     and nobody may hear the same thing twice. */
  let failCtx = null;
  if (o.fail) {
    const inner = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      const u = String(url);
      if (failCtx && u.startsWith("https://push.example/")) {
        const row = failCtx.db._one("SELECT last FROM push_subs WHERE endpoint=?", u);
        const k = u + "|" + (row ? row.last : "");
        const m = Math.floor(Date.now() / MIN);
        if (!(k in failCtx.first)) failCtx.first[k] = m;
        if (failCtx.first[k] === m) { failCtx.failed.push({ k, u, m }); return new Response("", { status: 503 }); }
        failCtx.ok.push({ k, u, m });
      }
      return inner(url, opts);
    };
    /* The server's own half-second retry, at once: the minute fails anyway. */
    const st = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...rest) => st(fn, ms === 500 ? 0 : ms, ...rest);
  }
  const J = async (r) => JSON.parse(await r.text());

  async function build(d) {
    const db = makeDB(join(root, "server", "schema.sql"));
    const env = makeEnv(db);
    await seedSunday(db, "2027-01-03", { north: DRIVERS.North, south: DRIVERS.South });
    for (const [who, role] of [["Bro Asim", "Coordinator"], ["Pst Kehinde", "Minister in Charge"],
                               ["Bro Moses", "Driver"], ["Bro Adebola", "Driver"], ["Bro Tunde", "Driver"]]) {
      await db.prepare("INSERT INTO drivers (name, role, route, ord, active, pin_hash) VALUES (?,?,'North',1,1,?)")
        .bind(who, role, await W.pinHashOf(env, who, PIN)).run();
      await db.prepare("INSERT INTO push_subs (endpoint, role, driver, made, app) VALUES (?, 'driver', ?, ?, ?)")
        .bind("https://push.example/d/" + who, who, Date.now(), role === "Driver" ? "driver" : "coord").run();
    }
    await W.cachePut(env, "auth_rules", { roles: ["coordinator", "minister in charge"], sameHandBothWays: true }).run();
    /* The Bus Stops tab as the sheet hands it over, so a stop can be changed. */
    const TYPE = { depart: "Depart", pickup: "Pickup", arrival: "Arrival" };
    /* The Rota tab as the sheet leaves it on the server: Bro Moses North,
       Bro Adebola South, every Sunday from twelve weeks back. The Driver
       App reads this; the coordinator's changes are laid over it. */
    const rows = [];
    for (let w = -12; w <= 110; w++) {
      const k = W.keyAddWeeks("2027-01-03", w);
      rows.push({ date: k, primary: DRIVERS.North, actual: DRIVERS.North, status: "Confirmed", primary2: DRIVERS.South, actual2: "",
                  notes: "", northBus: "YS70 PWE", southBus: "NH56 FWP", swaps: [], locked: false, lockNote: "", requests: [] });
      if (k !== "2027-01-03" && w >= -1 && w <= 8) {
        await db.prepare("INSERT OR REPLACE INTO rota (sunday, north, north_cover, north_bus, south, south_cover, south_bus, status, notes) VALUES (?,?,'',?,?,'',?,'Confirmed','')")
          .bind(k, DRIVERS.North, "YS70 PWE", DRIVERS.South, "NH56 FWP").run();
      }
    }
    await W.cachePut(env, "cache_rota", { builtAt: Date.now(), from: W.keyAddWeeks("2027-01-03", -12), to: W.keyAddWeeks("2027-01-03", 110),
      payload: { ok: true, rows, openDefects: { "YS70 PWE": [{ reg: "YS70 PWE", item: "Wiper blades", crit: false, note: "Smearing",
                   kind: "Advisory", date: "2026-12-27", checkId: "chk-old", status: "Open" }] },
                 drivers: [["Bro Asim", "Coordinator"], ["Pst Kehinde", "Minister in Charge"], ["Bro Moses", "Driver"],
                           ["Bro Adebola", "Driver"], ["Bro Tunde", "Driver"]].map(([name, role]) => ({ name, role, hasPin: true })),
                 stops: STOPS.map((x) => ({ route: x.route, id: x.id, time: x.time, stop: x.stop, arrival: x.kind === "arrival",
                                            depart: x.kind === "depart", lat: x.lat, lng: x.lng })) } }).run();
    const old = { checkId: "chk-old", reg: "YS70 PWE", date: "2026-12-27", driver: DRIVERS.North, item: "Wiper blades", crit: false,
                  found: "Smearing", status: "Open", action: "", kind: "Advisory" };
    old.key = W.defectKeyOf(old);
    await W.cachePut(env, "coord_shelf", { builtAt: Date.now(), readAt: Date.now(), requests: [], defects: [old],
      stops: STOPS.map((x) => ({ id: x.id, route: x.route, time: x.time, stop: x.stop, postcode: "L4 1AA", where: "", active: true,
                                 type: TYPE[x.kind], lat: x.lat, lng: x.lng, hasPin: true })) }).run();
    for (const [ref, ph] of PASS.concat([["P4", "07700 900114"], ["P5", "07700 900115"], ["P6", "07700 900116"]])) {
      const pid = await W.passengerId(env, W.normalisePhone(ph));
      await db.prepare("INSERT INTO push_subs (endpoint, role, ref, pid, made) VALUES (?,'passenger',?,?,?)")
        .bind("https://push.example/" + ref, ref, pid, Date.now()).run();
    }
    return { db, env };
  }
  const post = (env, b) => W.default.fetch(new Request("https://worker.test/", { method: "POST",
    body: JSON.stringify(Object.assign({ token: "minibusapp" }, b)) }), env, {}).then(J);
  const coord = (env, b, who) => post(env, Object.assign({ action: "coord", who: who || "Bro Asim", pin: PIN }, b));
  const act = (env, a, id, who) => coord(env, { op: "act", act: Object.assign({ id }, a) }, who);
  let seq = 0;
  const book = (env, ref, phone, b) => post(env, { action: "booking", booking: Object.assign({ ref, phone }, b) });
  const stopFor = (d, rt) => d.kind === "journey" ? "JC" : rt === "North" ? "N03" : "S03";

  async function sp(env, d) {
    await W.loadSpecials(env);
    const l = (await coord(env, { op: "load" })).specials || [];
    return l.find((x) => x.date === d.key) || null;
  }

  /* One day set up: event saved and named, three bookings, as at setup. */
  async function setupDay(name, routeOff) {
    const d = DAYS[name];
    const { db, env } = await build(d);
    await atTime(d.setup, async () => {
      if (d.kind !== "sunday") {
        await W.loadSpecials(env);
        const had = d.sp ? (await coord(env, { op: "load" })).specials.find((x) => x.id === d.sp) : null;
        const base = had ? { sid: had.id, name: had.name, date: had.date, church: had.church, closeDate: had.closeDate, close: had.close } : d.save;
        const r = await act(env, Object.assign({ kind: "special", op: "save" }, base,
          { north: DRIVERS.North, south: DRIVERS.South }), "setup-sp-" + (++seq));
        if (!r.ok) throw new Error("setup " + name + ": " + JSON.stringify(r));
        await W.loadSpecials(env);
      }
    });
    await atTime(d.book || d.phases.open, async () => {
      for (const [ref, ph, st, seats] of PASS) {
        const stop = d.kind === "journey" ? "JC" : st;
        const r = await book(env, ref, ph, { date: d.key, stopId: stop, seats, home: true });
        if (!r.ok) throw new Error("book " + name + " " + ref + ": " + JSON.stringify(r));
      }
      if (d.split) {
        for (const [ph, n] of [["07700 900114", 8], ["07700 900117", 7]]) {
          const r = await act(env, { kind: "booking", op: "add", sunday: d.key, stopId: "N02", seats: n, phone: ph }, "setup-big-" + (++seq));
          if (!r.ok) throw new Error("split seats: " + JSON.stringify(r));
        }
      }
      if (routeOff) {
        const r = d.kind === "sunday"
          ? await act(env, { kind: "rota", sunday: d.key, set: { status: "North cancelled" } }, "setup-off-" + (++seq))
          : await act(env, { kind: "special", op: "status", sid: (await sp(env, d)).id, mode: "North" }, "setup-off-" + (++seq));
        if (!r.ok) throw new Error("off: " + JSON.stringify(r));
      }
    });
    return { d, db, env };
  }

  /* Messages: every push, read as the phone would show it, and every email row. */
  /* Per database: each cell has its own, numbered from 1 (w2.208.0). One
     count for all of them hid a cell's emails behind an earlier cell's. */
  const mailSeenOf = new WeakMap();
  async function drain(env, db) {
    const out = [];
    for (const c of G.calls.splice(0)) {
      const u = String(c.url);
      if (!u.startsWith("https://push.example/")) continue;
      let w = {};
      try { w = (await W.pushWhat(env, u)) || {}; } catch (e) { w = { title: "ERROR " + e.message }; }
      if (w.tag === "none" || (!w.title && !w.body)) continue;
      out.push({ to: u.replace("https://push.example/", "").replace("d/", ""), title: String(w.title || ""), body: String(w.body || "") });
    }
    const mails = db._rows("SELECT rowid AS r, body FROM coord_actions WHERE kind='mail' ORDER BY rowid");
    for (const m of mails) {
      if (m.r <= (mailSeenOf.get(db) || 0)) continue;
      mailSeenOf.set(db, m.r);
      try { const b = JSON.parse(m.body); for (const n of (b.names || ["coordinators"])) out.push({ to: "mail:" + n, title: String(b.title || ""), body: String(b.body || "") }); } catch (e) {}
    }
    return out;
  }
  /* The sheet's own sync keeps its shelves fresh on the server, every few
     minutes; its alerts are what this grid leaves out. */
  async function shelvesFresh(env) {
    for (const k of ["cache_rota", "coord_shelf"]) {
      const c = await W.cacheGet(env, k);
      if (!c) continue;
      c.builtAt = Date.now();
      if (k === "coord_shelf") c.readAt = Date.now();
      await W.cachePut(env, k, c).run();
    }
  }
  const tick = async (env) => { await shelvesFresh(env); return W.default.scheduled({}, env, { waitUntil() {} }); };

  /* Bring a day to a phase: runs started/ended as the phase needs, the clock
     ticked the 15 minutes before it so anything due has gone. */
  async function toPhase(x, phase) {
    const { d, db, env } = x;
    const t = Date.parse(d.phases[phase]);
    if ((phase === "running" || phase === "ended" || phase === "after") && d.kind !== "journey") {
      for (const rt of ["North", "South"]) {
        await atTime(d.starts[rt], async () => post(env, { action: "trip", key: await W.keyFor(env, DRIVERS[rt]),
          trip: { trip: "g-" + rt, route: rt, driver: DRIVERS[rt], reg: rt === "North" ? "YS70 PWE" : "NH56 FWP", sunday: d.key,
                  events: [{ at: Date.now(), event: "start" }] } }));
      }
      if (phase !== "running") {
        for (const rt of ["North", "South"]) {
          await atTime(iso(Date.parse(d.starts[rt]) + 50 * MIN), async () => post(env, { action: "trip", key: await W.keyFor(env, DRIVERS[rt]),
            trip: { trip: "g-" + rt, route: rt, driver: DRIVERS[rt], reg: rt === "North" ? "YS70 PWE" : "NH56 FWP", sunday: d.key,
                    events: [{ at: Date.now(), event: "end" }] } }));
        }
      }
    }
    for (let m = 5; m >= 1; m--) await atTime(iso(t - m * MIN + 1000), async () => { await tick(env); await drain(env, db); });
  }

  /* F. WHAT EACH APP SHOWS AGREES. Read as each app reads it, over the
     same calls: Church Bus (?bus, as P1's phone), the Driver App (?rota and
     ?board, as the North driver), the Coordinator App (load). Answers the
     disagreements, in words. */
  const get = (env, q) => W.default.fetch(new Request("https://worker.test/?" + q), env, {}).then(J);
  async function views(x) {
    const { d, db, env } = x;
    const pid = await W.passengerId(env, W.normalisePhone(PASS[0][1]));
    const bus = await get(env, "bus=1&date=" + d.key + "&pid=" + encodeURIComponent(pid));
    const nk = await W.keyFor(env, DRIVERS.North);
    const board = await get(env, "board=1&route=North&driver=" + encodeURIComponent(DRIVERS.North) + "&key=" + encodeURIComponent(nk || "") + "&date=" + d.key);
    const rota = await get(env, "rota=1&from=" + W.keyAddWeeks("2027-01-03", -2) + "&weeks=8");
    const load = await coord(env, { op: "load" });
    const out = [];
    const same = (what, vals) => {
      const k = Object.keys(vals).filter((n) => vals[n] !== undefined);
      const v = k.map((n) => JSON.stringify(vals[n]));
      if (v.some((y) => y !== v[0])) out.push(what + ": " + k.map((n, i) => n + " " + v[i]).join(", "));
    };
    const offOf = (st) => /^(North cancelled|Cancelled\/declined)$/.test(String(st || ""));
    if (d.kind === "sunday") {
      const rr = (rota.rows || []).find((r) => r.date === d.key);
      const lr = ((load.rota && load.rota.rows) || []).find((r) => r.date === d.key);
      const ls = (load.seats || {})[d.key] || {};
      same("North called off", { "Church Bus": (bus.off || []).indexOf("North") !== -1, "Driver App board": (board.off || []).indexOf("North") !== -1,
                                 "Driver App rota": rr ? offOf(rr.status) : "no row", "Coordinator App": ls.North ? !!ls.North.off : "no seats" });
      const pick = (r) => r ? { north: r.primary, northCover: r.actual === r.primary ? "" : r.actual, south: r.primary2, southCover: r.actual2,
                               northBus: r.northBus, southBus: r.southBus, status: r.status } : "no row";
      same("rota row", { "Driver App": pick(rr), "Coordinator App": pick(lr) });
      same("North bus", { "Church Bus": bus.seats && bus.seats.North && bus.seats.North.reg, "Driver App": board.seats && board.seats.North && board.seats.North.reg,
                          "Coordinator App": ls.North && ls.North.reg });
      same("North booked", { "Church Bus": bus.seats && bus.seats.North && bus.seats.North.booked, "Driver App": board.seats && board.seats.North && board.seats.North.booked,
                             "Coordinator App": ls.North && ls.North.booked });
      if (board.trip && board.trip.started && !board.trip.ended) {
        same("who drives North now", { "Driver App": board.trip.driver, "Coordinator App": load.runs && load.runs.North && load.runs.North.driver });
      }
    } else {
      const ls = (load.specials || []).find((y) => y.date === d.key);
      const rs = (rota.specials || []).find((y) => y.date === d.key);
      const pick = (y) => y ? { north: y.north || "", south: y.south || "", church: y.church, off: offOf(y.status) || y.status === "off" } : "none";
      same("event", { "Driver App": pick(rs), "Coordinator App": pick(ls) });
      /* Each app only while it shows that day: Church Bus while the day is
         on its list, the Driver App's board on the day itself (a journey
         has no live run, so no board). */
      const cb = bus.date === d.key, bd = d.kind !== "journey" && board.offDay === d.key;
      /* A journey (Asim, 28 Dec 2026): Bus 1 called off moves its passengers
         to a running bus, so P1's own bus is what Church Bus must show. */
      if (d.kind === "journey" && cb && bus.mine && bus.mine.bus && ls) {
        const offBus = { North: "Bus 1", South: "Bus 2" };
        const offNow = ["North", "South"].filter((rt) => rt === "North" ? offOf(ls.status) : /^(South cancelled|Cancelled\/declined)$/.test(String(ls.status || "")));
        const both = /^Cancelled\/declined$/.test(String(ls.status || ""));
        same("P1's bus running", { "Church Bus": both || offNow.map((rt) => offBus[rt]).indexOf(bus.mine.bus) === -1, "Coordinator App": true });
      }
      same("North called off", { "Church Bus": cb && d.kind !== "journey" ? (bus.off || []).indexOf("North") !== -1 : undefined,
                                 "Driver App board": bd ? (board.off || []).indexOf("North") !== -1 : undefined,
                                 "Coordinator App": ls ? offOf(ls.status) : "none" });
      same("North booked", { "Church Bus": cb && bus.seats && bus.seats.North ? bus.seats.North.booked : undefined,
                             "Driver App": bd && board.seats && board.seats.North ? board.seats.North.booked : undefined,
                             "Coordinator App": ls && ls.routes && ls.routes.North && (cb || bd) ? ls.routes.North.booked : undefined });
    }
    const st = (c) => c ? c.state + (c.authorised || c.auth ? "+authorised" : "") : "none";
    same("YS70 PWE today", { "Driver App": st((board.checks || {})["YS70 PWE"]), "Coordinator App": st((load.checks || {})["YS70 PWE"]) });
    const shut = W.DEFECT_CLOSED;
    same("YS70 PWE open reports", { "Driver App": (((rota.openDefects || {})["YS70 PWE"]) || []).filter((y) => shut.indexOf(y.status) === -1).map((y) => y.item).sort(),
                                    "Coordinator App": (load.defects || []).filter((y) => y.reg === "YS70 PWE" && shut.indexOf(y.status) === -1).map((y) => y.item).sort() });
    /* The Driver App's Sunday card: that Sunday's own times, whatever day
       it is, and a stopped bus said, not "check done". */
    const duty = await post(env, { action: "duty", driver: DRIVERS.North, key: nk });
    if (duty && duty.ok && duty.route && !duty.off) {
      const ck = await W.checkTimesFor(env, await W.getStops(env, duty.sunday), duty.route, DRIVERS.North);
      same("Driver App Sunday card", { "card": duty.depart + " " + duty.check, "that Sunday": ck ? ck.depart + " " + ck.check : "" });
      if (duty.sunday === W.londonKey(new Date())) {
        const ch = (load.checks || {})["YS70 PWE"];
        same("Driver App Sunday card: bus stopped", { "card": duty.state === "stopped", "Coordinator App": !!(ch && ch.state === "stopped") });
      }
    }
    const mine = db._one("SELECT id FROM bookings WHERE sunday=? AND pid=? AND lower(status)<>'cancelled'", d.key, pid);
    if (bus.date === d.key) same("P1's seat", { "Church Bus": !!bus.mine, "server": !!mine });
    return out;
  }

  /* The change itself. Returns the answer. */
  async function doAction(x, a, id) {
    const { d, db, env } = x;
    const spx = d.kind === "sunday" ? null : await sp(env, d);
    const bk = (ref) => db._one("SELECT id FROM bookings WHERE sunday=? AND phone<>'' AND lower(status)<>'cancelled' AND pid=(SELECT pid FROM push_subs WHERE endpoint=?)", d.key, "https://push.example/" + ref);
    switch (a.id) {
      case "seat-add": return act(env, { kind: "booking", op: "add", sunday: d.key, stopId: d.kind === "journey" ? "JC" : "N01", seats: 1, phone: "07700 900115" }, id);
      case "seat-move": { const b = bk("P1"); return act(env, { kind: "booking", op: "edit", bookingId: b ? b.id : 0, stopId: "N04", seats: 1 }, id); }
      case "seat-cancel": { const b = bk("P1"); return act(env, { kind: "booking", op: "cancel", bookingId: b ? b.id : 0 }, id); }
      case "driver-change":
        return d.kind === "sunday" ? act(env, { kind: "rota", sunday: d.key, set: { north: "Bro Tunde" } }, id)
          : act(env, { kind: "special", op: "save", sid: spx.id, name: spx.name, date: spx.date, church: spx.church, closeDate: spx.closeDate,
                       close: spx.close, north: "Bro Tunde", south: DRIVERS.South }, id);
      case "bus-change":
        return d.kind === "sunday" ? act(env, { kind: "rota", sunday: d.key, set: { northBus: "NH56 FWP", southBus: "YS70 PWE" } }, id)
          : act(env, { kind: "special", op: "bus", sid: spx.id, route: "North", reg: "NH56 FWP" }, id);
      case "call-off":
        return d.kind === "sunday" ? act(env, { kind: "rota", sunday: d.key, set: { status: "North cancelled" } }, id)
          : act(env, { kind: "special", op: "status", sid: spx.id, mode: "North" }, id);
      case "put-back":
        return d.kind === "sunday" ? act(env, { kind: "rota", sunday: d.key, set: { status: "running" } }, id)
          : act(env, { kind: "special", op: "status", sid: spx.id, mode: "on" }, id);
      case "time-change": {
        if (d.kind === "sunday") return act(env, { kind: "stop", stopId: "N03", set: { time: "10:20" } }, id);
        const ch = spx.church.split(":").map(Number), m = ch[0] * 60 + ch[1] + 20;
        return act(env, { kind: "special", op: "save", sid: spx.id, name: spx.name, date: spx.date, church: String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0"),
                          closeDate: spx.closeDate, close: spx.close, north: spx.north, south: spx.south }, id);
      }
      case "stop-move": return act(env, { kind: "stopmove", op: "move", stopId: "N03", after: "S02", sunday: d.key }, id);
      case "stop-add": return act(env, { kind: "special", op: "addstop", sid: spx.id, route: "North", after: "", stop: "Tesco", where: "", time: "" }, id);
      case "message": return act(env, Object.assign({ kind: "message", text: "Grid test.", to: ["booked"], route: "North" }, d.kind === "sunday" ? {} : { date: d.key }), id);
      case "p-book": return book(env, "P6", "07700 900116", { date: d.key, stopId: stopFor(d, "North"), seats: 1, home: true });
      case "p-cancel": return book(env, "P1", "07700 900111", { date: d.key, stopId: "", seats: 0 });
      case "cover-ask": return W.handleRotaRequest(env, { id: x.asPre ? "rq-" + id : id, date: d.key, driver: DRIVERS.North, type: "Request cover", reason: "Away", coverBy: "Bro Tunde" }).then(J);
      case "start": return post(env, { action: "trip", key: await W.keyFor(env, DRIVERS.North),
        trip: { trip: "g-North", route: "North", driver: DRIVERS.North, reg: "YS70 PWE", sunday: d.key, events: [{ at: Date.now(), event: "start" }] } });
      case "bus-used": return post(env, { action: "busused", key: await W.keyFor(env, DRIVERS.North),
        used: { id: "used-" + id, driver: DRIVERS.North, reg: "YS70 PWE", day: d.key, miles: 45100, taken: "", fuel: "1/2 tank" } });
    }
    /* Part two: hand over, checks and defects, the rota. */
    const nKey = async () => W.keyFor(env, DRIVERS.North);
    const walk = (level, extra) => post(env, { action: "check", key: null, check: Object.assign({ id: "chk-" + id, ts: new Date().toISOString(),
      reg: "YS70 PWE", driver: DRIVERS.North, miles: 45000, level, defects: [], advisories: [], jobs: [], fuel: "1/2 tank" }, extra || {}) })
      .then(async (r) => r);
    const keyed = async (b) => Object.assign(b, { key: await nKey() });
    switch (a.id) {
      case "hand-over":
      case "hand-morning":
      case "hand-yes":
        return act(env, Object.assign({ kind: "rota", sunday: d.key, handover: "North", set: { northCover: "Bro Tunde" } },
          a.id === "hand-morning" ? { span: "morning" } : {}, a.id === "hand-yes" ? { ask: (x.pre && x.pre.ask && x.pre.ask.id) || "none" } : {}), id);
      case "hand-ask": return post(env, await keyed({ action: "handask", driver: DRIVERS.North, route: "North", to: "Bro Tunde" }));
      case "hand-no": return act(env, { kind: "handno", ask: (x.pre && x.pre.ask && x.pre.ask.id) || "none" }, id);
      case "check-ok": return post(env, await keyed({ action: "check", check: { id: "chk-" + id, reg: "YS70 PWE", driver: DRIVERS.North, miles: 45000, level: "ok", defects: [], advisories: [], jobs: [], fuel: "1/2 tank" } }));
      case "check-advisory": return post(env, await keyed({ action: "check", check: { id: "chk-" + id, reg: "YS70 PWE", driver: DRIVERS.North, miles: 45000, level: "warn", defects: [], advisories: [{ name: "Tyres", crit: false, note: "Wearing" }], jobs: [], fuel: "1/2 tank" } }));
      case "check-defect": return post(env, await keyed({ action: "check", check: { id: "chk-" + id, reg: "YS70 PWE", driver: DRIVERS.North, miles: 45000, level: "warn", defects: [{ name: "Mirrors", crit: false, note: "Cracked" }], advisories: [], jobs: [], fuel: "1/2 tank" } }));
      case "check-stop": return post(env, await keyed({ action: "check", check: { id: "chk-" + id, reg: "YS70 PWE", driver: DRIVERS.North, miles: 45000, level: "stop", defects: [{ name: "Brakes", crit: true, note: "Soft pedal" }], advisories: [], jobs: [], fuel: "1/2 tank" } }));
      case "authorise": return post(env, { action: "authorise", authorise: { reg: "YS70 PWE", who: "Bro Asim", pin: PIN } });
      case "defect-close": {
        const l = (await coord(env, { op: "load" })).defects || [];
        const one = l.find((y) => y.item === "Wiper blades");
        return act(env, { kind: "defect", key: one ? one.key : "none", status: "Fixed", action: "Blades replaced" }, id);
      }
      case "plan-save": return act(env, { kind: "rotaplan", start: W.runSunday(), north: ["Bro Tunde", DRIVERS.North], south: [DRIVERS.South] }, id);
      case "cover-yes":
      case "cover-no":
        return act(env, Object.assign({ kind: "decide", requestId: "rq-" + x.preId, choice: a.id === "cover-yes" ? "Approved" : "Rejected" },
          a.id === "cover-yes" ? { cover: "Bro Tunde" } : {}), id);
      case "swap-ask": return W.handleRotaRequest(env, { id: "rq-" + id, date: d.key, driver: DRIVERS.North, type: "Request a swap", reason: "Away",
                                                         swapWith: DRIVERS.South, swapDate: W.keyAddWeeks(d.key, 1), agreed: true }).then(J);
      case "swap-yes": return act(env, { kind: "decide", requestId: "rq-" + x.preId, choice: "Approved" }, id);
    }
    throw new Error("no action " + a.id);
  }

  const days = (o.days && o.days.length ? o.days : Object.keys(DAYS));
  const cells = [];
  for (const name of days) {
    const d = DAYS[name];
    for (const off of (o.noOff ? [false] : [false, true])) {
      for (const phase of Object.keys(d.phases)) {
        if (o.phases && o.phases.indexOf(phase) === -1) continue;
        /* The control: the same moment, no change. Not with o.fail, which
           checks only that what goes, arrives. */
        const t0 = Date.parse(d.phases[phase]);
        const ctlMsgs = [];
        if (!o.fail) {
          const ctl = await setupDay(name, off);
          await toPhase(ctl, phase);
          for (let m = 0; m <= 30; m++) { const got = await atTime(iso(t0 + m * MIN + 1000), async () => { await tick(ctl.env); return drain(ctl.env, ctl.db); }); for (const mm of got) { mm.m = m; ctlMsgs.push(mm); } }
        }
        for (const a of ACTIONS) {
          if (!a.day(d) || (a.needsOff && !off)) continue;
          if (o.only && o.only.indexOf(a.id) === -1) continue;
          const x = await setupDay(name, off);
          await toPhase(x, phase);
          const id = "grid-" + name + "-" + phase + "-" + a.id + "-" + (++seq);
          let res, err = "";
          let first = [];
          if (o.fail) failCtx = { db: x.db, first: {}, failed: [], ok: [] };
          /* A change that answers something: the something first, its own
             messages put aside. */
          if (a.pre) {
            const pa = ACTIONS.find((y) => y.id === a.pre);
            x.preId = id + "-pre"; x.asPre = true;
            x.pre = await atTime(iso(t0 + 20000), async () => { const r = await doAction(x, pa, x.preId); await drain(x.env, x.db); return r; });
            x.asPre = false;
            /* Nothing to answer at this moment (no run to hand over): not
               a cell, and the refusal itself must still be words. */
            if (!x.pre || !x.pre.ok) res = { ok: false, error: String((x.pre && x.pre.error) || ""), na: true };

          }
          if (!err && !(res && res.na)) try { [res, first] = await atTime(iso(t0 + 30000), async () => { const r = await doAction(x, a, id); return [r, await drain(x.env, x.db)]; }); } catch (e) { err = String(e && e.stack || e); }
          let again = [];
          if (!err && res && res.ok && !res.na) {
            try { again = await atTime(iso(t0 + 40000), async () => { await doAction(x, a, id); return drain(x.env, x.db); }); } catch (e) {}
          }
          const msgs = first.slice();
          for (let m = 1; m <= 30; m++) { const got = await atTime(iso(t0 + m * MIN + 1000), async () => { await tick(x.env); return drain(x.env, x.db); }); for (const mm of got) { mm.m = m; msgs.push(mm); } }
          /* H: each failed alert arrived later, or a newer one to the same
             phone took its place. Not one failing in the last minute. */
          let missed = [], failedN = 0;
          if (o.fail) {
            const fc = failCtx; failCtx = null;
            failedN = Object.keys(fc.first).length;
            const lastM = Math.floor((t0 + 30 * MIN + 1000) / MIN);
            const seenK = {};
            for (const f of fc.failed) {
              if (seenK[f.k] || f.m >= lastM) continue;
              seenK[f.k] = 1;
              if (fc.ok.some((y) => y.k === f.k || (y.u === f.u && y.m >= f.m))) continue;
              /* Emailed instead, as a driver or coordinator no phone took it for is. */
              const nm = f.u.replace("https://push.example/d/", "");
              if (nm !== f.u && msgs.some((mm) => mm.to === "mail:" + nm)) continue;
              /* Gone from the phone list (the server drops a dead phone). */
              if (!x.db._one("SELECT id FROM push_subs WHERE endpoint=?", f.u)) continue;
              missed.push(f.k.replace("https://push.example/", "").replace("d/", ""));
            }
          }
          /* What the change sent: everything less what the control sent. */
          const left = ctlMsgs.map((y) => y.to + "|" + y.title + "|" + y.body);
          const own = [];
          for (const mm of msgs) { const k = mm.to + "|" + mm.title + "|" + mm.body; const i = left.indexOf(k); if (i >= 0) left.splice(i, 1); else own.push(mm); }
          /* Reminders Asim set to repeat are not "told twice": a hand over
             asked, 5, 10 and 15 minutes on (3 Nov 2026); the parked mileage,
             every 30 minutes from 14:00 until keyed (#158, half-hourly from w2.205.0). */
          const REPEATS = /^Reminder: |^(North|South): Parked mileage not received$|^Parked mileage not received$/;
          const seen = {}, twice = [];
          /* With pushes failing first, a person emailed because no phone took
             it must not then get the same line on the phone as well. */
          const who = (mm) => o.fail ? mm.to.replace(/^mail:/, "") + "|" + mm.title : mm.to + "|" + mm.title + "|" + mm.body;
          for (const mm of msgs) { const k = who(mm); if (seen[k] && !REPEATS.test(mm.title)) twice.push(k); seen[k] = 1; }
          const told = own.filter((mm) => /^P\d/.test(mm.to) || mm.to === DRIVERS.North || mm.to === DRIVERS.South || mm.to === "Bro Tunde" ||
                                          mm.to === "mail:" + DRIVERS.North || mm.to === "mail:Bro Tunde");
          const c = { day: name, off, phase, action: a.id, ok: !!(res && res.ok), error: err || (res && !res.ok ? String(res.error || "") : ""),
                      sent: own, all: o.keepAll ? msgs : undefined, ctl: o.keepAll ? ctlMsgs : undefined, again: again.length, twice, suppressed: left.length ? left : [] };
          c.E = !a.coord || !c.ok || own.some((mm) => mm.to === "Bro Asim" || mm.to === "Pst Kehinde");
          c.A = !err && res && (res.ok || (typeof res.error === "string" && res.error.length > 0 && !/TypeError|undefined|null|unknown/.test(res.error)));
          c.B = again.length === 0;
          /* G. Told: each person this change is about hears of it, Driver
             App or email, sheet or no sheet. */
          const tellList = a.tell ? (typeof a.tell === "function" ? a.tell(d) : a.tell) : [];
          c.notTold = !c.ok ? [] : tellList.filter((n) => !own.some((mm) => mm.to === n || mm.to === "mail:" + n));
          c.G = c.notTold.length === 0;
          c.C = twice.length === 0;
          /* North called off: a change to North has nobody on it to tell
             (on a journey not even a message: its passengers moved to Bus 2). */
          /* A Sunday's Message buttons go once its run is over (the page hides them). */
          c.D = (a.id === "message" && d.kind === "sunday" && phase === "ended") || !(typeof a.affects === "function" ? a.affects(d) : a.affects) || !c.ok || phase === "open" || phase === "after" || (off && (a.id !== "message" || d.kind === "journey") && a.id !== "put-back") || told.length > 0;
          c.disagree = o.fail ? [] : await atTime(iso(t0 + 31 * MIN), () => views(x));
          c.asked = [];
          c.disagree = c.disagree.filter((w) => {
            const q = ASKED.find((y) => y.check === "F" && y.day === name && y.match.test(w));
            if (q && c.asked.indexOf(q.id) === -1) c.asked.push(q.id);
            return !q;
          });
          c.F = c.disagree.length === 0;
          c.missed = missed;
          c.failedN = failedN;
          c.H = missed.length === 0;
          if (o.fail) c.mode = "fail";
          if (o.screens) c.screens = await o.screens(x, { W, coord, post, at: iso(t0 + 31 * MIN), cell: c, DRIVERS, PASS, PIN });
          if (o.inspect) c.inspect = await atTime(iso(t0 + 31 * MIN), () => o.inspect(x, { W, post, coord, DRIVERS, PASS }));
          cells.push(c);
          if (o.onCell) o.onCell(c);
        }
      }
    }
  }
  return cells;
}

if (import.meta.url === "file://" + process.argv[1]) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const args = process.argv.slice(2);
  const days = args.filter((x) => DAYS[x]);
  const only = args.filter((x) => ACTIONS.some((a) => a.id === x));
  const t = Date.now();
  const cells = await runGrid(root, { fail: !!process.env.GRID_FAIL, keepAll: !!process.env.GRID_ALL, phases: process.env.GRID_PHASE ? process.env.GRID_PHASE.split(",") : null, days, only: only.length ? only : null, onCell: (c) => {
    const bad = (c.mode === "fail" ? ["C", "H"] : ["A", "B", "C", "D", "E", "F", "G"]).filter((k) => !c[k]);
    process.stdout.write((bad.length ? "✗ " + bad.join("") : "✓  ") + " " + c.day + (c.off ? "/N-off" : "") + " " + c.phase + " " + c.action + " | " +
      (c.ok ? "ok" : "refused: " + c.error.slice(0, 120)) + " | " + c.sent.map((m) => m.to + ": " + m.title).join("; ").slice(0, 300) + "\n");
    if (!c.C) process.stdout.write("     twice: " + c.twice.join(" / ").slice(0, 300) + "\n");
    if (!c.B) process.stdout.write("     retry sent " + c.again + "\n");
    if (!c.G) process.stdout.write("     not told: " + c.notTold.join(", ") + "\n");
    if (!c.F) process.stdout.write("     apps disagree: " + c.disagree.join("; ").slice(0, 400) + "\n");
    if (!c.H) process.stdout.write("     never arrived after a failed push: " + c.missed.join(" / ").slice(0, 400) + "\n");
  } });
  const bad = cells.filter((c) => c.mode === "fail" ? !(c.C && c.H) : !(c.A && c.B && c.C && c.D && c.E && c.F && c.G));
  console.log("\n" + cells.length + " cells, " + bad.length + " flagged, " + Math.round((Date.now() - t) / 1000) + " s");
  const fs = await import("node:fs");
  fs.writeFileSync(process.env.GRID_OUT || "/tmp/grid.json", JSON.stringify(cells, null, 1));
}
