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
           phases: { open: "2027-01-02T12:00:00Z", closed: "2027-01-03T07:30:00Z", running: "2027-01-03T10:30:00Z",
                     ended: "2027-01-03T11:30:00Z", after: "2027-01-03T14:30:00Z" },
           starts: { North: "2027-01-03T09:50:00Z", South: "2027-01-03T09:45:00Z" } },
  split: { key: "2027-01-03", kind: "sunday", split: true, setup: "2027-01-01T12:00:00Z",
           phases: { open: "2027-01-02T12:00:00Z", closed: "2027-01-03T07:30:00Z", running: "2027-01-03T10:30:00Z",
                     ended: "2027-01-03T12:40:00Z", after: "2027-01-03T14:30:00Z" },
           starts: { North: "2027-01-03T09:50:00Z", South: "2027-01-03T09:45:00Z" } },
  night: { key: "2026-12-31", kind: "special", sp: "sp1", setup: "2026-12-28T13:00:00Z",
           phases: { open: "2026-12-31T12:00:00Z", closed: "2026-12-31T19:00:00Z", running: "2026-12-31T20:55:00Z",
                     ended: "2026-12-31T21:45:00Z", after: "2027-01-01T00:40:00Z" },
           starts: { North: "2026-12-31T20:17:00Z", South: "2026-12-31T20:25:00Z" } },
  day:   { key: "2027-01-06", kind: "special", setup: "2027-01-02T12:00:00Z",
           save: { name: "Day service", date: "2027-01-06", church: "11:00", closeDate: "2027-01-05", close: "18:00", ends: "13:00" },
           phases: { open: "2027-01-05T12:00:00Z", closed: "2027-01-06T08:00:00Z", running: "2027-01-06T10:30:00Z",
                     ended: "2027-01-06T11:30:00Z", after: "2027-01-06T13:40:00Z" },
           starts: { North: "2027-01-06T09:50:00Z", South: "2027-01-06T09:50:00Z" } },
  journey: { key: "2027-01-09", kind: "journey", setup: "2027-01-02T12:00:00Z",
           save: { name: "Festival of Life", date: "2027-01-09", church: "07:00", closeDate: "2027-01-07", close: "18:00", ends: "22:00", spKind: "journey" },
           phases: { open: "2027-01-07T12:00:00Z", closed: "2027-01-08T12:00:00Z", running: "2027-01-09T08:00:00Z",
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
  { id: "bus-used", who: "driver", affects: false, day: () => true }
];

export async function runGrid(root, opts) {
  const o = opts || {};
  const G = installGlobals();
  const { mod: W } = await loadWorker(root);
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
    await W.cachePut(env, "coord_shelf", { builtAt: Date.now(), readAt: Date.now(), requests: [], defects: [],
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
    await atTime(d.phases.open, async () => {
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
  let mailSeen = 0;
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
      if (m.r <= mailSeen) continue;
      mailSeen = m.r;
      try { const b = JSON.parse(m.body); for (const n of (b.names || ["coordinators"])) out.push({ to: "mail:" + n, title: String(b.title || ""), body: String(b.body || "") }); } catch (e) {}
    }
    return out;
  }
  const tick = (env) => W.default.scheduled({}, env, { waitUntil() {} });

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
      case "cover-ask": return W.handleRotaRequest(env, { id, date: d.key, driver: DRIVERS.North, type: "Request cover", reason: "Away", coverBy: "Bro Tunde" }).then(J);
      case "start": return post(env, { action: "trip", key: await W.keyFor(env, DRIVERS.North),
        trip: { trip: "g-North", route: "North", driver: DRIVERS.North, reg: "YS70 PWE", sunday: d.key, events: [{ at: Date.now(), event: "start" }] } });
      case "bus-used": return post(env, { action: "busused", key: await W.keyFor(env, DRIVERS.North),
        used: { id: "used-" + id, driver: DRIVERS.North, reg: "YS70 PWE", day: d.key, miles: 45100, taken: "", fuel: "1/2 tank" } });
    }
    throw new Error("no action " + a.id);
  }

  const days = (o.days && o.days.length ? o.days : Object.keys(DAYS));
  const cells = [];
  for (const name of days) {
    const d = DAYS[name];
    for (const off of [false, true]) {
      for (const phase of Object.keys(d.phases)) {
        if (o.phases && o.phases.indexOf(phase) === -1) continue;
        /* The control: the same moment, no change. */
        const ctl = await setupDay(name, off);
        await toPhase(ctl, phase);
        const t0 = Date.parse(d.phases[phase]);
        const ctlMsgs = [];
        for (let m = 0; m <= 30; m++) { const got = await atTime(iso(t0 + m * MIN + 1000), async () => { await tick(ctl.env); return drain(ctl.env, ctl.db); }); for (const mm of got) { mm.m = m; ctlMsgs.push(mm); } }
        for (const a of ACTIONS) {
          if (!a.day(d) || (a.needsOff && !off)) continue;
          if (o.only && o.only.indexOf(a.id) === -1) continue;
          const x = await setupDay(name, off);
          await toPhase(x, phase);
          const id = "grid-" + name + "-" + phase + "-" + a.id + "-" + (++seq);
          let res, err = "";
          let first = [];
          try { [res, first] = await atTime(iso(t0 + 30000), async () => { const r = await doAction(x, a, id); return [r, await drain(x.env, x.db)]; }); } catch (e) { err = String(e && e.stack || e); }
          let again = [];
          if (!err && res && res.ok) {
            try { again = await atTime(iso(t0 + 40000), async () => { await doAction(x, a, id); return drain(x.env, x.db); }); } catch (e) {}
          }
          const msgs = first.slice();
          for (let m = 1; m <= 30; m++) { const got = await atTime(iso(t0 + m * MIN + 1000), async () => { await tick(x.env); return drain(x.env, x.db); }); for (const mm of got) { mm.m = m; msgs.push(mm); } }
          /* What the change sent: everything less what the control sent. */
          const left = ctlMsgs.map((y) => y.to + "|" + y.title + "|" + y.body);
          const own = [];
          for (const mm of msgs) { const k = mm.to + "|" + mm.title + "|" + mm.body; const i = left.indexOf(k); if (i >= 0) left.splice(i, 1); else own.push(mm); }
          const seen = {}, twice = [];
          for (const mm of msgs) { const k = mm.to + "|" + mm.title + "|" + mm.body; if (seen[k]) twice.push(k); seen[k] = 1; }
          const told = own.filter((mm) => /^P\d/.test(mm.to) || mm.to === DRIVERS.North || mm.to === DRIVERS.South || mm.to === "Bro Tunde" ||
                                          mm.to === "mail:" + DRIVERS.North || mm.to === "mail:Bro Tunde");
          const c = { day: name, off, phase, action: a.id, ok: !!(res && res.ok), error: err || (res && !res.ok ? String(res.error || "") : ""),
                      sent: own, all: o.keepAll ? msgs : undefined, ctl: o.keepAll ? ctlMsgs : undefined, again: again.length, twice, suppressed: left.length ? left : [] };
          c.E = !a.coord || !c.ok || own.some((mm) => mm.to === "Bro Asim" || mm.to === "Pst Kehinde");
          c.A = !err && res && (res.ok || (typeof res.error === "string" && res.error.length > 0 && !/TypeError|undefined|null|unknown/.test(res.error)));
          c.B = again.length === 0;
          c.C = twice.length === 0;
          /* North called off: a change to North has nobody on it to tell. */
          /* A Sunday's Message buttons go once its run is over (the page hides them). */
          c.D = (a.id === "message" && d.kind === "sunday" && phase === "ended") || !(typeof a.affects === "function" ? a.affects(d) : a.affects) || !c.ok || phase === "open" || phase === "after" || (off && a.id !== "message" && a.id !== "put-back") || told.length > 0;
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
  const cells = await runGrid(root, { keepAll: !!process.env.GRID_ALL, phases: process.env.GRID_PHASE ? process.env.GRID_PHASE.split(",") : null, days, only: only.length ? only : null, onCell: (c) => {
    const bad = ["A", "B", "C", "D", "E"].filter((k) => !c[k]);
    process.stdout.write((bad.length ? "✗ " + bad.join("") : "✓  ") + " " + c.day + (c.off ? "/N-off" : "") + " " + c.phase + " " + c.action + " | " +
      (c.ok ? "ok" : "refused: " + c.error.slice(0, 120)) + " | " + c.sent.map((m) => m.to + ": " + m.title).join("; ").slice(0, 300) + "\n");
    if (!c.C) process.stdout.write("     twice: " + c.twice.join(" / ").slice(0, 300) + "\n");
    if (!c.B) process.stdout.write("     retry sent " + c.again + "\n");
  } });
  const bad = cells.filter((c) => !(c.A && c.B && c.C && c.D && c.E));
  console.log("\n" + cells.length + " cells, " + bad.length + " flagged, " + Math.round((Date.now() - t) / 1000) + " s");
  const fs = await import("node:fs");
  fs.writeFileSync(process.env.GRID_OUT || "/tmp/grid.json", JSON.stringify(cells, null, 1));
}
