const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createHash } = require("node:crypto");
const vm = require("node:vm");
const test = require("node:test");

const source = readFileSync("src/quiz-loader.js", "utf8");
const manifest = {};
vm.runInNewContext(readFileSync("dist/manifest.js", "utf8"), { window: manifest });
const assets = manifest.quizAssets;

test("the manifest covers both banks before either file executes", () => {
  const { loadQuestionIds } = require("../scripts/generate-valid-question-sql.js");
  assert.deepEqual([...manifest.quizQuestionIds], loadQuestionIds("."));
});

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
  let now = 0;
  const window = Object.assign(new EventTarget(), { quizAssets: assets, matchMedia: () => ({ matches: true }) });
  const state = { calls, executed, elements, window, mounts: 0, reloads: 0 };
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
    Date: { now: () => now },
    location: { reload: () => state.reloads++ },
    navigator: { clipboard: { writeText: text => { state.clipboard = text; } } },
    setTimeout(fn, delay) { timers.set(fn, { at: now + delay }); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    setInterval(fn, delay) { timers.set(fn, { at: now + delay, interval: delay }); return fn; },
    clearInterval(fn) { timers.delete(fn); },
    async fetch(url, init) {
      const key = Object.keys(assets).find(k => url.endsWith(assets[k].path) || assets[k].mirrors.includes(url));
      assert.equal(init.integrity, "sha384-" + assets[key].hash);
      assert.equal(init.credentials, "omit");
      assert.equal(init.referrerPolicy, "no-referrer");
      calls.push({ key, url, signal: init.signal, at: now });
      await intercept?.(key, url);
      return { ok: true, arrayBuffer: async () => new TextEncoder().encode(key).buffer };
    },
  });
  state.tick = async delay => {
    const end = now + delay;
    await settle();
    while (timers.size) {
      const [fn, timer] = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (timer.at > end) break;
      now = timer.at;
      if (timer.interval) timer.at += timer.interval;
      else timers.delete(fn);
      fn();
      await settle();
    }
    now = end;
  };
  state.ready = window.QuizBoot.start(() => { state.started = true; state.mounts++; });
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

test("a stalled bank cannot delay the other subject and a failed bank can retry in place", async () => {
  for (const subject of ["maogai", "mayuan"]) {
    let stalledBank = true;
    const s = fixture(key => key === subject && stalledBank ? stalled : undefined);
    await settle();
    assert.equal(s.mounts, 1);
    await s.tick(180_000);
    assert.equal(await s.window.QuizBoot.banks[subject], false);
    stalledBank = false;
    assert.equal(await s.window.QuizBoot.load(subject), true);
    assert.equal(s.mounts, 1);
    assert.equal(s.executed.filter(key => key === subject).length, 1);
  }
});

test("a slow primary loses to a mirror and must not execute a second time", async () => {
  let release;
  const primary = new Promise(resolve => { release = resolve; });
  const s = fixture((key, url) => key === "vue" && url.includes("example.org") ? primary : undefined);
  await settle();
  await s.tick(2500);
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
  await s.tick(179_999);
  assert.equal(s.elements["startup-failure"], undefined);
  assert.deepEqual(s.calls.filter(c => c.key === "vue").map(c => c.at), [0, 2500, 5000]);
  await s.tick(1);
  await s.ready;
  assert.equal(s.started, undefined);
  assert.equal(s.elements["startup-failure"].hidden, false);
  assert.equal(s.dark, true);
  assert.deepEqual(s.elements["missing-resources"].children.map(item => item.textContent), ["Vue", "毛概题库"]);
  await s.elements["copy-resources"].onclick();
  assert.equal(s.clipboard, "Vue\n毛概题库");
  assert.equal(s.elements["copy-label"].textContent, "已复制");
  await s.tick(2000);
  assert.equal(s.elements["copy-label"].textContent, "复制诊断信息");
  assert.equal(s.calls.filter(c => c.key === "maogai").length, 2);
});

test("retry downloads only missing files, updates diagnostics and mounts once on reconnect", async () => {
  const failed = new Set(["vue", "maogai", "mayuan"]);
  const s = fixture(key => {
    if (failed.has(key)) throw Error("offline");
  });
  await s.ready;
  const beforeRetry = s.calls.length;
  failed.delete("vue");
  await s.tick(4999);
  assert.equal(s.calls.length, beforeRetry);
  await s.tick(1);
  assert.deepEqual(s.elements["missing-resources"].children.map(i => i.textContent), ["毛概题库", "马原题库"]);
  await s.elements["copy-resources"].onclick();
  assert.equal(s.clipboard, "毛概题库\n马原题库");
  assert.equal(s.calls.filter(c => c.key === "maogai").length, 4);
  assert.equal(s.mounts, 0);
  failed.clear();
  s.window.dispatchEvent(new Event("online"));
  await settle();
  assert.equal(s.elements["startup-failure"].hidden, true);
  assert.equal(s.elements.app.hidden, false);
  assert.equal(s.mounts, 1);
  const recovered = s.calls.length;
  await s.tick(310_000);
  s.window.dispatchEvent(new Event("online"));
  await settle();
  assert.equal(s.calls.length, recovered);
  assert.equal(s.mounts, 1);
});

test("a three minute timeout starts a separate five minute retry window with a hard cutoff", async () => {
  let finish;
  const slow = new Promise(resolve => { finish = resolve; });
  const s = fixture(key => key === "vue" ? slow : undefined);
  await s.tick(180_000);
  await s.ready;
  const vue = () => s.calls.filter(c => c.key === "vue");
  assert.ok(vue().every(c => c.signal.aborted));
  await s.tick(299_999);
  assert.equal(s.mounts, 0);
  assert.ok(vue().some(c => c.at > 300_000 && !c.signal.aborted));
  assert.equal(vue().filter(c => c.url.includes("example.org")).length, 3);
  await s.tick(1);
  assert.ok(vue().every(c => c.signal.aborted));
  const count = s.calls.length;
  finish();
  s.window.dispatchEvent(new Event("online"));
  await s.tick(600_000);
  assert.equal(s.calls.length, count);
  assert.equal(s.mounts, 0);
  assert.equal(s.executed.includes("vue"), false);
  assert.equal(s.elements["startup-failure"].hidden, false);
  s.elements["retry-startup"].onclick();
  assert.equal(s.reloads, 1);
});

test("early errors start the five minutes immediately and cannot extend the deadline", async () => {
  const s = fixture(key => { if (key === "mayuan" || key === "maogai") throw Error("offline"); });
  await s.ready;
  await s.tick(300_000);
  const count = s.calls.length;
  assert.equal(s.calls.at(-1).at, 295_000);
  s.window.dispatchEvent(new Event("online"));
  await s.tick(600_000);
  assert.equal(s.calls.length, count);
  assert.equal(s.mounts, 0);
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

test("quota failures are visible until a manual retry actually persists the edits", async () => {
  const s = fixture();
  await s.ready;
  const disk = new Map();
  let full = true;
  s.window.localStorage = {
    getItem: key => disk.get(key) ?? null,
    setItem(key, value) {
      if (full) throw Error("QuotaExceededError");
      disk.set(key, value);
    },
  };
  const storage = s.window.QuizBoot.storage();
  assert.equal(storage.setItem("note", "draft"), false);
  assert.equal(storage.retry(), false);
  assert.equal(storage.getItem("note"), "draft");
  assert.equal(disk.size, 0);
  full = false;
  assert.equal(storage.retry(), true);
  assert.equal(disk.get("note"), "draft");
  assert.equal(storage.temporary, false);
});
