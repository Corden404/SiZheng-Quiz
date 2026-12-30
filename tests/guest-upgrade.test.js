const assert = require("node:assert/strict");
const test = require("node:test");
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

test("a single encrypted form round trips large UTF-8 samples and refuses an altered box or key", () => {
  const data = "大段笔记📖".repeat(250000);
  const { box, key } = upgrade.seal(data);
  assert.ok(box.length + 4 <= 2_000_000);
  assert.equal(upgrade.open(box, "#k=" + key), data);
  assert.throws(() => upgrade.open(box.slice(1), "#k=" + key));
  assert.throws(() => upgrade.open(box, "#k=" + upgrade.seal(data.slice(0, 50)).key));
  assert.throws(() => upgrade.open(box, ""));
  assert.throws(() => upgrade.open("x".repeat(1_999_997), "#k=" + key));
  assert.equal(upgrade.seal("x".repeat(6 * 1024 * 1024 + 1)), null);
});

test("oversize incompressible notes fall back before any form or acknowledgement is created", () => {
  const text = require("node:crypto").randomBytes(1_600_000).toString("base64");
  const localStorage = disk({ [progress]: { notes: { q: text } } });
  const win = { localStorage, location: { origin: "http://scau-test.top" },
    APP_CONFIG: { secureLogin: "https://scau-test.top/?auth=login" } };
  win.top = win;
  assert.equal(upgrade.launch(win, false), "large");
  assert.equal(localStorage.data.size, 1);
  assert.equal(localStorage.read(progress).notes.q, text);
});

test("the receipt is issued after verified writes only, and editing the original revokes it", () => {
  const id = "b".repeat(32), routes = [];
  const win = { location: { origin: "https://scau-test.top", replace: url => routes.push(url) },
    document: {}, localStorage: disk(), sessionStorage: disk(), quizAssets: assets, quizQuestionIds: [...ids] };
  win.top = win;
  const { box, key } = upgrade.seal(JSON.stringify({ id, login: true, data: upgrade.snapshot(sample()) }));
  const receive = site => upgrade.receive(win, box, "#k=" + key, site);
  assert.throws(() => receive("test"));
  assert.equal(win.localStorage.data.size, 0);
  assert.equal(win.document.cookie, undefined);
  assert.equal(receive("production"), "done");
  assert.equal(win.document.cookie.split(";")[0], "quiz_upgrade_ack=" + id);
  assert.deepEqual(routes, ["/?auth=login"]);
  assert.deepEqual(win.localStorage.read(round).drafts, practice.drafts);
  const old = { localStorage: sample(), APP_CONFIG: { secureLogin: "yes" } };
  old.localStorage.setItem("quiz_guest_upgrade", id);
  upgrade.changed(old, round, old.localStorage.getItem(round));
  assert.equal(old.localStorage.getItem("quiz_guest_upgrade"), id);
  upgrade.changed(old, round, null);
  assert.equal(old.localStorage.getItem("quiz_guest_upgrade"), null);
});

test("unsupported questions and overlong notes never produce a misleading success", () => {
  for (const notes of [{ unknown: "笔记" }, { q: "读".repeat(2001) }]) {
    const data = upgrade.snapshot(disk({ [progress]: { notes } }));
    assert.throws(() => upgrade.restore(disk(), data, ids, assets));
  }
});

test("the refreshed homepage requires a receipt and consumes it only once", () => {
  const routes = [], id = "c".repeat(32);
  const win = { location: { origin: "https://scau-test.top", replace: url => routes.push(url) },
    APP_CONFIG: { environment: "production" }, history: { replaceState: (_, __, path) => routes.push(path) },
    document: {}, localStorage: disk(), sessionStorage: disk(), quizAssets: assets, quizQuestionIds: [...ids] };
  win.top = win;
  const { box, key } = upgrade.seal(JSON.stringify({ id, login: false, data: upgrade.snapshot(sample()) }));
  assert.equal(upgrade.receive(win, box, "#k=" + key, "production"), "done");
  assert.match(routes[0], /^\/\?upgrade=refresh-\d+$/);
  win.location.search = routes[0].slice(1);
  upgrade.init(win);
  assert.equal(routes[1], "/");
  assert.equal(upgrade.result, "done");
  delete upgrade.result;
  upgrade.init(win);
  assert.equal(upgrade.result, undefined);
  assert.deepEqual(win.localStorage.read(round).drafts, practice.drafts);
});

test("the newest compatible guest practice is selected after upgrade", () => {
  const banks = { ...assets, maogai: { hash: "y".repeat(64) } };
  const views = { mayuan: { ...practice, updatedAt: 200 },
    maogai: { snapshot: { bank: banks.maogai.hash }, updatedAt: 100 } };
  assert.equal(upgrade.preferredSubject(views, banks), "mayuan");
  views.maogai.updatedAt = 300;
  assert.equal(upgrade.preferredSubject(views, banks), "maogai");
  views.maogai.invalid = true;
  assert.equal(upgrade.preferredSubject(views, banks), "mayuan");
  views.mayuan.snapshot = null;
  assert.equal(upgrade.preferredSubject(views, banks), undefined);
});

test("a late bank is selected only while the restored homepage is untouched", async () => {
  for (const event of ["pointerdown", "keydown", "click", "input", null]) {
    const page = new EventTarget();
    let selected = false;
    const ready = upgrade.whenReady(Promise.resolve(true), page, () => { selected = true; });
    if (event) page.dispatchEvent(new Event(event));
    await ready;
    assert.equal(selected, !event);
  }
  await upgrade.whenReady(Promise.resolve(false), new EventTarget(), () => assert.fail("bank unavailable"));
});
