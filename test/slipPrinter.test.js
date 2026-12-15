"use strict";
/* #578: the label printer's 4 x 6 paper, picked by its size. */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const printer = require(path.join(__dirname, "..", "server", "lib", "slipPrinter"));

// Paper sizes as a fake printer's driver lists them (hundredths of an inch).
const LETTER = { name: "Letter", kind: 1, width: 850, height: 1100 };
const A4 = { name: "A4", kind: 9, width: 827, height: 1169 };

test("a 4 x 6 label: found by its size whatever the driver calls it, either way round, or not at all", () => {
  const fourBySix = { name: "User defined 4x6", kind: 256, width: 400, height: 600 };
  assert.deepEqual(printer.pickPaper([LETTER, fourBySix, A4], "label4x6"), { name: "User defined 4x6", kind: 256, width: 400, height: 600, turned: false });
  // Metric 100 x 150 mm is 3.94 x 5.91 in: close enough.
  assert.equal(printer.pickPaper([{ name: "100mm x 150mm", kind: 300, width: 394, height: 591 }], "label4x6").name, "100mm x 150mm");
  // Listed as 6 x 4: picked, printed landscape.
  const turned = printer.pickPaper([{ name: "Shipping label", kind: 301, width: 600, height: 400 }], "label4x6");
  assert.equal(turned.turned, true);
  // The closest when two are near.
  assert.equal(printer.pickPaper([{ name: "near", width: 405, height: 604 }, { name: "exact", width: 400, height: 600 }], "label4x6").name, "exact");
  // No 4 x 6 (a 4 x 4, a 2.25 x 1.25, an office printer): none, and the refusal says what to do.
  assert.equal(printer.pickPaper([LETTER, A4, { name: "4x4", width: 400, height: 400 }, { name: "2.25x1.25", width: 225, height: 125 }], "label4x6"), null);
  assert.equal(printer.pickPaper([], "label4x6"), null);
  assert.equal(printer.pickPaper(null, "label4x6"), null);
  assert.match(printer.NO_LABEL_PAPER, /4×6 paper size/);
});
