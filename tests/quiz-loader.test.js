const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createHash } = require("node:crypto");
const vm = require("node:vm");
const test = require("node:test");

const source = readFileSync("src/quiz-loader.js", "utf8");
const assets = JSON.parse(readFileSync("dist/manifest.js", "utf8").split(" = ")[1].slice(0, -1));

test("the production page has no external blocking dependencies and pins every route", () => {
  const html = readFileSync("dist/index.html", "utf8");
  assert.doesNotMatch(html, /<script src=|DOMContentLoaded/);
  assert.ok(html.includes("QuizBoot.start("));
  for (const asset of Object.values(assets)) {
    const bytes = readFileSync("dist/" + asset.path.split("?")[0]);
    assert.equal(createHash("sha384").update(bytes).digest("base64"), asset.hash);
    assert.ok(asset.mirrors.length);
    for (const url of asset.mirrors) assert.match(url, /^https:\/\/(cdn\.jsdelivr\.net|unpkg\.com)\//);
  }
});

function fixture(intercept) {
  const timers = new Map(), calls = [], executed = [], elements = {};
  const window = { quizAssets: assets, matchMedia: () => ({ matches: true }) };
  const state = { calls, executed, elements, window };
  const document = {
    baseURI: "https://example.org/", currentScript: { src: "" },
    documentElement: { classList: { toggle(name, value) { state[name] = value; } } },
    getElementById: id => elements[id] ??= {
      hidden: true, classList: { add() {}, remove() {} },
      replaceChildren(...children) { this.children = children; },
    },
    createElement: () => ({}),
    head: { appendChild({ textContent: key }) {
      executed.push(key);
      if (key === "vue") window.Vue = { createApp() {} };
      if (key === "maogai") window.QUESTIONS_DATA = [1];
      if (key === "mayuan") window.MAYUAN_QUESTIONS_DATA = [2];
      if (key === "account") window.supabase = { createClient() {} };
    } },
  };
  vm.runInNewContext(source, {
    window, document, URL, TextDecoder, AbortController,
    navigator: { clipboard: { writeText: text => { state.clipboard = text; } } },
    setTimeout(fn, delay) { timers.set(fn, delay); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    async fetch(url, init) {
      const key = Object.keys(assets).find(k => url.endsWith(assets[k].path) || assets[k].mirrors.includes(url));
      assert.equal(init.integrity, "sha384-" + assets[key].hash);
      assert.equal(init.credentials, "omit");
      assert.equal(init.referrerPolicy, "no-referrer");
      calls.push({ key, url, signal: init.signal });
      await intercept?.(key, url);
      return { ok: true, arrayBuffer: async () => new TextEncoder().encode(key).buffer };
    },
  });
  state.tick = delay => {
    for (const [fn, ms] of [...timers]) if (delay === ms && timers.delete(fn)) fn();
  };
  state.ready = window.QuizBoot.start(() => { state.started = true; });
  return state;
}

const settle = () => new Promise(resolve => setImmediate(resolve));
const stalled = new Promise(() => {});

test("a stalled account library does not gate either question bank or initiate extra downloads", async () => {
  const s = fixture(key => key === "account" ? stalled : undefined);
  await s.ready;
  assert.ok(s.started);
  assert.deepEqual(s.calls.map(c => c.key), ["vue", "maogai", "mayuan", "account"]);
  assert.deepEqual(s.executed.sort(), ["maogai", "mayuan", "vue"]);
});

test("a slow primary loses to a mirror and must not execute a second time", async () => {
  let release;
  const primary = new Promise(resolve => { release = resolve; });
  const s = fixture((key, url) => key === "vue" && url.includes("example.org") ? primary : undefined);
  await settle();
  s.tick(2500);
  await s.ready;
  assert.ok(s.started);
  assert.equal(s.calls.filter(c => c.key === "vue").length, 2);
  assert.ok(s.calls[0].signal.aborted);
  release();
  await settle();
  assert.equal(s.executed.filter(key => key === "vue").length, 1);
});

test("timeout shows and copies only failed resource names without any runtime details", async () => {
  const s = fixture((key, url) => {
    if (key === "maogai") throw new Error("user@example.org " + url);
    if (key === "vue") return stalled;
  });
  await settle();
  s.tick(2500);
  s.tick(5000);
  s.tick(8000);
  await s.ready;
  assert.equal(s.started, undefined);
  assert.equal(s.elements["startup-failure"].hidden, false);
  assert.equal(s.dark, true);
  assert.deepEqual(s.elements["missing-resources"].children.map(item => item.textContent), ["Vue", "毛概题库"]);
  await s.elements["copy-resources"].onclick();
  assert.equal(s.clipboard, "Vue\n毛概题库");
  assert.equal(s.elements["copy-label"].textContent, "已复制");
  s.tick(2000);
  assert.equal(s.elements["copy-label"].textContent, "复制诊断信息");
  assert.equal(s.calls.filter(c => c.key === "maogai").length, 2);
});

test("inaccessible browser storage falls back to current-page memory", async () => {
  const s = fixture();
  await s.ready;
  Object.defineProperty(s.window, "localStorage", { get() { throw Error("blocked"); } });
  const storage = s.window.QuizBoot.storage();
  assert.equal(storage.getItem("theme"), null);
  storage.setItem("theme", "dark");
  assert.equal(storage.getItem("theme"), "dark");
  storage.removeItem("theme");
  assert.equal(storage.getItem("theme"), null);
  assert.ok(storage.temporary);
});
