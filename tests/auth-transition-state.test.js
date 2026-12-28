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
  const state = { stopAccount() {}, ...security, publicNoteRead: 0, authTransitionVersion: 0, quizHistoryEpoch: 0,
    ProgressSync: require("../src/progress-sync.js"), progressSync: null, noteBase: "", AbortController,
    knownQuestionIds: new Set(["q1"]), noteQuestions: new Map([["q1", "Question"]]),
    setTimeout(fn, ms) { state.timeout = { fn, ms }; }, clearTimeout() {},
    quizHistoryDepth: 2, questionTouchStart: { x: 1 }, questionCardAnimationTimer: 123,
    localStorage: { getItem: () => null, keys: () => [] }, mergeProgressToQuestions() {},
    replaceQuizHistory: (status, depth) => { state.history = { status, depth }; },
    nextTick: fn => fn(), showToast() {}, console: { log() {}, error() {} },
    window: { clearTimeout: () => { state.timerCleared = true; } },
    supabaseClient: { auth: { signOut: async () => {} } },
    quizRequest: 0, QuestionTags: require("../src/question-tags.js"),
    scrollQuizPageToTop() {}, pushQuizHistory() {},
  };
  const initial = {
    storageWarning: false, noteConflicts: {}, syncState: "", status: "quiz", queue: [{ id: "q1", chapter: "one", type: "choice" }], currentIndex: 0,
    currentUser: { id: "a" }, userProgress: security.createEmptyProgress(), isAuthTransitioning: false,
    attempts: { q1: { graded: true } }, stats: { correct: 7, wrong: 2 }, isMemorizeMode: true,
    isStartingQuiz: false, pendingRound: null, showAnswerSheet: true, showExportModal: true, isLoadingPublicNotes: true,
    userSelection: ["A"], userInputText: "private answer", hasSubmitted: true, isCorrect: true,
    subjectiveStatus: "correct", showErrorCount: true, showNote: true, noteTab: "public",
    noteContent: "private note", publicNoteBusy: false, publicNotes: [{ content: "old" }],
    plaza: { scope: "question", page: 1, search: "", sort: "popular" }, textarea: null,
    questionCardOffsetX: 40, questionCardTransitionMs: 220, questionCardViewportMinHeight: "400px",
    isQuestionCardAnimating: true, allQuestions: [{ id: "q1", chapter: "one", type: "choice" }],
    selectedChapters: ["one"], selectedTypes: ["choice"], selectedQuestionTags: ["global_mistake"],
    mistakeMinCount: 1, globalMistakeMinRate: 0, mode: "sequence", randomCount: 20,
  };
  for (const [name, value] of Object.entries(initial)) state[name] = ref(value);
  state.currentQuestion = { get value() { return state.queue.value[state.currentIndex.value] || {}; } };
  const names = ["resetIdentityBoundView", "resetQuestionState", "resetQuestionCardMotion",
    "clearQuestionCardAnimationTimer", "applyAuthSession", "logout", "startQuiz",
    "progressRequest", "restoreCloudProgress", "saveProgress",
    "saveNote", "publishNote", "changePublication", "withdrawNote", "newPlaza", "fetchPublicNotes", "toggleBookmark", "reportToGlobalStats", "selectOption", "nextQuestion", "handleQuizHistoryPop"];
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
  s.supabaseClient.rpc = () => ({ abortSignal: () => new Promise(done => { resolve = done; }) });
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
  s.supabaseClient.rpc = () => ({ abortSignal: () => new Promise(done => { resolve = done; }) });
  const fetch = s.api.fetchPublicNotes();
  await s.api.logout();
  resolve({ data: {total: 1, items: [{ id: "note", content: "old", is_mine: true }]}, error: null });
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
    return { abortSignal: () => new Promise(resolve => { release = resolve; }) };
  };
  const pending = s.api.fetchPublicNotes();
  s.noteTab.value = "private";
  s.noteContent.value = "only me";
  release({ data: { total: 1, items: [{ id: "n", question_id: "q1", content: "old", is_mine: true }] } });
  await pending;
  s.localStorage.setItem = () => {};
  s.api.saveNote();
  assert.equal(s.userProgress.value.notes.q1, "only me");
  assert.deepEqual(calls, ["browse_public_notes"]);
  assert.doesNotMatch(html, /shareToPublic/);
  s.window.confirm = () => false;
  s.api.publishNote();
  assert.deepEqual(calls, ["browse_public_notes"]);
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

