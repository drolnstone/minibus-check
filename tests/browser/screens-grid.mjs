/* THE GRID ON THE SCREENS. 28 December 2026, grid test part two (Asim: "Go").

   The grid (tests/grid/grid.mjs) checks what the server does and what each
   app is sent. This opens the three real apps, in Chromium at phone width,
   on that same server at the same moment, after the same change: Church Bus
   as a booked passenger's phone, the Driver App signed in as the North
   driver, the Coordinator App signed in as a coordinator. For each:

     1. no script error,
     2. no machine words on the screen (undefined, NaN, null, [object, ...),
     3. what it says agrees with the server:
        Church Bus     "North Liverpool is not running" exactly when North is
                       off on the day it shows (not a journey: see ASKED);
        Coordinator    the day's card: "Called off" when North is off, else
                       the North driver the server has;
        Driver App     the Sunday card: "North not running" when it is off,
                       "YS70 PWE stopped" when today's check stopped his bus,
                       and no Sunday card once he is not that Sunday's driver.

     CHROMIUM=/opt/pw-browsers/chromium node tests/browser/screens-grid.mjs [sun split night day journey]

   A few changes at every moment of every kind of day, both routes running:
   call-off, driver-change, check-stop, hand-over. */

process.env.TZ = "Europe/London";
const { chromium } = await import(process.env.PLAYWRIGHT_CORE || "playwright-core");
import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { join, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { runGrid, DAYS } from "../grid/grid.mjs";

const ROOT = process.env.MINIBUS_ROOT || fileURLToPath(new URL("../..", import.meta.url));
const PORT = Number(process.env.MINIBUS_PORT || 8121);
const ACTS = (process.env.SCREENS_ACTS || "call-off,driver-change,check-stop,hand-over").split(",");
const MIME = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json",
               ".webmanifest": "application/manifest+json", ".png": "image/png", ".css": "text/css" };
const srv = createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  let rel = u.pathname.slice(1);
  if (rel === "" || rel.endsWith("/")) rel += "index.html";
  const f = join(ROOT, rel);
  if (!existsSync(f)) { res.statusCode = 404; return res.end("no"); }
  res.setHeader("content-type", MIME[extname(f)] || "text/plain");
  res.setHeader("cache-control", "no-store");
  res.end(readFileSync(f));
});
await new Promise((r) => srv.listen(PORT, r));
const browser = await chromium.launch(Object.assign({ env: Object.assign({}, process.env, { TZ: "Europe/London" }) },
  process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {}));

/* The server's clock, running on from the cell's moment at the real speed,
   for as long as the pages are open. (The grid's own clock stands still,
   which a browser's waits cannot live with.) */
const RealDate = Date;
function moving(iso) {
  const base = new RealDate(iso).getTime(), start = RealDate.now();
  class M extends RealDate {
    constructor(...a) { if (!a.length) super(base + RealDate.now() - start); else super(...a); }
    static now() { return base + RealDate.now() - start; }
  }
  M.parse = RealDate.parse; M.UTC = RealDate.UTC;
  globalThis.Date = M;
  return () => { globalThis.Date = RealDate; };
}

