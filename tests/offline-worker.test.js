const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");

const origin = "https://example.org/";
function worker() {
  const handlers = {};
  const entries = new Map();
  const cache = {
    put: (url, response) => entries.set(url.href, response),
    keys: () => [...entries.keys()].map(url => new Request(url)),
    delete: req => entries.delete(req.url),
  };
  const ctx = {
    self: {
      registration: { scope: origin },
      addEventListener: (name, fn) => { handlers[name] = fn; },
      clients: { claim() {} },
    },
    caches: { open: async () => cache, match: async url => entries.get(url.href)?.clone() },
    URL, AbortController, Response, setTimeout, clearTimeout,
    fetch: async () => new Response(readFileSync("dist/index.html")),
  };
  vm.runInNewContext(readFileSync("dist/sw.js", "utf8"), ctx);
  async function trigger(event, request) {
    let result;
    handlers[event]({
      request, waitUntil: p => { result = p; }, respondWith: p => { result = p; },
    });
    return result;
  }
  return { ctx, entries, trigger, navigate: url => trigger("fetch", { url, method: "GET", mode: "navigate" }) };
}

test("offline fallback serves only the public home, never auth links or API calls", async () => {
  const w = worker();
  await w.trigger("install");
  await w.trigger("activate");
  assert.equal(w.entries.size, 1);
  w.ctx.fetch = async () => { throw new Error("offline"); };
  const html = await (await w.navigate(origin)).text();
  assert.match(html, /QuizBoot.start/);
  for (const url of [origin + "reset-password", origin + "?auth=login", origin + "config.js",
    "https://example.supabase.co/auth/v1/user", "https://example.supabase.co/rest/v1/user_progress"]) {
    assert.equal(await w.navigate(url), undefined);
  }
  assert.equal(await w.trigger("fetch", { url: origin, method: "POST", mode: "navigate" }), undefined);
  w.ctx.fetch = async () => new Response("fresh");
  assert.equal(await (await w.navigate(origin)).text(), "fresh");
});

test("offline refresh of quiz and result routes reuses the public shell", async () => {
  const w = worker();
  await w.trigger("install");
  await w.trigger("activate");
  w.ctx.fetch = async () => { throw new Error("offline"); };
  const shell = await (await w.navigate(origin)).text();
  for (const path of ["#quiz", "#result", "index.html#quiz", "index.html#result"]) {
    const response = await w.navigate(origin + path);
    assert.ok(response, path);
    assert.equal(await response.text(), shell);
  }
  assert.equal(w.entries.size, 1);
});

test("only exact practice fragments on a clean homepage may use the offline shell", async () => {
  const w = worker();
  await w.trigger("install");
  for (const path of ["#access_token=test", "#quiz&access_token=test", "#other",
    "?code=test#quiz", "index.html?auth=login#result", "reset-password#quiz", "config.js#quiz"]) {
    assert.equal(await w.navigate(origin + path), undefined, path);
  }
  assert.equal(await w.navigate("https://other.example.org/#quiz"), undefined);
  assert.equal(await w.trigger("fetch", { url: origin + "#quiz", method: "GET", mode: "cors" }), undefined);
});

test("worker rejects a mismatched document instead of replacing a working offline copy", async () => {
  const w = worker();
  w.ctx.fetch = async () => new Response("intercepted or stale page");
  await assert.rejects(w.trigger("install"), /revision mismatch/);
  assert.equal(w.entries.size, 0);
});
