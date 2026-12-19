const assert = require("node:assert/strict");
const test = require("node:test");
const Quiz = require("../src/quiz-session.js");

const bank = "a".repeat(64);
const questions = [
  { id: "q1", type: "单项选择题", note: "private note" },
  { id: "q2", type: "简答题" },
  { id: "q3", type: "辨析题" },
  { id: "q4", type: "多项选择题" },
];
const knownIds = new Set(questions.map(q => q.id));
const round = () => ({
  id: crypto.randomUUID(), bank, queue: [questions[2], questions[1], questions[0], questions[3]],
  index: 2, mode: "random", memorize: false,
  attempts: {
    q1: { hasSubmitted: true, graded: true, isCorrect: false, userSelection: ["B"] },
    q2: { hasSubmitted: true, graded: true, subjectiveStatus: "correct", userInputText: "draft" },
    q3: { hasSubmitted: true, graded: true, isCorrect: true, userSelection: ["正确"] },
    q4: { userSelection: ["A","B"], hasSubmitted: false },
  },
});

test("random order, position and self assessment survive; drafts and question objects stay local", () => {
  const original = round();
  const { snapshot, drafts } = Quiz.capture(original);
  assert.equal(snapshot.index, 2);
  assert.doesNotMatch(JSON.stringify(snapshot), /draft|private note|userInputText|q4":/);
  const cloud = Quiz.restore(snapshot, {}, bank, questions);
  assert.deepEqual(cloud.queue, original.queue);
  assert.equal(cloud.attempts.q2.userInputText, "");
  assert.equal(cloud.attempts.q4, undefined);
  assert.equal(cloud.attempts.q2.subjectiveStatus, "correct");
  assert.deepEqual(cloud.stats, { correct: 2, wrong: 1 });
  const local = Quiz.restore(snapshot, drafts, bank, questions);
  assert.equal(local.attempts.q2.userInputText, "draft");
  assert.deepEqual(local.attempts.q4.userSelection, ["A","B"]);
  assert.equal(local.attempts.q4.graded, false);
  assert.deepEqual(Quiz.capture({ ...original, attempts: local.attempts }).snapshot, snapshot);
});

test("pending self assessment and memorization are not counted as grades", () => {
  const session = round();
  session.attempts = { q2: { hasSubmitted: true, graded: false } };
  const pending = Quiz.restore(Quiz.capture(session).snapshot, {}, bank, questions);
  assert.equal(pending.attempts.q2.hasSubmitted, true);
  assert.equal(pending.attempts.q2.subjectiveStatus, "pending");
  session.memorize = true;
  session.attempts = { q2: { viewed: true }, q4: { viewed: true } };
  const memorized = Quiz.capture(session).snapshot;
  assert.match(Quiz.summary(memorized), /已看 2/);
  assert.deepEqual(Quiz.restore(memorized, {}, bank, questions).stats, { correct: 0, wrong: 0 });
});

test("refuses incompatible banks, invalid positions, duplicate IDs and cross-subject data", () => {
  const { snapshot } = Quiz.capture(round());
  assert.deepEqual(Quiz.normalize(snapshot, "maogai", knownIds), snapshot);
  for (const change of [{ index: 4 }, { ids: ["q1","q1","q2"] }, { v: 2 },
    { answers: { q2: ["wrong", "draft"] } }, { answers: { q9: ["correct"] } }]) {
    assert.equal(Quiz.normalize({ ...snapshot, ...change }, "maogai", knownIds), null);
  }
  assert.equal(Quiz.restore(snapshot, {}, "changed", questions), null);
  assert.equal(Quiz.restore(snapshot, {}, bank, questions.slice(1)), null);
  assert.equal(Quiz.normalize(snapshot, "mayuan", knownIds), null);
});

function storage() {
  const map = new Map();
  return { getItem: k => map.get(k) ?? null, setItem: (k,v) => map.set(k,v), removeItem: k => map.delete(k) };
}

function server() {
  let revision = 0, snapshot = null, last;
  return async p => {
    const accepted = !!p.p_change && (last === p.p_change || revision === p.p_expected);
    if (accepted && p.p_change !== last) {
      snapshot = p.p_snapshot;
      last = p.p_change;
      revision++;
    }
    return { revision, snapshot: accepted ? null : snapshot, accepted, updatedAt: Date.now() };
  };
}

function client(request, disk = storage(), owner = "a", subject = "maogai") {
  const s = { calls: [] };
  s.slot = Quiz.create({
    owner, subject, storage: disk, knownIds,
    request(p) { s.calls.push(p); return request(p); },
    timers: { setTimeout(fn) { s.retry = fn; }, clearTimeout() {} },
    notify(value) { s.view = value; },
  });
  return s;
}

test("guest, subjects and different accounts never share cached sessions; deletion is scoped", async () => {
  const disk = storage();
  const guest = client(null, disk, null);
  const { snapshot, drafts } = Quiz.capture(round());
  guest.slot.save(snapshot, drafts);
  await guest.slot.refresh();
  assert.equal(guest.calls.length, 0);
  assert.equal(client(null, disk).view.snapshot, null);
  client(null, disk).slot.save(snapshot, drafts);
  assert.equal(client(null, disk, "b").view.snapshot, null);
  assert.equal(client(null, disk, "a", "mayuan").view.snapshot, null);
  disk.setItem(Quiz.reminderKey("a"), "1");
  disk.setItem(Quiz.reminderKey(null), "1");
  Quiz.clear(disk, "a");
  assert.equal(disk.getItem(Quiz.reminderKey("a")), null);
  assert.equal(disk.getItem(Quiz.reminderKey(null)), "1");
  assert.equal(client(null, disk).view.snapshot, null);
  assert.deepEqual(client(null, disk, null).view.drafts, drafts);
});

test("two devices keep their own work until a choice is made, including stale completion", async () => {
  for (const keep of [true, false]) {
    const request = server(), a = client(request), b = client(request);
    const { snapshot, drafts } = Quiz.capture(round());
    a.slot.save(snapshot, drafts);
    await a.slot.flush();
    assert.doesNotMatch(JSON.stringify(a.calls), /draft|private note/);
    await b.slot.refresh();
    assert.deepEqual(b.view.snapshot, snapshot);
    assert.deepEqual(b.view.drafts, {});
    b.slot.save({ ...snapshot, index: 1 });
    await b.slot.flush();
    a.slot.save(null);
    await a.slot.flush();
    assert.equal(a.view.conflict.snapshot.index, 1);
    await a.slot.resolve(keep);
    await b.slot.refresh();
    assert.equal(b.view.snapshot?.index ?? null, keep ? null : 1);
    assert.equal(a.view.conflict, null);
  }
});

test("offline reload reuses a change ID after a lost acknowledgement; read does not resend a draft", async () => {
  const disk = storage(), request = server();
  const a = client(async p => { await request(p); throw Error("offline"); }, disk);
  const { snapshot, drafts } = Quiz.capture(round());
  a.slot.save(snapshot, drafts);
  await a.slot.flush();
  assert.equal(a.view.status, "offline");
  a.slot.close();
  const b = client(request, disk);
  await b.slot.refresh();
  assert.equal(b.calls[0].p_change, a.calls[0].p_change);
  assert.equal(b.view.revision, 1);
  b.slot.save(snapshot, { q2: { text: "changed" } });
  await b.slot.flush();
  assert.equal(b.calls.length, 1);
  assert.equal(b.view.status, "synced");
});

test("an edit made in flight is saved at the new revision and late responses respect logout", async () => {
  const request = server(), replies = [];
  const a = client(p => new Promise(done => replies.push(() => done(request(p)))));
  const { snapshot } = Quiz.capture(round());
  a.slot.save(snapshot);
  const flush = a.slot.flush();
  a.slot.save({ ...snapshot, index: 3 });
  replies.shift()();
  await new Promise(setImmediate);
  assert.equal(a.calls[1].p_expected, 1);
  replies.shift()();
  await flush;
  const c = client(request);
  await c.slot.refresh();
  assert.equal(c.view.snapshot.index, 3);
  const read = a.slot.refresh();
  a.slot.close();
  const last = a.view;
  replies.shift()();
  await read;
  assert.equal(a.view, last);
});

test("a slow initial read cannot silently replace a newly started session", async () => {
  const remote = Quiz.capture(round()).snapshot;
  let release;
  const a = client(() => new Promise(resolve => { release = resolve; }));
  const read = a.slot.refresh();
  const local = Quiz.capture(round()).snapshot;
  a.slot.save(local);
  release({ revision: 1, snapshot: remote, accepted: false });
  await read;
  assert.equal(a.view.snapshot.id, local.id);
  assert.equal(a.view.conflict.snapshot.id, remote.id);
});

test("resume details preserve the actual position in a shuffled queue with skipped or pending answers", () => {
  assert.equal(Quiz.describe(null), null);
  const snapshot = { ids:["q3","q1","q2","q4"], index:2, mode:"random", memorize:false,
    answers:{q1:["correct","A"], q2:["pending"]} };
  assert.deepEqual(Quiz.describe(snapshot), { mode:"随机刷题", countLabel:"已答",
    position:3, questionId:"q2", total:4, done:1 });
  const memorized = { ...snapshot, memorize:true, answers:{q3:["viewed"],q2:["viewed"]} };
  assert.equal(Quiz.describe(memorized).countLabel, "已看");
  assert.equal(Quiz.describe(memorized).done, 2);
  assert.equal(Quiz.describe(memorized).mode, "随机背题");
});
