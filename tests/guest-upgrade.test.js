const assert = require("node:assert/strict");
const test = require("node:test");
const { webcrypto } = require("node:crypto");
const upgrade = require("../src/guest-upgrade");
const progress = "maogai_progress_v2:anonymous";
const results = "quiz_results_v1:guest";
const round = "quiz_session_v1:guest:mayuan";
const ids = new Set(["q", "mayuan-q"]);
const assets = { mayuan: { hash: "x".repeat(64) } };
const practice = { revision: 0, pending: "unused", snapshot: {
  id: "12345678-1234-4123-8123-123456789123", bank: assets.mayuan.hash,
  v: 1, ids: ["mayuan-q"], mode: "sequence", index: 0, memorize: false, answers: {}
}, drafts: { "mayuan-q": { text: "没写完的答案", choices: [] } } };

function disk(items = {}) {
  const data = new Map(Object.entries(items).map(([k, v]) => [k, JSON.stringify(v)]));
  return {
    data, getItem: k => data.get(k) ?? null, removeItem: k => data.delete(k),
    setItem: (k, v) => data.set(k, v), read: k => JSON.parse(data.get(k))
  };
}
function sample() {
  return disk({
    [progress]: { notes: { q: "旧笔记" }, tags: { q: { tag_key: true } }, error_counts: { q: 3 } },
    [round]: practice, [results]: { records: { q: [100, true], "mayuan-q": [200, false] } },
    "sb-project-auth-token": "secret", "maogai_progress_v2:user:owner": "private",
    "quiz_session_v1:owner:mayuan": "private", "quiz_results_v1:owner": "private"
  });
}

test("guest upgrade keeps original records, drafts and newer grades without copying any signed-in cache", () => {
  const source = sample(), data = upgrade.snapshot(source);
  assert.doesNotMatch(data, /secret|private/);
  const target = disk({
    [progress]: { notes: { q: "新笔记" }, tags: { q: { tag_star: true } }, error_counts: { q: 2 } },
    [results]: { records: { q: [300, false] } }, "maogai_progress_v2:user:owner": "unrelated"
  });
  for (let i = 0; i < 2; i++) assert.equal(upgrade.restore(target, data, ids, assets), "done");
  assert.equal(target.read(progress).notes.q, "新笔记\n\n旧笔记");
  assert.deepEqual(target.read(progress).tags.q, { tag_star: true, tag_key: true });
  assert.equal(target.read(progress).error_counts.q, 3);
  assert.deepEqual(target.read(results).records, { q: [300, false], "mayuan-q": [200, false] });
  assert.deepEqual(target.read(round).drafts, practice.drafts);
  assert.equal(target.read(round).pending, null);
  assert.equal(target.read("maogai_progress_v2:user:owner"), "unrelated");
  assert.equal(upgrade.snapshot(source), data);
});

test("a different unfinished round is never overwritten or partially merged", () => {
  const target = disk({ [round]: { ...practice, drafts: {} } });
  const before = upgrade.snapshot(target);
  assert.equal(upgrade.restore(target, upgrade.snapshot(sample()), ids, assets), "conflict");
  assert.equal(upgrade.snapshot(target), before);
});

test("rejected writes, invalid files and incompatible banks leave existing data intact", () => {
  const target = disk({ [progress]: { notes: { q: "已有记录" } } });
  const before = upgrade.snapshot(target);
  const write = target.setItem;
  target.setItem = (k, v) => {
    if (k === round) throw Error("quota");
    write(k, v);
  };
  const data = upgrade.snapshot(sample());
  for (const input of [data, data.replace(assets.mayuan.hash, "B".repeat(64)), "null", "{}"]) {
    assert.throws(() => upgrade.restore(target, input, ids, assets));
    assert.equal(upgrade.snapshot(target), before);
  }
});

function oldWindow(child) {
  const listeners = new Map();
  return {
    location: { origin: "http://scau-test.top" }, APP_CONFIG: { secureLogin: "yes" },
    open: () => child, crypto: webcrypto, localStorage: sample(),
    addEventListener: (k, fn) => listeners.set(k, fn), removeEventListener: k => listeners.delete(k),
    fire: event => listeners.get("message")?.(event), setTimeout, clearTimeout
  };
}
test("the old page only sends data to its exact new window, HTTPS host and current request", async () => {
  const calls = [], child = { postMessage: (...args) => calls.push(args) };
  const win = oldWindow(child);
  let token;
  win.open = url => {
    assert.match(url, /^https:\/\/scau-test\.top\/\?upgrade=0U[a-f0-9]{32}$/);
    token = url.slice(-32);
    return child;
  };
  const finish = upgrade.launch(win, false);
  const ready = { origin: "https://scau-test.top", source: child, data: { type: "ready", token } };
  win.fire({ ...ready, source: {} });
  win.fire({ ...ready, origin: "https://scau-test.top.example.net" });
  win.fire({ ...ready, data: { type: "ready", token: "wrong" } });
  assert.equal(calls.length, 0);
  win.fire(ready);
  win.fire(ready);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1], ready.origin);
  assert.equal(win.localStorage.getItem("quiz_guest_upgraded"), null);
  win.fire({ ...ready, data: { type: "done", token } });
  assert.equal(await finish, "done");
  assert.equal(win.localStorage.getItem("quiz_guest_upgraded"), "1");
  win.dispatchEvent = e => assert.equal(e.type, "quiz-guest-edited");
  upgrade.changed(win, "theme");
  assert.equal(win.localStorage.getItem("quiz_guest_upgraded"), "1");
  upgrade.changed(win, round);
  assert.equal(win.localStorage.getItem("quiz_guest_upgraded"), null);
});
test("a blocked upgrade window leaves the previous app and its records available", async () => {
  const old = oldWindow(null), before = [...old.localStorage.data];
  assert.equal(await upgrade.launch(old, false), "failed");
  assert.deepEqual([...old.localStorage.data], before);
});
