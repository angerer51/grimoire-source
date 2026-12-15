"use strict";
/* Printing packing slips on the PC's printer (#567), Windows only.

   A browser can't print without its dialog, so each sheet is photographed
   by headless Microsoft Edge (816 x 1056 CSS px at 3x, a 2448 x 3168 PNG:
   300 dpi on Letter) and the PNGs go to the printer through .NET's
   System.Drawing.Printing from PowerShell: no dialog, one job per order,
   ONE-SIDED (the owner's Brother prints two-sided by default, which would put
   two slips on one sheet), zero margins with the picture drawn at the
   paper's corner. Tried on the owner's Brother HL-L2460DW on 2026-12-13.

   Paper size per job (#578): Letter sheets and half sheets (two to a Letter
   sheet) print on the printer's Letter paper, as before. A 4x6 label is
   photographed at 384 x 576 CSS px and printed on the printer's paper size
   that measures 4 x 6 in (pickPaper: by size, not name, since label
   printers name it differently), at true size. A printer with no such size
   prints nothing and says so.

   Edge runs with its own throwaway profile and no network features; it only
   opens a local file. The working folder (in the data dir's tmp/) holds
   buyers' addresses, so it's deleted as soon as the job is handed over.

   printSheets() and listPrinters() are what packingSlips.js and the routes
   use; tests pass a stand-in instead. */

const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const { pathToFileURL } = require("url");

const EDGE_PATHS = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"
];
const EDGE_TIMEOUT_MS = 60000;
const PS_TIMEOUT_MS = 120000;

function notWindows() {
  return Object.assign(new Error("Printing slips works on Windows only."), { status: 501 });
}

function run(file, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) { err.stdout = String(stdout || ""); err.stderr = String(stderr || ""); reject(err); return; }
      resolve(String(stdout || ""));
    });
  });
}

function edgePath() {
  if (process.env.GRIMOIRE_EDGE) return process.env.GRIMOIRE_EDGE;
  return EDGE_PATHS.find(p => { try { return fs.statSync(p).isFile(); } catch (e) { return false; } }) || null;
}

function powershell(script, args, timeout) {
  return run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script].concat(args || []), timeout || PS_TIMEOUT_MS);
}

/* The printers Windows knows, default first: [{ name, isDefault, offline }]. */
const LIST_PS = [
  "$ErrorActionPreference = 'Stop'",
  "$list = @(Get-CimInstance -ClassName Win32_Printer | ForEach-Object { [pscustomobject]@{ name = $_.Name; isDefault = [bool]$_.Default; offline = ([bool]$_.WorkOffline -or $_.PrinterStatus -eq 7) } })",
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "ConvertTo-Json -InputObject $list -Compress"
].join("\r\n");

/* A printer's paper sizes (#578): -Printer names it. [{ name, kind (the
   driver's raw number), width, height }] in hundredths of an inch, as .NET
   reports them. Exit 3: no such printer. */
const PAPERS_PS = [
  "param([string]$Printer)",
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName System.Drawing",
  "$ps = New-Object System.Drawing.Printing.PrinterSettings",
  "$ps.PrinterName = $Printer",
  "if (-not $ps.IsValid) { exit 3 }",
  "$list = @($ps.PaperSizes | ForEach-Object { [pscustomobject]@{ name = $_.PaperName; kind = $_.RawKind; width = $_.Width; height = $_.Height } })",
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "ConvertTo-Json -InputObject $list -Compress"
].join("\r\n");

/* Sizes a job can be (slipDesigns' SIZES): what Edge photographs, in CSS px,
   and the picture's size on paper in hundredths of an inch. */
const PAGE = {
  letter: { css: [816, 1056], paper: [850, 1100] },
  half: { css: [816, 1056], paper: [850, 1100] },     // two halves on one Letter sheet
  label4x6: { css: [384, 576], paper: [400, 600] }
};
const pageOf = size => PAGE[size] || PAGE.letter;
/* 1/10 in either way: a metric 100 x 150 mm label (394 x 591) counts. */
const PAPER_SLACK = 10;
const NO_LABEL_PAPER = "This printer has no 4×6 paper size; pick your label printer in Packing slips.";

/* The paper a label job prints on: the printer's size measuring 4 x 6 in
   upright (or 6 x 4, turned), the closest if several. null: there's none. */
function pickPaper(papers, size) {
  const want = pageOf(size).paper;
  let best = null;
  for (const p of Array.isArray(papers) ? papers : []) {
    const w = Number(p && p.width), h = Number(p && p.height);
    if (!Number.isFinite(w) || !Number.isFinite(h)) continue;
    for (const [a, b, turned] of [[w, h, false], [h, w, true]]) {
      const off = Math.abs(a - want[0]) + Math.abs(b - want[1]);
      if (Math.abs(a - want[0]) <= PAPER_SLACK && Math.abs(b - want[1]) <= PAPER_SLACK && (!best || off < best.off)) {
        best = { name: String(p.name || ""), kind: Number(p.kind) || 0, width: w, height: h, turned, off };
      }
    }
  }
  if (!best) return null;
  delete best.off;
  return best;
}