const NOT_ALERTS = `try { Object.defineProperty(Notification, "permission", { get: () => "denied", configurable: true }); } catch (e) {}`;
async function open(W, env, at, path, init) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
                                         serviceWorkers: "block", timezoneId: "Europe/London" });
  /* The phone's clock, shifted to the cell's moment and running on. (Playwright's
     own clock.install is not kept by every version: 1.55 left the real date.) */
  await ctx.addInitScript(`(() => {
    const Real = Date, shift = ${new RealDate(at).getTime()} - Real.now();
    function Shifted(...a) { if (a.length === 0) return new Real(Real.now() + shift); return new Real(...a); }
    Shifted.prototype = Real.prototype;
    Shifted.now = () => Real.now() + shift;
    Shifted.parse = Real.parse; Shifted.UTC = Real.UTC;
    window.Date = Shifted;
  })()`);
  const pg = await ctx.newPage();
  const errs = [];
  pg.on("pageerror", (e) => errs.push(String(e.message)));
  await pg.route("**://fonts.googleapis.com/**", (r) => r.abort());
  await pg.route("**://fonts.gstatic.com/**", (r) => r.abort());
  await pg.route("**://drolnstone.github.io/**", (r) => r.abort());
  await pg.route("**://*.workers.dev/**", async (route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*" } });
    try {
      const res = await W.default.fetch(new Request(req.url(), { method: req.method(),
        body: req.method() === "POST" ? req.postData() : undefined }), env, { waitUntil() {} });
      await route.fulfill({ status: res.status, contentType: "application/json", body: await res.text(),
                            headers: { "access-control-allow-origin": "*" } });
    } catch (e) { try { await route.abort(); } catch (e2) {} }
  });
  await pg.addInitScript(NOT_ALERTS + (init || ""));
  await pg.goto("http://127.0.0.1:" + PORT + path, { waitUntil: "domcontentloaded" });
  await pg.waitForTimeout(1200);
  return { ctx, pg, errs, text: async () => (await pg.innerText("body").catch(() => "")).replace(/\s*\n+\s*/g, "\n") };
}
const MACHINE = /\bundefined\b|\bNaN\b|\bnull\b|\[object |Invalid Date|server fault|TypeError|unknown action/;

const days = process.argv.slice(2).filter((x) => DAYS[x]);
const results = [];
const t0 = RealDate.now();
await runGrid(ROOT, { days: days.length ? days : Object.keys(DAYS), only: ACTS, noOff: true, screens: async (x, h) => {
  const c = h.cell;
  if (c.off) return null;
  const { W } = h, { env, d } = x;
  const stop = moving(h.at);
  const bad = [];
  try {
    /* The server's facts at this moment. */
    const J = async (r) => JSON.parse(await r.text());
    const get = (q) => W.default.fetch(new Request("https://worker.test/?" + q), env, {}).then(J);
    const pid = await W.passengerId(env, W.normalisePhone(h.PASS[0][1]));
    const bus = await get("bus=1&date=" + d.key + "&pid=" + encodeURIComponent(pid));
    const load = await h.coord(env, { op: "load" });
    const nk = await W.keyFor(env, h.DRIVERS.North);
    const duty = await h.post(env, { action: "duty", driver: h.DRIVERS.North, key: nk });
    const sp = (load.specials || []).find((y) => y.date === d.key);
    const row = ((load.rota && load.rota.rows) || []).find((r) => r.date === d.key);
    const offN = d.kind === "sunday" ? /^(North cancelled|Cancelled\/declined)$/.test(String(row && row.status || ""))
                                     : /^(North cancelled|Cancelled\/declined)$/.test(String(sp && sp.status || ""));
    const northNow = d.kind === "sunday" ? String(row ? (row.actual || row.primary) : "") : String(sp ? sp.north : "");
    const stopped = !!((load.checks || {})["YS70 PWE"] && load.checks["YS70 PWE"].state === "stopped");

    /* Church Bus, as P1's phone. */
    const cb = await open(W, env, h.at, "/sunday/", `try { localStorage.setItem("bus.install.v1", "1");
      localStorage.setItem("bus.pid.v1", ${JSON.stringify(pid)}); localStorage.setItem("bus.phone.v1", ${JSON.stringify(h.PASS[0][1].replace(/\s/g, ""))}); } catch (e) {}`);
    const cbt = await cb.text();
    if (cb.errs.length) bad.push("Church Bus script error: " + cb.errs[0].slice(0, 120));
    if (MACHINE.test(cbt)) bad.push("Church Bus shows machine words: " + (cbt.match(MACHINE) || [])[0]);
    if (bus.date === d.key && d.kind !== "journey" && /North Liverpool is not running|No bus to /.test(cbt) !== offN) {
      bad.push("Church Bus: North " + (offN ? "off but shown running" : "running but shown off"));
    }
    /* A journey: Bus 1 off moves P1 to Bus 2 (Asim, 28 Dec 2026), and the page names it. */
    /* (Until it departs: after that nothing can move it.) */
    if (bus.date === d.key && d.kind === "journey" && (c.phase === "open" || c.phase === "closed") && bus.mine && bus.mine.bus && cbt.indexOf(bus.mine.bus) === -1) {
      bad.push("Church Bus: P1 is on " + bus.mine.bus + ", page does not say so");
    }
    if (bus.date === d.key && d.kind === "journey" && offN && bus.mine && bus.mine.bus === "Bus 1") bad.push("Church Bus: P1 left on Bus 1, called off");
    /* A journey all off says so on the page (v1.279.0), and only then. */
    if (bus.date === d.key && d.kind === "journey" && /is called off\./.test(cbt) !== !!bus.journeyOff) {
      bad.push("Church Bus: journey " + (bus.journeyOff ? "all off but not shown" : "shown called off while on"));
    }
    await cb.ctx.close();

    /* The Coordinator App, signed in. */
    const co = await open(W, env, h.at, "/coord/", `try { localStorage.setItem("coord.install.v1", "1"); } catch (e) {}`);
    await co.pg.selectOption("#signName", "Bro Asim").catch(() => {});
    await co.pg.type("#signPin", h.PIN, { delay: 20 }).catch(() => {});
    await co.pg.waitForTimeout(1800);
    const cot = await co.text();
    if (co.errs.length) bad.push("Coordinator App script error: " + co.errs[0].slice(0, 120));
    if (MACHINE.test(cot)) bad.push("Coordinator App shows machine words: " + (cot.match(MACHINE) || [])[0]);
    /* The day's card is the first on the screen while the day is still ahead. */
    const card = cot.split(/\nTo do|\nDue dates/)[0];
    const label = d.kind === "sunday" ? W.longDay(d.key).replace(/^Sunday /, "Sunday ") : (sp ? sp.name : "");
    if (label && card.indexOf(label) !== -1 && c.phase !== "after") {
      /* A journey's North line is its Bus 1. */
      const nLine = (card.match(d.kind === "journey" ? /\nBus 1\n([^\n]*)/ : /\nNorth\n([^\n]*)/) || [])[1] || "";
      if (offN && !/^Called off|^Not running/.test(nLine)) bad.push("Coordinator App: North off, card says \"" + nLine + "\"");
      if (!offN && northNow && nLine !== northNow) bad.push("Coordinator App: North card \"" + nLine + "\", server " + northNow);
    }
    await co.ctx.close();

    /* The Driver App, signed in as the North driver. */
    const dr = await open(W, env, h.at, "/", "");
    await dr.pg.evaluate(() => { const m = document.getElementById("howModal"); if (m) m.classList.remove("is-on"); });
    await dr.pg.selectOption("#driverPick", { label: h.DRIVERS.North }).catch(() => {});
    await dr.pg.waitForTimeout(400);
    await dr.pg.fill("#pin", h.PIN).catch(() => {});
    await dr.pg.waitForTimeout(1800);
    await dr.pg.locator("button", { hasText: "Yes, keep it" }).first().click({ timeout: 2000 }).catch(() => {});
    await dr.pg.waitForTimeout(1200);
    for (const id of ["alertAskNot", "howDone", "pinModalNot", "keepOk"]) {
      await dr.pg.evaluate((i) => { const b = document.getElementById(i); const m = b && b.closest(".rota-modal");
        if (b && m && m.classList.contains("is-on")) b.click(); }, id).catch(() => {});
    }
    /* Wait for the card to settle (a busy machine draws it later), up to 15 s. */
    const hisDuty = duty && duty.ok && duty.route === "North";
    const ckWant = hisDuty && !duty.off ? await W.checkTimesFor(env, await W.getStops(env, duty.sunday), "North", h.DRIVERS.North) : null;
    const wantStop = hisDuty && !duty.off && duty.sunday === W.londonKey(new Date()) && stopped;
    const settled = (t) => /What are you doing\?/.test(t) &&
      /(Today|Sun \d+ \w+) · North\n/.test(t) === !!hisDuty &&
      (!hisDuty || !duty.off || /North not running/.test(t)) &&
      (!wantStop || /YS70 PWE stopped/.test(t)) &&
      (!ckWant || !ckWant.depart || t.indexOf("Depart " + ckWant.depart) !== -1);
    let drt = "";
    for (let i = 0; i < 30; i++) {
      await dr.pg.waitForTimeout(500);
      drt = await dr.text();
      if (settled(drt)) break;
    }
    if (dr.errs.length) bad.push("Driver App script error: " + dr.errs[0].slice(0, 120));
    if (MACHINE.test(drt)) bad.push("Driver App shows machine words: " + (drt.match(MACHINE) || [])[0]);
    if (!/What are you doing\?/.test(drt)) bad.push("Driver App: not signed in");
    const sundayCard = /(Today|Sun \d+ \w+) · North\n/.test(drt);
    const hisSunday = duty && duty.ok && duty.route === "North";
    if (sundayCard !== !!hisSunday) bad.push("Driver App: Sunday card " + (sundayCard ? "shown" : "missing") + ", server " + (hisSunday ? "his" : "not his"));
    if (hisSunday && duty.off && !/North not running/.test(drt)) bad.push("Driver App: North off, card does not say so");
    if (hisSunday && !duty.off && duty.sunday === W.londonKey(new Date()) && stopped && !/YS70 PWE stopped/.test(drt)) bad.push("Driver App: YS70 PWE stopped, card does not say so");
    if (hisSunday && !duty.off) {
      /* That Sunday's own times, worked out apart from the card. */
      const ck = await W.checkTimesFor(env, await W.getStops(env, duty.sunday), "North", h.DRIVERS.North);
      if (ck && ck.depart && drt.indexOf("Depart " + ck.depart) === -1) bad.push("Driver App: Sunday card's departure is not that Sunday's " + ck.depart);
    }
    /* An event's card opens that event's Stops and bookings, at any time
       (v1.288.0, Asim 30 Dec 2026, as the Sunday card); a booked stop there
       gives Call passenger. Not a journey, which keeps its list. */
    if (d.kind !== "sunday" && d.kind !== "journey" && sp && !offN && c.phase !== "after" &&
        String(sp.north || "").toLowerCase() === h.DRIVERS.North.toLowerCase() &&
        await dr.pg.locator("#spCard:visible, #toSpecial:visible:not([data-sun])").count()) {
      /* The big top card when the event leads (v1.293.0), else its button. */
      await dr.pg.click(await dr.pg.locator("#spCard:visible").count() ? "#spCard" : "#toSpecial").catch(() => {});
      await dr.pg.waitForTimeout(2500);
      const on = await dr.pg.evaluate(() => ({ screen: (window.st || {}).screen, list: !!document.querySelector("#spModal.is-on") }));
      const stt = await dr.text();
      if (on.screen !== "stops" || on.list) bad.push("Driver App: event card opened " + (on.list ? "the list" : on.screen) + ", not its Stops and bookings");
      else if (stt.indexOf(sp.name) === -1) bad.push("Driver App: event card's Stops does not name " + sp.name);
      const row = dr.pg.locator("[data-callopen]").first();
      if (c.phase === "open" && await row.count()) {
        await row.click().catch(() => {});
        await dr.pg.waitForTimeout(2500);
        const ah = await dr.pg.evaluate(() => (document.getElementById("aheadModal") || {}).textContent || "");
        if (!/Call passenger/.test(ah)) bad.push("Driver App: event's booked stop gives no Call passenger: " + ah.replace(/\s+/g, " ").slice(0, 120));
      }
    }
    if (bad.length && process.env.SCREENS_DEBUG) console.log(drt.slice(0, 1500), "\nBROWSER NOW", await dr.pg.evaluate(() => new Date().toString()));
    await dr.ctx.close();
  } catch (e) {
    bad.push("could not run: " + String(e && e.message || e).slice(0, 200));
  } finally { stop(); }
  const line = (bad.length ? "  ✗ " : "  ✓ ") + d.kind + "/" + x.d.key + " " + c.phase + " " + c.action + (bad.length ? "   [" + bad.join("; ") + "]" : "");
  console.log(line);
  results.push({ ok: !bad.length, line });
  return bad;
} });
await browser.close();
srv.close();
const failed = results.filter((r) => !r.ok);
console.log("\n" + results.length + " screens checked, " + failed.length + " wrong, " + Math.round((RealDate.now() - t0) / 1000) + " s");
process.exit(failed.length ? 1 : 0);
