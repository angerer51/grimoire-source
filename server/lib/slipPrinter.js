"use strict";
/* Printing packing slips on the PC's printer (#567), Windows only.

   A browser can't print without its dialog, so each sheet is photographed
   by headless Microsoft Edge (816 x 1056 CSS px at 3x, a 2448 x 3168 PNG:
   300 dpi on Letter) and the PNGs go to the printer through .NET's
   System.Drawing.Printing from PowerShell: no dialog, one job per order,
   ONE-SIDED (the owner's Brother prints two-sided by default, which would put
   two slips on one sheet), zero margins with the picture drawn at the
   paper's corner. Tried on the owner's Brother HL-L2460DW on 2026-12-13.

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

/* Prints the PNGs of one job: -JobFile names a JSON { printer, name, pages[],
   toFile? }. Exit 3: no such printer; 4: Windows has it as offline. */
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
  "  $letter = $doc.PrinterSettings.PaperSizes | Where-Object { $_.Kind -eq [System.Drawing.Printing.PaperKind]::Letter } | Select-Object -First 1",
  "  if ($letter) { $doc.DefaultPageSettings.PaperSize = $letter }",
  "  $doc.DefaultPageSettings.Landscape = $false",
  "  $doc.DefaultPageSettings.Margins = New-Object System.Drawing.Printing.Margins(0, 0, 0, 0)",
  "  $doc.OriginAtMargins = $false",
  "  $doc.PrintController = New-Object System.Drawing.Printing.StandardPrintController",
  "  $doc.add_PrintPage({ param($s, $e)",
  "    $e.Graphics.DrawImage($script:images[$script:i], -$e.PageSettings.HardMarginX, -$e.PageSettings.HardMarginY, 850, 1100)",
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

/* Photographs one sheet's HTML into a PNG with headless Edge. */
async function renderPng(edge, htmlFile, pngFile, profileDir) {
  await run(edge, [
    "--headless", "--disable-gpu", "--hide-scrollbars", "--no-first-run", "--no-default-browser-check",
    "--disable-extensions", "--disable-sync", "--disable-background-networking", "--disable-component-update",
    // As tools/screenshot.js: a fresh profile must never sign in to the
    // owner's Edge sync (2026-10-15), nor make a sound.
    "--disable-features=msEdgeSync,EdgeSignin,msImplicitSignin", "--mute-audio",
    "--user-data-dir=" + profileDir, "--force-device-scale-factor=3", "--window-size=816,1056",
    "--run-all-compositor-stages-before-draw", "--virtual-time-budget=4000",
    "--screenshot=" + pngFile, pathToFileURL(htmlFile).href
  ], EDGE_TIMEOUT_MS).catch(e => { throw new Error("Microsoft Edge couldn't draw the slip (" + (e.killed ? "it took too long" : e.message.split(/\r?\n/)[0]) + ")."); });
  const st = await fsp.stat(pngFile).catch(() => null);
  if (!st || !st.size) throw new Error("Microsoft Edge didn't draw the slip.");
}

/* Sheets (whole HTML documents) to PNGs in a fresh working folder. opts.keep:
   leave the folder (a dry run); otherwise the caller removes it. */
async function render(sheets) {
  const edge = edgePath();
  if (!edge) throw new Error("Microsoft Edge isn't installed on this PC, and slips are drawn with it.");
  const dir = await workDir();
  const pngs = [];
  try {
    for (let i = 0; i < sheets.length; i++) {
      const html = path.join(dir, "sheet-" + (i + 1) + ".html");
      const png = path.join(dir, "sheet-" + (i + 1) + ".png");
      await fsp.writeFile(html, sheets[i]);
      await renderPng(edge, html, png, path.join(dir, "edge"));
      pngs.push(png);
    }
  } catch (e) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
  return { dir, pngs };
}

/* Prints one order's sheets as one job, one-sided. opts.toFile: send the job
   to a file instead (a manual check with "Microsoft Print to PDF"); opts.keep:
   leave the working folder. Throws a plain message the page can show. */
async function printSheets(printer, sheets, jobName, opts) {
  opts = opts || {};
  if (process.platform !== "win32") throw notWindows();
  if (!printer) throw new Error("No printer is picked.");
  const { dir, pngs } = await render(sheets);
  try {
    const jobFile = path.join(dir, "job.json");
    const script = path.join(dir, "print.ps1");
    await fsp.writeFile(jobFile, JSON.stringify({ printer, name: String(jobName || "Packing slip").slice(0, 120), pages: pngs, toFile: opts.toFile || null }));
    await fsp.writeFile(script, PRINT_PS);
    try {
      await powershell(script, ["-JobFile", jobFile]);
    } catch (e) {
      if (e.code === 3) throw new Error("The printer \"" + printer + "\" isn't on this PC any more. Pick it again in Settings.");
      if (e.code === 4) throw new Error("Windows says the printer \"" + printer + "\" is off or offline.");
      throw new Error("Windows couldn't print (" + ((e.stderr || "").trim().split(/\r?\n/)[0] || (e.killed ? "it took too long" : e.message.split(/\r?\n/)[0])) + ").");
    }
  } finally {
    if (!opts.keep) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  return { sheets: pngs.length, dir: opts.keep ? dir : null };
}

module.exports = { init, listPrinters, printSheets, render, edgePath, PRINT_PS, LIST_PS };
