const test = require("node:test");
const assert = require("node:assert/strict");
const sync = require("../src/progress-sync.js");
const security = require("../src/user-data-security.js");

function fixture() {
  const disk = new Map(), calls = [];
  const storage = {
    keys: () => [...disk.keys()],
    getItem: k => disk.get(k) ?? null,
    setItem: (k, v) => disk.set(k, v),
    removeItem: k => disk.delete(k),
  };
  const s = { storage, disk, calls };
  s.start = (owner = "a", initial) => sync.create({
    storage, owner, initial, ids: new Set(["q1", "q2"]),
    timers: { setTimeout(fn) { s.retry = fn; }, clearTimeout() {} },
    request(params) { calls.push(params); return s.reply(params); },
    replace(doc) { s.doc = doc; },
    status(state, conflicts) { s.state = state; s.conflicts = conflicts; },
  });
  return s;
}

test("a slow read and an overlapping write preserve edits made after each request", async () => {
  const s = fixture(), account = s.start();
  let finish;
  s.reply = () => new Promise(resolve => { finish = resolve; });
  const read = account.refresh();
  account.record({ kind: "error", id: "q1" });
  finish({ revision: 1, progress_data: { error_counts: { q1: 5 } }, conflicts: {} });
  await new Promise(setImmediate);
  assert.equal(s.doc.error_counts.q1, 6);
  account.record({ kind: "tag", id: "q2", field: "tag_key", value: true });
  await account.flush();
  assert.equal(s.calls.length, 2);
  finish({ revision: 2, conflicts: {} });
  await new Promise(setImmediate);
  assert.equal(s.disk.size, 1);
  assert.equal(s.calls[2].p_operations[0].id, "q2");
  finish({ revision: 3, conflicts: {} });
  await read;
  assert.equal(s.state, "synced");
  assert.equal(s.disk.size, 0);
});

test("offline edits survive restart with the same receipts and isolated accounts", async () => {
  const s = fixture(), first = s.start();
  s.reply = async () => { throw Error("offline"); };
  first.record({ kind: "error", id: "q1" });
  await first.flush();
  assert.equal(s.state, "offline");
  first.close();
  s.reply = () => ({ revision: 1, conflicts: {}, progress_data: { error_counts: { q1: 6 } } });
  await s.start("b").refresh();
  assert.equal(s.calls[1].p_operations.length, 0);
  await s.start().refresh();
  assert.deepEqual(s.calls[2].p_operations, s.calls[0].p_operations);
  assert.equal(s.doc.error_counts.q1, 6);
  assert.equal(s.disk.size, 0);
});

test("a failed initial read actually retries even before the user edits anything", async () => {
  const s = fixture(), account = s.start();
  s.reply = async () => { throw Error("timeout"); };
  await account.refresh();
  s.reply = () => ({ revision: 1, conflicts: {}, progress_data: { notes: { q1: "cloud" } } });
  await s.retry();
  assert.equal(s.doc.notes.q1, "cloud");
});

test("a conflicting note stays queued without blocking tags and can be resolved explicitly", async () => {
  for (const keep of [true, false]) {
    const s = fixture(), account = s.start();
    account.record({ kind: "note", id: "q1", value: "mine", base: "" });
    account.record({ kind: "tag", id: "q2", field: "tag_key", value: true });
    s.reply = () => ({ revision: 2, progress_data: { notes: { q1: "theirs" } }, conflicts: { q1: "theirs" } });
    await account.flush();
    assert.equal(s.state, "conflict");
    assert.equal(s.doc.notes.q1, "mine");
    assert.equal(s.conflicts.q1, "theirs");
    assert.equal(s.disk.size, 1);
    s.reply = () => ({ revision: 3, progress_data: { notes: { q1: keep ? "mine" : "theirs" } }, conflicts: {} });
    await account.resolve("q1", keep, "mine");
    assert.equal(s.calls[1].p_operations.length, keep ? 1 : 0);
    if (keep) assert.equal(s.calls[1].p_operations[0].base, "theirs");
    assert.equal(s.state, "synced");
    assert.equal(s.disk.size, 0);
  }
});

test("old pending edits are converted once and drained in bounded batches", async () => {
  const s = fixture();
  security.savePendingEdits(s.storage, "a", { error_counts: { q1: 4 }, notes: { q2: "legacy" } });
  const account = s.start();
  for (let i = 0; i < 65; i++) account.record({ kind: "error", id: "q1" });
  s.reply = () => ({ revision: 1, conflicts: {} });
  await account.refresh();
  assert.deepEqual(s.calls.map(c => c.p_operations.length), [64,3]);
  assert.equal(s.calls[0].p_operations[0].kind, "floor");
  assert.equal(s.calls[0].p_operations[1].value, "legacy");
  assert.equal(s.disk.size, 0);
});

test("a missing cloud row is seeded before edits made during a failed initial read", async () => {
  const s = fixture();
  const account = s.start("a", { tags: { q1: { tag_star: true } }, error_counts: { q2: 5 } });
  s.reply = async () => { throw Error("timeout"); };
  await account.refresh();
  account.record({ kind: "tag", id: "q1", field: "tag_star", value: false });
  account.record({ kind: "error", id: "q2" });
  s.reply = ({ p_operations }) => p_operations.length
    ? { revision: 1, conflicts: {} }
    : { revision: 0, missing: true, conflicts: {} };
  await account.flush();
  assert.equal(s.calls.length, 3);
  assert.deepEqual(s.calls[2].p_operations.map(op => [op.kind, op.value]), [
    ["tag", true], ["floor", 5], ["tag", false], ["error", undefined],
  ]);
  assert.equal(s.disk.size, 0);
});
