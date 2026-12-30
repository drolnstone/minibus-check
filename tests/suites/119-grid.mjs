/* THE GRID, ON EVERY RUN. 28 December 2026, audit PR 1-304; part two the
   same night (hand over, checks and defects, the rota, the apps agreeing).

   Asim: "My goal is about anytime, anywhere, any route, any setting." Every
   change, at every point of the day, on every kind of day, both routes or
   North called off: answered, sent once, nobody told twice, told or
   refused, a driver's ask reaches a coordinator and the answer reaches the
   driver, sheet or no sheet, and the three apps show the same thing. See
   tests/grid/grid.mjs. The five days run side by side, one process each. */

import { join } from "node:path";
import { spawn } from "node:child_process";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { Suite } from "../lib/t.mjs";

const CHECKS = ["A", "B", "C", "D", "E", "F", "G"];
const WHAT = { A: "answered in words", B: "sent once", C: "nobody told twice", D: "told or refused", E: "a driver's ask reaches a coordinator",
               F: "the apps agree with the server", G: "whoever it is about is told",
               H: "a failed push is tried again and arrives" };

export default async function (root) {
  const s = new Suite("the grid: every change x every moment x every kind of day");
  const dir = mkdtempSync(join(tmpdir(), "grid-"));
  /* Each day twice: as it is, and with every alert's first push failing
     for a minute (H, audit PR 313): it must still arrive, once. */
  const days = ["sun", "split", "night", "day", "journey"];
  /* GRID_MODES=plain or fail runs one of the two (CI runs them as two jobs
     side by side); unset, both. */
  const modes = String(process.env.GRID_MODES || "plain,fail").split(",");
  const jobs = (modes.indexOf("plain") !== -1 ? days.map((d) => ({ d, fail: false })) : [])
    .concat(modes.indexOf("fail") !== -1 ? days.map((d) => ({ d, fail: true })) : []);
  const runs = await Promise.all(jobs.map(({ d, fail }) => new Promise((done) => {
    const out = join(dir, d + (fail ? "-fail" : "") + ".json");
    const p = spawn(process.execPath, [join(root, "tests", "grid", "grid.mjs"), d],
                    { env: Object.assign({}, process.env, { GRID_OUT: out, TZ: "Europe/London" }, fail ? { GRID_FAIL: "1" } : {}), stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (b) => { err += b; });
    p.on("close", (code) => {
      let cells = null;
      try { cells = JSON.parse(readFileSync(out, "utf8")); } catch (e) {}
      done({ day: d + (fail ? " (pushes failing first)" : ""), fail, code, err, cells });
    });
  })));
  const { ASKED, AREAS } = await import(join(root, "tests", "grid", "grid.mjs"));
  const asked = {};
  for (const r of runs) {
    s.test("grid " + r.day + ": ran", (a) => {
      a.ok(r.code === 0 && Array.isArray(r.cells) && r.cells.length > 50, "exit " + r.code + " " + r.err.split("\n").filter((l) => !/Experimental|trace-warnings/.test(l)).join(" ").slice(0, 400));
    });
    if (!r.cells) continue;
    for (const c of r.cells) for (const q of c.asked || []) asked[q] = (asked[q] || 0) + 1;
    if (r.fail) {
      s.test("grid " + r.day + ": pushes failed and were tried again", (a) => {
        a.ok(r.cells.some((c) => c.failedN > 0), "no push failed: the failing stub did nothing");
      });
    }
    for (const [area, ids] of Object.entries(AREAS)) {
      const cells = r.cells.filter((c) => ids.indexOf(c.action) !== -1);
      if (!cells.length) continue;
      for (const k of (r.fail ? ["C", "H"] : CHECKS)) {
        s.test("grid " + r.day + " " + area + ": " + WHAT[k] + ", every cell", (a) => {
          const bad = cells.filter((c) => c[k] === false).map((c) => c.day + (c.off ? "/N-off" : "") + " " + c.phase + " " + c.action +
            (k === "A" ? " (" + c.error.slice(0, 80) + ")" : k === "C" ? " (" + c.twice.join(" / ").slice(0, 120) + ")" :
             k === "F" ? " (" + (c.disagree || []).join("; ").slice(0, 160) + ")" : k === "G" ? " (not told: " + (c.notTold || []).join(", ") + ")" :
             k === "H" ? " (never arrived: " + (c.missed || []).join(" / ").slice(0, 160) + ")" : ""));
          a.eq(bad.length, 0, bad.join("; "));
        });
      }
    }
  }
  /* Each question put to Asim is still found: one that no longer turns up
     has been fixed or changed, and comes off the list. */
  for (const q of ASKED) {
    s.test("grid: asked of Asim, still open: " + q.id, (a) => { a.ok((asked[q.id] || 0) > 0, q.id + " no longer found; take it off ASKED"); });
  }
  return s;
}
