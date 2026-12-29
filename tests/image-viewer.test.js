const test = require("node:test");
const assert = require("node:assert/strict");
const { viewport } = require("../src/image-viewer.js");

test("fit shows the full figure at phone and tablet widths, even after a reset", () => {
  for (const width of [320, 375, 430, 768, 1366]) {
    const v = viewport(width, 700, 1500, 600);
    const fit = v.move(1);
    assert.equal(fit.w, width);
    assert.equal(fit.left, 0);
    assert.equal(fit.top, (700 - fit.h) / 2);
    v.move(3, { x: 50, y: -30 });
    assert.deepEqual(v.move(0), fit);
  }
});

test("fit also respects height and does not stretch small images", () => {
  assert.deepEqual(viewport(400, 300, 600, 900).move(1), { w: 200, h: 300, left: 100, top: 0, zoom: 1 });
  assert.equal(viewport(800, 600, 100, 200).move(1).h, 200);
});

test("pinch follows its midpoint and dragging cannot pan beyond a figure edge", () => {
  const v = viewport(400, 400, 1200, 1200);
  const zoomed = v.move(2, { x: 50, y: -20 }, { x: 80, y: -30 });
  assert.equal(zoomed.left + 250 * 2, 200 + 80);
  assert.equal(zoomed.top + 180 * 2, 200 - 30);
  const panned = v.move(v.zoom, undefined, { x: -900, y: 900 });
  assert.equal(panned.left, -400);
  assert.equal(panned.top, 0);
  assert.equal(v.move(1e4).zoom, v.max);
});