/* Prints the PNGs of one job: -JobFile names a JSON { printer, name, pages[],
   toFile?, draw: [w, h] (hundredths of an inch), paper? }. No paper: the
   printer's Letter. paper { name, kind, turned } (a label): that size,
   landscape when the driver lists it as 6 x 4. Exit 3: no such printer; 4:
   Windows has it as offline; 5: the paper isn't there any more. */
const PRINT_PS = [
  "param([string]$JobFile)",
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName System.Drawing",
  "$job = Get-Content -Raw -Encoding UTF8 -LiteralPath $JobFile | ConvertFrom-Json",
  "$p = Get-CimInstance -ClassName Win32_Printer | Where-Object { $_.Name -eq $job.printer } | Select-Object -First 1",
  "if (-not $p) { exit 3 }",
  "if (-not $job.toFile -and ($p.WorkOffline -or $p.PrinterStatus -eq 7)) { exit 4 }",
  "$script:images = @($job.pages | ForEach-Object { [System.Drawing.Image]::FromFile($_) })",
  "$script:i = 0",
  "try {",
  "  $doc = New-Object System.Drawing.Printing.PrintDocument",
  "  $doc.DocumentName = $job.name",
  "  $doc.PrinterSettings.PrinterName = $job.printer",
  "  if (-not $doc.PrinterSettings.IsValid) { exit 3 }",
  "  if ($job.toFile) { $doc.PrinterSettings.PrintToFile = $true; $doc.PrinterSettings.PrintFileName = $job.toFile }",
  "  $doc.PrinterSettings.Duplex = [System.Drawing.Printing.Duplex]::Simplex",
  "  if ($job.paper) {",
  "    $paper = $doc.PrinterSettings.PaperSizes | Where-Object { $_.RawKind -eq $job.paper.kind -and $_.PaperName -eq $job.paper.name } | Select-Object -First 1",
  "    if (-not $paper) { exit 5 }",
  "    $doc.DefaultPageSettings.PaperSize = $paper",
  "    $doc.DefaultPageSettings.Landscape = [bool]$job.paper.turned",
  "  } else {",
  "    $letter = $doc.PrinterSettings.PaperSizes | Where-Object { $_.Kind -eq [System.Drawing.Printing.PaperKind]::Letter } | Select-Object -First 1",
  "    if ($letter) { $doc.DefaultPageSettings.PaperSize = $letter }",
  "    $doc.DefaultPageSettings.Landscape = $false",
  "  }",
  "  $doc.DefaultPageSettings.Margins = New-Object System.Drawing.Printing.Margins(0, 0, 0, 0)",
  "  $doc.OriginAtMargins = $false",
  "  $doc.PrintController = New-Object System.Drawing.Printing.StandardPrintController",
  "  $doc.add_PrintPage({ param($s, $e)",
  "    $e.Graphics.DrawImage($script:images[$script:i], -$e.PageSettings.HardMarginX, -$e.PageSettings.HardMarginY, [int]$job.draw[0], [int]$job.draw[1])",
  "    $script:i++",
  "    $e.HasMorePages = ($script:i -lt $script:images.Count)",
  "  })",
  "  $doc.Print()",
  "} finally { $script:images | ForEach-Object { $_.Dispose() } }",
  "Write-Output ('PRINTED ' + $script:i)"
].join("\r\n");

let workRoot = null;
/* Where the working folders go: the data dir's tmp/ (set by init). */
function init(opts) { workRoot = (opts && opts.workDir) || null; }

async function workDir() {
  const root = workRoot || require("os").tmpdir();
  const dir = path.join(root, "slips-" + crypto.randomBytes(6).toString("hex"));
  await fsp.mkdir(dir, { recursive: true });
  return dir;
}