test("slow reads time out without dropping edits and a new account cannot receive a late response", async () => {
  const s = app(), saved = new Map(), calls = [];
  let finish, signal;
  s.localStorage = {
    keys: () => [...saved.keys()], getItem: k => saved.get(k) ?? null,
    setItem: (k, v) => saved.set(k, v), removeItem: k => saved.delete(k),
  };
  s.supabaseClient.rpc = (name, params) => ({
    abortSignal(value) {
      calls.push(params);
      signal = value;
      return new Promise(resolve => { finish = resolve; });
    },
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
  assert.equal(s.syncState.value, "offline");
  assert.equal(s.userProgress.value.notes.q1, "new");
  const retry = s.api.restoreCloudProgress();
  assert.equal(calls[1].p_operations[0].value, "new");
  await s.api.logout();
  finish({ data: { revision: 1, conflicts: {}, progress_data: { notes: { q1: "old" } } } });
  await retry;
  assert.equal(s.userProgress.value.notes.q1, undefined);
  assert.ok([...saved.keys()].some(k => k.includes("a:op:")));
});

test("late progress populates an untouched note editor but never replaces a draft", async () => {
  for (const draft of ["", "draft"]) {
    const s = app();
    let finish;
    s.supabaseClient.rpc = () => ({ abortSignal: () => new Promise(resolve => { finish = resolve; }) });
    s.mergeProgressToQuestions = () => security.applyQuestionProgress(s.queue.value, s.userProgress.value);
    s.localStorage.setItem = () => {};
    const restoring = s.api.applyAuthSession({ user: { id: "a" } });
    s.queue.value = [{ id: "q1" }];
    s.noteContent.value = draft;
    finish({ data: { revision: 1, conflicts: {}, progress_data: { notes: { q1: "cloud" } } } });
    await restoring;
    assert.equal(s.noteContent.value, draft || "cloud");
    s.progressSync.close();
  }
});

test("plaza ignores a slower page after changing the search", async () => {
  const s = app();
  const requests = [];
  s.supabaseClient.rpc = (name, params) => ({
    abortSignal: () => new Promise(resolve => requests.push({ name, params, resolve })),
  });
  const first = s.api.fetchPublicNotes();
  s.plaza.value.search = "word";
  const second = s.api.fetchPublicNotes();
  assert.equal(requests[1].params.p_search, "word");
  requests[1].resolve({ data: { total: 4, items: [{ id: "new", is_saved: true }] } });
  await second;
  requests[0].resolve({ data: { total: 0, items: [] } });
  await first;
  assert.equal(s.publicNotes.value[0].id, "new");
  assert.equal(s.publicNotes.value[0].isSaved, true);
  assert.equal(s.plaza.value.pages, 2);
});

test("removing the last saved item goes back a page and guards duplicate clicks", async () => {
  const s = app();
  s.plaza.value = { ...s.api.newPlaza("saved"), page: 2 };
  s.queue.value = [];
  const note = { id: "n", isSaved: true };
  const calls = [];
  s.supabaseClient.rpc = (name, params) => {
    calls.push([name,params.p_page]);
    return { abortSignal: async () => ({ data: name === "set_note_bookmark" ? false :
      { total: 3, items: params.p_page === 2 ? [] : [{ id: "kept" }] } }) };
  };
  await Promise.all([s.api.toggleBookmark(note), s.api.toggleBookmark(note)]);
  assert.deepEqual(calls, [["set_note_bookmark", undefined], ["browse_public_notes", 2], ["browse_public_notes", 1]]);
  assert.equal(s.plaza.value.page, 1);
  assert.equal(s.publicNotes.value[0].id, "kept");
});
