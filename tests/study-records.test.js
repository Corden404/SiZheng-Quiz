const test = require("node:test");
const assert = require("node:assert/strict");
const Study = require("../src/study-records.js");

const queue = ["a","b","c","d","e"].map((id,i) => ({ id, chapter: i < 3 ? "one" : "two" }));
test("retry uses this round's actual grades, including self assessment, preserving order", () => {
  const attempts = {
    a: { graded: true, isCorrect: false }, b: { graded: true, subjectiveStatus: "correct" },
    c: { graded: true, subjectiveStatus: "wrong" }, d: { hasSubmitted: true, graded: false },
  };
  assert.deepEqual(Study.review(queue, attempts, "wrong").map(q=>q.id), ["a","c"]);
  assert.deepEqual(Study.review(queue, attempts, "unanswered").map(q=>q.id), ["d","e"]);
});

function disk() {
  const map = new Map();
  return { getItem: k => map.get(k), setItem: (k,v) => map.set(k,v), removeItem: k => map.delete(k) };
}
function connect(owner, storage, request) {
  const s = {};
  s.log = Study.connect({ owner, storage, request, ids: new Set(["a","b"]),
    notify: val => s.view = val, timers: { setTimeout() {}, clearTimeout() {} } });
  return s;
}
test("the latest result replaces a prior mistake and counts one unique question", () => {
  const store = disk(), a = connect(null, store);
  a.log.mark("a", false);
  a.log.mark("a", true);
  a.log.mark("b", false);
  const saved = connect(null, store).view.records;
  const summary = Study.summarize(queue, saved);
  assert.deepEqual(summary.total, { total:5, done:2, accuracy:50, wrong:1, percent:40 });
  assert.equal(summary.chapters.two.accuracy, null);
  assert.equal(summary.chapters.one.percent, 67);
  assert.deepEqual(connect("other",store).view.records, {});
});
test("offline changes survive reload and an in-flight save cannot clear a newer answer", async () => {
  const store = disk(), a = connect("a", store, async () => { throw Error(); });
  a.log.mark("a", false);
  await a.log.sync();
  assert.equal(a.view.failed,true);
  a.log.close();
  const pending = [];
  const b = connect("a",store,p => new Promise(done => pending.push(() => done(p.p_updates))));
  const flush = b.log.sync(true);
  b.log.mark("a",true);
  pending.shift()();
  await new Promise(setImmediate);
  pending.shift()();
  await flush;
  assert.equal(b.view.records.a[1], true);
  assert.equal(b.view.pending,0);
  Study.clear(store,"a");
  assert.deepEqual(connect("a",store).view.records, {});
});

test("a first answer and a single remaining question are distinct from 0 and 100 percent", () => {
  const qs = Array.from({ length: 354 }, (_, i) => ({ id: String(i), chapter: "test" }));
  assert.equal(Study.summarize(qs, {0:[1, true]}).total.percent, 0.3);
  const allButLast = Object.fromEntries(qs.slice(0, -1).map(q => [q.id, [1, true]]));
  assert.equal(Study.summarize(qs, allButLast).total.percent, 99.7);
});

test("chart rates use graded questions, preserve the chapter order and skip unattempted chapters", () => {
  const questions = ["导论","导论","导论","导论","第一章 主题","第二章","结束语"]
    .map((chapter,id)=>({ chapter, id }));
  const chart = Study.chapterChart(Study.summarize(questions, {
    0: [1,false], 1: [1,true], 2: [1,true], 4: [1,true], 6: [1,false],
  }));
  assert.deepEqual(chart.points.map(p=>p.label), ["导论","一","二","结语"]);
  assert.deepEqual(chart.points.map(p=>p.rate), [33.3,0,null,100]);
  assert.deepEqual(chart.points.map(p=>p.percent), [75,100,0,100]);
  assert.equal(chart.line, "M12.5 66.7 L37.5 100 M87.5 0");
  assert.equal(chart.focus.name, "导论");
  assert.equal(chart.focus.accuracy, 66.7);
});
test("chart defaults to the largest review set and handles empty, sparse and perfect records", () => {
  assert.deepEqual(Study.chapterChart(Study.summarize([],{})), { points:[], line:"", focus:null });
  const blank = Study.chapterChart(Study.summarize(queue,{}));
  assert.equal(blank.line, "");
  assert.equal(blank.points[0].rate, null);
  const perfect = Study.chapterChart(Study.summarize(queue, { d:[1,true] }));
  assert.equal(perfect.focus.name, "two");
  assert.equal(perfect.focus.rate,0);
  assert.equal(Study.chapterChart(Study.summarize(queue, {a:[1,false], d:[1,false], e:[1,false]})).focus.name,"two");
});