async function listPrinters() {
  if (process.platform !== "win32") throw notWindows();
  const dir = await workDir();
  try {
    const script = path.join(dir, "list.ps1");
    await fsp.writeFile(script, LIST_PS);
    const out = (await powershell(script, [], 30000)).trim();
    const list = out ? JSON.parse(out) : [];
    return (Array.isArray(list) ? list : [list]).filter(p => p && p.name)
      .map(p => ({ name: String(p.name), isDefault: !!p.isDefault, offline: !!p.offline }))
      .sort((a, b) => (b.isDefault - a.isDefault) || a.name.localeCompare(b.name));
  } catch (e) {
    throw Object.assign(new Error("Couldn't list this PC's printers: " + (e.stderr || e.message).trim().split(/\r?\n/)[0]), { status: 500 });
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/* Photographs one sheet's HTML into a PNG with headless Edge, at the job's
   size (CSS px, drawn at 3x). */
async function renderPng(edge, htmlFile, pngFile, profileDir, css) {
  await run(edge, [
    "--headless", "--disable-gpu", "--hide-scrollbars", "--no-first-run", "--no-default-browser-check",
    "--disable-extensions", "--disable-sync", "--disable-background-networking", "--disable-component-update",
    // As tools/screenshot.js: a fresh profile must never sign in to the
    // owner's Edge sync (2026-10-15), nor make a sound.
    "--disable-features=msEdgeSync,EdgeSignin,msImplicitSignin", "--mute-audio",
    "--user-data-dir=" + profileDir, "--force-device-scale-factor=3", "--window-size=" + css[0] + "," + css[1],
    "--run-all-compositor-stages-before-draw", "--virtual-time-budget=4000",
    "--screenshot=" + pngFile, pathToFileURL(htmlFile).href
  ], EDGE_TIMEOUT_MS).catch(e => { throw new Error("Microsoft Edge couldn't draw the slip (" + (e.killed ? "it took too long" : e.message.split(/\r?\n/)[0]) + ")."); });
  const st = await fsp.stat(pngFile).catch(() => null);
  if (!st || !st.size) throw new Error("Microsoft Edge didn't draw the slip.");
}

/* Sheets (whole HTML documents) to PNGs in a fresh working folder, at a
   paper size (slipDesigns' SIZES; Letter when left out). The caller
   removes the folder. */
async function render(sheets, size) {
  const edge = edgePath();
  if (!edge) throw new Error("Microsoft Edge isn't installed on this PC, and slips are drawn with it.");
  const dir = await workDir();
  const pngs = [];
  try {
    for (let i = 0; i < sheets.length; i++) {
      const html = path.join(dir, "sheet-" + (i + 1) + ".html");
      const png = path.join(dir, "sheet-" + (i + 1) + ".png");
      await fsp.writeFile(html, sheets[i]);
      await renderPng(edge, html, png, path.join(dir, "edge"), pageOf(size).css);
      pngs.push(png);
    }
  } catch (e) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
  return { dir, pngs };
}

/* A printer's paper sizes (PAPERS_PS). Throws a plain message. */
async function listPapers(printer) {
  const dir = await workDir();
  try {
    const script = path.join(dir, "papers.ps1");
    await fsp.writeFile(script, PAPERS_PS);
    const out = (await powershell(script, ["-Printer", printer], 30000)).trim();
    const list = out ? JSON.parse(out) : [];
    return Array.isArray(list) ? list : [list];
  } catch (e) {
    if (e.code === 3) throw new Error("The printer \"" + printer + "\" isn't on this PC any more. Pick it again in Settings.");
    throw new Error("Couldn't read the printer's paper sizes (" + ((e.stderr || "").trim().split(/\r?\n/)[0] || e.message.split(/\r?\n/)[0]) + ").");
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/* Prints one job's sheets, one-sided, at its paper size (opts.size: a
   slipDesigns size id; Letter when left out). A 4x6 job finds its paper
   first and prints nothing if the printer has none. opts.toFile: send the
   job to a file instead (a manual check with "Microsoft Print to PDF");
   opts.keep: leave the working folder. Throws a plain message the page can
   show. */
async function printSheets(printer, sheets, jobName, opts) {
  opts = opts || {};
  if (process.platform !== "win32") throw notWindows();
  if (!printer) throw new Error("No printer is picked.");
  let paper = null;
  if (opts.size === "label4x6") {
    paper = pickPaper(await listPapers(printer), opts.size);
    if (!paper) throw new Error(NO_LABEL_PAPER);
  }
  const { dir, pngs } = await render(sheets, opts.size);
  try {
    const jobFile = path.join(dir, "job.json");
    const script = path.join(dir, "print.ps1");
    await fsp.writeFile(jobFile, JSON.stringify({ printer, name: String(jobName || "Packing slip").slice(0, 120), pages: pngs,
      toFile: opts.toFile || null, draw: pageOf(opts.size).paper, paper }));
    await fsp.writeFile(script, PRINT_PS);
    try {
      await powershell(script, ["-JobFile", jobFile]);
    } catch (e) {
      if (e.code === 3) throw new Error("The printer \"" + printer + "\" isn't on this PC any more. Pick it again in Settings.");
      if (e.code === 4) throw new Error("Windows says the printer \"" + printer + "\" is off or offline.");
      if (e.code === 5) throw new Error(NO_LABEL_PAPER);
      throw new Error("Windows couldn't print (" + ((e.stderr || "").trim().split(/\r?\n/)[0] || (e.killed ? "it took too long" : e.message.split(/\r?\n/)[0])) + ").");
    }
  } finally {
    if (!opts.keep) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  return { sheets: pngs.length, dir: opts.keep ? dir : null };
}

module.exports = { init, listPrinters, listPapers, pickPaper, printSheets, render, edgePath, PRINT_PS, LIST_PS, PAPERS_PS, NO_LABEL_PAPER };
