(function (root) {
  const clamp = (value, limit) => Math.max(-limit, Math.min(limit, value));

  // All points are relative to the centre of the visible stage. Zoom keeps the
  // same image point under the cursor or the moving midpoint of a pinch.
  function viewport(width, height, imageWidth, imageHeight) {
    const fit = Math.min(width / imageWidth, height / imageHeight, 1);
    const max = Math.max(5, 1 / fit);
    let x = 0, y = 0, zoom = 1;
    function move(next, from = { x: 0, y: 0 }, to = from) {
      next = Math.max(1, Math.min(max, next));
      const w = imageWidth * fit * next, h = imageHeight * fit * next;
      x = clamp(to.x + (x - from.x) * next / zoom, Math.max(0, (w - width) / 2));
      y = clamp(to.y + (y - from.y) * next / zoom, Math.max(0, (h - height) / 2));
      zoom = next;
      return { left: (width - w) / 2 + x, top: (height - h) / 2 + y, w, h, zoom };
    }
    return { move, max, get zoom() { return zoom; } };
  }

  function mount(dialog) {
    const stage = dialog.querySelector(".image-stage");
    const image = stage.querySelector("img");
    const minus = dialog.querySelector("[data-zoom-out]");
    const plus = dialog.querySelector("[data-zoom-in]");
    const reset = dialog.querySelector("[data-zoom-reset]");
    const percent = dialog.querySelector("output");
    const lifetime = new AbortController();
    const on = (el, type, fn) => el.addEventListener(type, fn, { signal: lifetime.signal });
    const pointers = new Map();
    let view, tapStart, lastTap;
    function draw(...args) {
      if (!view) return;
      const { left, top, w, h, zoom } = view.move(...args);
      image.style.width = w + "px";
      image.style.height = h + "px";
      image.style.transform = "translate3d(" + left + "px," + top + "px,0)";
      image.style.visibility = "visible";
      stage.classList.toggle("magnified", zoom > 1);
      minus.disabled = reset.disabled = zoom === 1;
      plus.disabled = zoom === view.max;
      percent.textContent = Math.round(zoom * 100) + "%";
    }
    function fit() {
      if (!image.naturalWidth || !image.naturalHeight || !stage.clientWidth || !stage.clientHeight) return;
      view = viewport(stage.clientWidth, stage.clientHeight, image.naturalWidth, image.naturalHeight);
      draw(1);
    }
    const observer = new ResizeObserver(fit);
    observer.observe(stage);
    on(image, "load", fit);
    on(dialog, "close", () => {
      observer.disconnect();
      lifetime.abort();
    });
    fit();
    on(minus, "click", () => draw(view.zoom / 1.5));
    on(plus, "click", () => draw(view.zoom * 1.5));
    on(reset, "click", () => draw(1));
    const arrows = { ArrowLeft: [50, 0], ArrowRight: [-50, 0], ArrowUp: [0, 50], ArrowDown: [0, -50] };
    on(dialog, "keydown", event => {
      if (!view || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === "+" || event.key === "=") draw(view.zoom * 1.5);
      else if (event.key === "-") draw(view.zoom / 1.5);
      else if (event.key === "0") draw(1);
      else if (Object.hasOwn(arrows, event.key)) {
        const [x, y] = arrows[event.key];
        draw(view.zoom, undefined, { x, y });
      } else return;
      event.preventDefault();
    });
    function point(event) {
      const rect = stage.getBoundingClientRect();
      return { x: event.clientX - rect.left - rect.width / 2, y: event.clientY - rect.top - rect.height / 2 };
    }
    on(stage, "wheel", event => {
      if (!view || !event.deltaY) return;
      event.preventDefault();
      draw(view.zoom * (event.deltaY < 0 ? 1.2 : 1 / 1.2), point(event));
    });
    const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
    function gesture() {
      const [a, b] = pointers.values();
      if (!b) return { centre: a, span: 1 };
      return { centre: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, span: Math.max(1, distance(a, b)) };
    }
    on(stage, "pointerdown", event => {
      if (!view || event.button !== 0 || pointers.size >= 2) return;
      stage.setPointerCapture(event.pointerId);
      const p = point(event);
      pointers.set(event.pointerId, p);
      tapStart = pointers.size === 1 ? { ...p, time: event.timeStamp } : null;
      if (!tapStart) lastTap = null;
    });
    on(stage, "pointermove", event => {
      if (!pointers.has(event.pointerId)) return;
      const before = gesture(), p = point(event);
      if (tapStart && distance(tapStart, p) > 6) tapStart = lastTap = null;
      pointers.set(event.pointerId, p);
      const after = gesture();
      draw(view.zoom * after.span / before.span, before.centre, after.centre);
    });
    function finish(event) {
      if (!pointers.delete(event.pointerId)) return;
      if (event.type !== "pointerup" || !tapStart || event.timeStamp - tapStart.time > 320) {
        tapStart = lastTap = null;
        return;
      }
      if (lastTap && tapStart.time - lastTap.time < 350 && distance(tapStart, lastTap) < 28) {
        draw(view.zoom > 1 ? 1 : 2.5, tapStart);
        lastTap = null;
      } else lastTap = tapStart;
      tapStart = null;
    }
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) on(stage, type, finish);
  }

  root.QuizImageViewer = { mount, viewport };
  if (typeof module === "object") module.exports = root.QuizImageViewer;
})(globalThis);
