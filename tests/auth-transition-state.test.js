const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const test = require("node:test");
const security = require("../src/user-data-security.js");
const html = fs.readFileSync("index.html", "utf8");

function source(name) {
  const start = new RegExp(`^([ \\t]*)const ${name} =`, "m").exec(html);
  assert.ok(start, name);
  const end = html.indexOf(`\n${start[1]}};`, start.index);
  assert.ok(end > start.index, name);
  return html.slice(start.index, end + start[1].length + 4);
}

function app() {
  const ref = value => ({ value });
  const state = { ...security, publicNoteRead: 0, authTransitionVersion: 0, quizHistoryEpoch: 0,
    cloudReady: false, loadingProgress: false, editVersion: 0, progressWrite: null, AbortController,
    knownQuestionIds: new Set(["q1"]), pendingEdits: security.createEmptyProgress(),
    hasProgressData: p => ["notes", "tags", "error_counts"].some(k => Object.keys(p[k]).length),
    setTimeout(fn, ms) { state.timeout = { fn, ms }; }, clearTimeout() {},
    quizHistoryDepth: 2, questionTouchStart: { x: 1 }, questionCardAnimationTimer: 123,
    localStorage: { getItem: () => null }, cancelPendingSync() {}, mergeProgressToQuestions() {},
    replaceQuizHistory: (status, depth) => { state.history = { status, depth }; },
    nextTick: fn => fn(), showToast() {}, console: { log() {}, error() {} },
    window: { clearTimeout: () => { state.timerCleared = true; } },
    supabaseClient: { auth: { signOut: async () => {} } },
    QuestionTags: require("../src/question-tags.js"),
    scrollQuizPageToTop() {}, pushQuizHistory() {},
  };
  const initial = {
    status: "quiz", queue: [{ id: "q1", chapter: "one", type: "choice" }], currentIndex: 0,
    currentUser: { id: "a" }, userProgress: security.createEmptyProgress(), isAuthTransitioning: false,
    attempts: { q1: { graded: true } }, stats: { correct: 7, wrong: 2 }, isMemorizeMode: true,
    isStartingQuiz: false, showAnswerSheet: true, showExportModal: true, isLoadingPublicNotes: true,
    userSelection: ["A"], userInputText: "private answer", hasSubmitted: true, isCorrect: true,
    subjectiveStatus: "correct", showErrorCount: true, showNote: true, noteTab: "public",
    noteContent: "private note", publicNoteBusy: false, publicNotes: [{ content: "old" }],
    showAllNotes: true, textarea: null,
    questionCardOffsetX: 40, questionCardTransitionMs: 220, questionCardViewportMinHeight: "400px",
    isQuestionCardAnimating: true, allQuestions: [{ id: "q1", chapter: "one", type: "choice" }],
    selectedChapters: ["one"], selectedTypes: ["choice"], selectedQuestionTags: ["global_mistake"],
    mistakeMinCount: 1, globalMistakeMinRate: 0, mode: "sequence", randomCount: 20,
  };
  for (const [name, value] of Object.entries(initial)) state[name] = ref(value);
  state.currentQuestion = { get value() { return state.queue.value[state.currentIndex.value] || {}; } };
  const names = ["resetIdentityBoundView", "resetQuestionState", "resetQuestionCardMotion",
    "clearQuestionCardAnimationTimer", "applyAuthSession", "logout", "startQuiz",
    "progressRequest", "restoreCloudProgress", "syncProgressNow", "saveProgress",
    "saveNote", "publishNote", "changePublication", "withdrawNote", "fetchPublicNotes", "reportToGlobalStats", "selectOption", "nextQuestion", "handleQuizHistoryPop"];
  vm.createContext(state);
  vm.runInContext(names.map(source).join("\n") + `\nglobalThis.api = { ${names.join(",")} };`, state);
  return state;
}

test("logout clears the whole quiz session before another identity can use it", async () => {
  const s = app();
  await s.api.logout();
  assert.equal(s.currentUser.value, null);
  assert.equal(s.status.value, "setup");
  for (const name of ["queue", "userSelection", "publicNotes"]) assert.equal(s[name].value.length, 0, name);
  for (const name of ["userInputText", "noteContent", "questionCardViewportMinHeight"]) assert.equal(s[name].value, "", name);
  for (const name of ["showAnswerSheet", "showExportModal", "hasSubmitted", "isCorrect", "isMemorizeMode", "showNote", "publicNoteBusy", "isQuestionCardAnimating"]) assert.equal(s[name].value, false, name);
  assert.equal(s.subjectiveStatus.value, "pending");
  assert.equal(s.stats.value.correct + s.stats.value.wrong, 0);
  assert.equal(Object.keys(s.attempts.value).length, 0);
  assert.equal(s.quizHistoryDepth, 0);
  assert.equal(s.questionTouchStart, null);
  assert.equal(s.timerCleared, true);
  s.currentUser.value = { id: "b" };
  s.queue.value = [{ id: "q2" }];
  s.api.handleQuizHistoryPop({ state: { identityEpoch: 0, depth: 2, maogaiQuizStatus: "result" } });
  assert.equal(s.status.value, "setup");
});

test("a pending global-mistake lookup cannot restart the previous user's quiz", async () => {
  const s = app();
  let resolve;
  s.supabaseClient.rpc = () => new Promise(done => { resolve = done; });
  const start = s.api.startQuiz();
  await s.api.logout();
  resolve({ data: [{ question_id: "q1", error_rate: 1 }], error: null });
  await start;
  assert.equal(s.status.value, "setup");
  assert.equal(s.queue.value.length, 0);
});

