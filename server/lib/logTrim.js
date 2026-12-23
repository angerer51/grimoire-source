"use strict";
/* server.log keeps the last 90 days, for everyone (#585, privacy.html
   section 4): a deleted account's old lines age out with everyone else's.
   Run once a day (server/index.js runDueJobs, jobs.logTrimDay) on
   server.log and its one rotated copy, server.log.1.

   A line starts with index.js stamp(): "YYYY-MM-DD HH:MM:SS  " in UTC. A
   line without one (a stack trace, or a crash message a restarted
   process's stderr wrote) goes with the line above it; lines before the
   first stamp go with the first stamped line.

   Synchronous from read to write, so none of this process's own log lines
   (fs.appendFileSync) can land in between, and it rewrites the file in
   place rather than swapping in a new one: a restarted child's stderr,
   which has server.log open, keeps writing to the same file. Nothing is
   held open afterwards (CLAUDE.md, checkRestartRequest). */

const fs = require("fs");

const KEEP_DAYS = 90;
const DAY_MS = 86400000;
const STAMP = /^(\d{4}-\d{2}-\d{2}) \d{2}:\d{2}:\d{2}\s/;

/* Drops the lines older than `days` from one file. Returns how many lines
   went. A rotated copy left with nothing is deleted (opts.removeIfEmpty). */
function trimFile(file, now, days, opts) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch (e) { return 0; }
  const cutoff = new Date((Number(now) || Date.now()) - (Number(days) || KEEP_DAYS) * DAY_MS).toISOString().slice(0, 10);
  const lines = text.split("\n");
  const first = lines.map(l => STAMP.exec(l)).find(Boolean);
  let keep = first ? first[1] >= cutoff : true;
  const out = [];
  let dropped = 0;
  for (const line of lines) {
    const m = STAMP.exec(line);
    if (m) keep = m[1] >= cutoff;
    if (keep) out.push(line);
    else if (line) dropped++;
  }
  if (!dropped) return 0;
  const rest = out.join("\n");
  if (!rest.trim() && opts && opts.removeIfEmpty) fs.rmSync(file, { force: true });
  else fs.writeFileSync(file, rest.trim() ? rest : "");
  return dropped;
}

/* server.log and server.log.1. Returns how many lines went in all. */
function trim(logFile, now, days) {
  return trimFile(logFile + ".1", now, days, { removeIfEmpty: true }) + trimFile(logFile, now, days);
}

module.exports = { trim, trimFile, KEEP_DAYS };
