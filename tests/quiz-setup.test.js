const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const html = fs.readFileSync("index.html", "utf8");

function method(name) {
  const start = html.indexOf("          const " + name + " = ");
  const end = html.indexOf("\n          };", start);
  assert.ok(start >= 0 && end > start, name);
  return html.slice(start, end + 14);
}

function setup() {
  const ref = value => ({ value });
  const s = {
    window: {}, ref, knownQuestionIds: new Set(require("../scripts/generate-valid-question-sql.js").loadQuestionIds(".")),
    authTransitionVersion: 0, AbortController, setTimeout, clearTimeout,
    QuestionTags: require("../src/question-tags.js"), Set,
    sessionView: ref({}), sessionExpired: ref(false), chapterDialog: ref(null),
    beginRound() {}, restoreFilters() {},
    mergeProgressToQuestions() {}, loadQuestionState() {}, scrollQuizPageToTop() {}, pushQuizHistory() {},
    messages: [], showToast: message => s.messages.push(message), supabaseClient: null,
    watch: (_, change) => { s.invalidate = change; },
  };
  for (const [key, value] of Object.entries({
    currentSubject: "", selectedChapters: [], selectedTypes: [], config: {}, allQuestions: [],
    queue: [], attempts: {}, stats: {}, status: "setup", currentIndex: 0,
    isAuthTransitioning: false, isMemorizeMode: false, mode: "sequence", randomCount: 20,
    mistakeMinCount: 1, globalMistakeMinRate: 20, selectedQuestionTags: ["all"],
  })) s[key] = ref(value);
  vm.createContext(s);
  vm.runInContext(fs.readFileSync("mayuan_questions.js", "utf8"), s);
  const start = html.indexOf("const isStartingQuiz = ");
  const end = html.indexOf("const restartQuiz = ", start);
  vm.runInContext([method("loadSubjectData"), method("progressRequest"), method("requestRound"), html.slice(start, end),
    'loadSubjectData("mayuan"); globalThis.start = startQuiz; globalThis.loading = isStartingQuiz;'].join("\n"), s);
  return s;
}

test("sequence follows the picker across the actual Mayuan bank, preserving intra-chapter order", async () => {
  const s = setup();
  await s.start();
  const expected = s.config.value.chapters.flatMap(chapter =>
    s.window.MAYUAN_QUESTIONS_DATA.filter(q => q.chapter === chapter).map(q => q.id));
  assert.deepEqual(s.queue.value.map(q => q.id), expected);
  assert.match(s.queue.value[0].chapter, /导论|绪论|第一章/);
});

test("random selection rejects invalid counts and caps valid counts to the eligible pool", async () => {
  const s = setup();
  s.mode.value = "random";
  for (const count of [-1, 0, "", 1.5, Infinity, 1e20]) {
    s.randomCount.value = count;
    await s.start(true);
    assert.equal(s.status.value, "setup");
    assert.equal(s.isMemorizeMode.value, false);
    assert.match(s.messages.at(-1), /正整数/);
  }
  s.randomCount.value = 3;
  await s.start();
  assert.equal(new Set(s.queue.value.map(q => q.id)).size, 3);
  s.randomCount.value = 10000;
  await s.start();
  assert.equal(s.queue.value.length, s.allQuestions.value.length);
  assert.match(s.messages.at(-1), /全部抽取/);
});

test("a failed or offline global lookup still allows local OR matches, never unfiltered questions", async () => {
  for (const client of [null, { rpc: () => ({ abortSignal: async () => ({ error: Error("offline") }) }) }]) {
    const s = setup();
    s.supabaseClient = client;
    s.selectedQuestionTags.value = ["global_mistake"];
    await s.start();
    assert.equal(s.status.value, "setup");
    assert.equal(s.loading.value, false);
    s.selectedQuestionTags.value.push("star");
    const question = s.allQuestions.value[5];
    question.tag_star = true;
    await s.start();
    assert.equal(s.queue.value.length, 1);
    assert.equal(s.queue.value[0].id, question.id);
    assert.match(s.messages.at(-1), /仅使用其他/);
  }
});

test("obsolete global responses cannot enter a quiz or cancel a newer request", async () => {
  const s = setup();
  const pending = [];
  s.supabaseClient = { rpc: () => ({ abortSignal: () => new Promise(done => pending.push(done)) }) };
  s.selectedQuestionTags.value = ["global_mistake"];
  const first = s.start();
  assert.equal(s.loading.value, true);
  s.invalidate();
  assert.equal(s.loading.value, false);
  const second = s.start(true);
  const data = [{ question_id: s.allQuestions.value[0].id }];
  pending[0]({ data });
  await first;
  assert.equal(s.loading.value, true);
  assert.equal(s.status.value, "setup");
  pending[1]({ data });
  await second;
  assert.equal(s.loading.value, false);
  assert.equal(s.isMemorizeMode.value, true);
  assert.equal(s.queue.value.length, 1);
});

test("ranking limit applies after filtering out the other subject", async () => {
  const s = setup();
  const outside = Array.from({ length: 50 }, (_, i) => ({ question_id: "other" + i }));
  const inside = s.allQuestions.value.map(q => ({ question_id: q.id }));
  s.supabaseClient = { rpc: (_, args) => ({
    abortSignal: async () => ({ data: outside.concat(inside).slice(0, args.p_limit) }),
  }) };
  s.selectedQuestionTags.value = ["global_mistake"];
  await s.start();
  assert.equal(s.queue.value.length, 50);
  assert.equal(s.queue.value[0].id, inside[0].question_id);
});

test("successful reports persist their local receipt", async () => {
  const calls = [];
  const s = {
    userProgress: { value: { reported_questions: {} } }, currentUser: { value: { id: "a" } },
    isAuthTransitioning: { value: false }, authTransitionVersion: 1,
    supabaseClient: { rpc: async () => ({ error: null }) },
    saveProgress: (...args) => calls.push(args),
  };
  const report = vm.runInNewContext(method("reportToGlobalStats") + "\nreportToGlobalStats", s);
  await report("q", true);
  await report("q", false);
  assert.deepEqual(calls, [["reported_questions", "q"]]);
});