test("late public-note results cannot restore the previous identity's view", async () => {
  const s = app();
  let resolve;
  s.supabaseClient.rpc = () => new Promise(done => { resolve = done; });
  const fetch = s.api.fetchPublicNotes();
  await s.api.logout();
  resolve({ data: [{ id: "note", content: "old", is_mine: true }], error: null });
  await fetch;
  assert.equal(s.publicNotes.value.length, 0);
  assert.equal(s.publicNoteBusy.value, false);
});

test("a delayed publication lookup cannot turn private save into publication", async () => {
  const s = app();
  let release;
  const calls = [];
  s.supabaseClient.rpc = name => {
    calls.push(name);
    return new Promise(resolve => { release = resolve; });
  };
  const pending = s.api.fetchPublicNotes();
  s.noteTab.value = "private";
  s.noteContent.value = "only me";
  release({ data: [{ id: "n", question_id: "q1", content: "old", is_mine: true }] });
  await pending;
  s.cloudReady = true;
  s.localStorage.setItem = () => {};
  s.api.saveNote();
  assert.equal(s.userProgress.value.notes.q1, "only me");
  assert.deepEqual(calls, ["get_public_notes"]);
  assert.doesNotMatch(html, /shareToPublic/);
  s.window.confirm = () => false;
  s.api.publishNote();
  assert.deepEqual(calls, ["get_public_notes"]);
  s.window.confirm = () => true;
  s.supabaseClient.rpc = (name, params) => {
    calls.push([name, { ...params }]);
    return { abortSignal: async () => ({ error: null }) };
  };
  await s.api.publishNote();
  await s.api.withdrawNote(s.publicNotes.value[0]);
  assert.deepEqual(calls.slice(1), [
    ["upsert_public_note", { p_question_id: "q1", p_content: "only me" }],
    ["withdraw_public_note", { p_note_id: "n" }],
  ]);
  assert.equal(s.userProgress.value.notes.q1, "only me");
});

test("late statistics results cannot mark progress under the next identity", async () => {
  const s = app();
  let resolve;
  s.supabaseClient.rpc = () => new Promise(done => { resolve = done; });
  const report = s.api.reportToGlobalStats("q1", true);
  await s.api.logout();
  resolve({ error: null });
  await report;
  assert.equal(Object.keys(s.userProgress.value.reported_questions).length, 0);
});

test("quiz interactions are blocked while authentication changes", () => {
  const s = app();
  s.isAuthTransitioning.value = true;
  s.api.selectOption("C");
  s.api.nextQuestion();
  assert.deepEqual(s.userSelection.value, ["A"]);
  assert.equal(s.currentIndex.value, 0);
  assert.match(html, /:inert="isAuthTransitioning"/);
});

test("a hung progress request leaves practice usable and cannot write stale data", async () => {
  const s = app();
  let signal, finishRead, writes = 0;
  const saved = new Map();
  s.localStorage = {
    getItem: k => saved.get(k) ?? null, setItem: (k, v) => saved.set(k, v), removeItem: k => saved.delete(k),
  };
  s.supabaseClient.from = () => ({
    select() { return this; }, eq() { return this; },
    abortSignal(value) { signal = value; return this; },
    maybeSingle: () => new Promise(resolve => { finishRead = resolve; }),
    upsert() { writes++; return this; },
  });
  const restoring = s.api.applyAuthSession({ user: { id: "a" } });
  assert.equal(s.isAuthTransitioning.value, false);
  s.status.value = "quiz";
  s.userProgress.value.notes.q1 = "new";
  s.api.saveProgress("notes", "q1");
  assert.equal(s.timeout.ms, 5000);
  s.timeout.fn();
  await restoring;
  assert.ok(signal.aborted);
  finishRead({ data: { progress_data: { notes: { q1: "old" } } } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.status.value, "quiz");
  assert.equal(s.userProgress.value.notes.q1, "new");
  assert.equal(s.readPendingEdits(s.localStorage, "a", s.knownQuestionIds).notes.q1, "new");
  assert.equal(writes, 0);
  const retry = s.api.restoreCloudProgress();
  finishRead({ data: { progress_data: { notes: { q1: "old" }, tags: { q1: { tag_key: true } } } } });
  await retry;
  assert.equal(s.status.value, "quiz");
  assert.equal(s.userProgress.value.notes.q1, "new");
  assert.equal(s.userProgress.value.tags.q1.tag_key, true);
  assert.equal(writes, 1);
  assert.equal(s.readPendingEdits(s.localStorage, "a", s.knownQuestionIds).notes.q1, undefined);
});

test("overlapping edits serialize cloud writes without clearing newer pending changes", async () => {
  const s = app();
  const writes = [], complete = [];
  s.cloudReady = true;
  let cleared = 0;
  s.localStorage.removeItem = () => { cleared++; };
  s.supabaseClient.from = () => ({
    upsert(row) { writes.push(row.progress_data.notes.q1); return this; },
    abortSignal() { return new Promise(resolve => complete.push(resolve)); },
  });
  const first = s.api.syncProgressNow("a", { notes: { q1: "first" } });
  s.editVersion++;
  const second = s.api.syncProgressNow("a", { notes: { q1: "second" } });
  assert.deepEqual(writes, ["first"]);
  complete[0]({});
  assert.equal(await first, false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cleared, 0);
  assert.deepEqual(writes, ["first", "second"]);
  complete[1]({});
  assert.equal(await second, true);
  assert.equal(cleared, 1);
});
