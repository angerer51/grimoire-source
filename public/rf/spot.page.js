"use strict";
/* Warehouse Mode: "Where in the bin" (#536). One read-only screen the pick stop,
   the put-away stop and Find and move all open. It says whether the sort method
   pins the card to an EXACT spot or leaves it a RANGE (the card could be anywhere
   in it), in the desk's own words (core.js rfSpot). Never any money.

   Routes: #spot/here/<stack id>, #spot/put/<stack id>/<bin id>/<copies>.
   Back and Done both go back to the screen that opened it. */
(function () {
  const { esc, icon, head } = RF;
  const printing = c => [c.set, c.collector ? "#" + c.collector : ""].filter(Boolean).join(" ");

  RF.screen("spot", p => {
    const v = G.rfSpot(p[0], p[1], p[2], p[3]);
    if (!v) {
      return head("Where in the bin", { act: "spotBack" }) +
        '<div class="rf-empty">' + icon("circle-help") + "This bin has no sort order, or the card has moved.</div>" +
        '<div class="rf-actions"><button class="rf-btn gold" data-act="spotBack">Back</button></div>';
    }
    const tag = v.exact
      ? '<span class="rf-tag go">' + icon("target") + " Exact spot</span>"
      : '<span class="rf-tag warn">' + icon("layout-grid") + " Range</span>";
    return head("Where in the bin", { act: "spotBack" }) +
      '<div class="rf-body">' +
      '<div class="rf-eyebrow">' + (v.mode === "put" ? "Goes in " : "Sits in ") + esc(v.bin) + "</div>" +
      '<h2 class="rf-card-name">' + esc(v.name) + "</h2>" +
      '<div class="rf-card-sub">' + esc(printing(v)) + (v.copies > 1 ? " · " + v.copies + " copies" : "") + "</div>" +
      "<div>" + tag + "</div>" +
      '<div class="rf-big">' + esc(v.spot) + "</div>" +
      (v.exact ? "" : '<div class="rf-msg warn">' + esc(v.reason) + "</div>") +
      (v.section ? '<p class="rf-text">' + esc(v.section) + "</p>" : "") +
      (v.around ? '<p class="rf-text">' + esc(v.around) + ".</p>" : "") +
      "</div>" +
      '<div class="rf-actions"><button class="rf-btn gold" data-act="spotBack">' + icon("check") + " Done</button></div>";
  });
  RF.acts({ spotBack: () => { if (history.length > 1) history.back(); else RF.go("home"); } });
  // The button the three jobs show when the bin has a sort order.
  RF.spotButton = (mode, ...ids) =>
    '<a class="rf-btn quiet" href="' + esc(RF.hashOf("spot", mode, ...ids)) + '">' + icon("map-pin") + " Where in the bin</a>";
})();
