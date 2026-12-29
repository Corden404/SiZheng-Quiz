const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const fs = require("node:fs");
const Vue = require("vue");
const { renderToString } = require("vue/server-renderer");
const QuizSession = require("../src/quiz-session.js");

const html = fs.readFileSync("index.html", "utf8");
const templateStart = html.indexOf("<!-- 1. 设置页面");
const template = html.slice(templateStart, html.indexOf("<!-- 2. 刷题页面", templateStart));
const appScript = html.slice(html.indexOf("QuizBoot.start("), html.lastIndexOf("</script>"));

async function guest(disk, nextChapter = "第一章") {
  const window = {
    addEventListener() {}, confirm: () => false,
    quizAssets: { maogai: { hash: "a".repeat(64) }, mayuan: { hash: "b".repeat(64) } },
    QUESTIONS_DATA: [
      { id: "q1", chapter: "第一章", type: "单项选择题", answer: "B" },
      { id: "q2", chapter: nextChapter, type: "简答题" },
    ],
    MAYUAN_QUESTIONS_DATA: [{ id: "mayuan-q1", chapter: "导论", type: "单项选择题" }],
  };
  let ui;
  const scope = Vue.effectScope();
  const context = {
    window, BankLibrary: require("../src/bank-library.js"), QuizSession, StudyRecords: require("../src/study-records.js"),
    setTimeout() {}, clearTimeout() {},
    AnswerSheet: require("../src/answer-sheet.js"),
    QuestionTags: require("../src/question-tags.js"),
    UserDataSecurity: require("../src/user-data-security.js"),
    QuizBoot: {
      start: init => init(), storage: () => disk, account: Promise.resolve(false),
      banks: { maogai: Promise.resolve(true), mayuan: Promise.resolve(true) },
    },
    Vue: { ...Vue, onMounted() {}, onUnmounted() {},
      createApp: app => ({ mount() { ui = scope.run(() => app.setup()); } }),
    },
  };
  vm.runInNewContext(appScript, context);
  await Vue.nextTick();
  await ui.chooseSubject("maogai");
  return { ui, scope, render: () => renderToString(Vue.createSSRApp({ template, setup: () => ui })) };
}

test("type, order and tag icons keep their own colors when selections change", async t => {
  const { ui, scope, render } = await guest({ getItem: () => null, setItem() {}, removeItem() {} });
  t.after(() => scope.stop());
  const colors = async () => Object.fromEntries(
    [...(await render()).matchAll(/class="[^"]*tone-([a-z]+)[^"]*"[^>]*>\s*<svg[^>]*><use href="#qi-([a-z]+)"/g)]
      .map(([, tone, icon]) => [icon, tone]),
  );
  const initial = await colors();
  assert.equal(initial.radio, "green");
  assert.equal(initial.pen, "amber");
  assert.equal(initial.list, "green");
  assert.equal(initial.shuffle, "blue");
  assert.equal(initial.star, "amber");
  ui.toggleSelection(ui.selectedTypes.value, "简答题");
  ui.mode.value = "random";
  ui.toggleQuestionFilterTag("star");
  assert.deepEqual(await colors(), initial);
});

test("the status area stays hidden after sync and still offers retry and storage warnings", async t => {
  const { ui, scope } = await guest({ getItem: () => null, setItem() {}, removeItem() {} });
  t.after(() => scope.stop());
  const start = html.indexOf("<aside v-cloak");
  const template = html.slice(start, html.indexOf("</aside>", start) + 8);
  const render = (syncState, storageWarning = false) => renderToString(Vue.createSSRApp({
    template, setup: () => ({ ...ui, currentUser: { id: "owner" }, syncState, storageWarning }),
  }));
  assert.doesNotMatch(await render("synced"), /<aside/);
  assert.match(await render("offline"), /重试同步/);
  const warning = await render("synced", true);
  assert.match(warning, /重试本机保存/);
  assert.doesNotMatch(warning, /已同步/);
});

test("imported banks are direct subject choices between the built-ins and follow the account catalog", async t => {
  const { ui, scope, render } = await guest({ getItem: () => null, setItem() {}, removeItem() {} });
  t.after(() => { ui.currentUser.value = null; scope.stop(); });
  const bank = { id: "b" + "2".repeat(32), title: "私人题库模板" };
  const calls = [];
  ui.banks.manage = (action, row) => calls.push([action, row.id]);
  ui.library.list = [bank];
  assert.doesNotMatch(await render(), /私人题库模板/);
  ui.currentUser.value = { id: "owner" };
  const tabs = await render();
  assert.match(tabs, /毛概[\s\S]*私人题库模板[\s\S]*马原/);
  assert.doesNotMatch(tabs, /我的题库/);
  assert.equal(calls.length, 0);
  await ui.chooseSubject(bank.id);
  assert.deepEqual(calls, [["read", bank.id]]);
  ui.library.list = [{ ...bank, title: "期末复习" }, { id: "b" + "3".repeat(32), title: "模拟练习" }];
  assert.match(await render(), /期末复习[\s\S]*模拟练习/);
  ui.library.list = [];
  await ui.chooseSubject(bank.id);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(await render(), /期末复习|模拟练习/);
});

test("the Vue subject picker renders a saved round and restores live quiz state without grading twice", async () => {
  const map = new Map();
  const disk = {
    getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, value),
    removeItem: key => map.delete(key),
  };
  const before = await guest(disk);
  const initial = await before.render();
  assert.match(initial, /class="resume-button"[^>]*disabled/);
  assert.doesNotMatch(initial, /resume-info|resume-time|放弃本轮|study-footer/);
  assert.equal(before.ui.canResume.value, false);
  assert.ok(initial.indexOf("开始刷题") < initial.indexOf("开始背题"));
  assert.ok(initial.indexOf("开始背题") < initial.indexOf("学习进度"));
  assert.ok(initial.indexOf("学习进度") < initial.indexOf("继续上次练习"));
  await before.ui.startQuiz(false);
  before.ui.selectOption("A");
  before.ui.submitAnswer();
  before.ui.nextQuestion();
  before.ui.userInputText.value = "local draft";
  await Vue.nextTick();
  before.scope.stop();

  const after = await guest(disk);
  const home = await after.render();
  assert.match(home, /继续上次练习/);
  assert.equal(after.ui.canResume.value, true);
  assert.doesNotMatch(home, /class="resume-button"[^>]*disabled/);
  assert.doesNotMatch(home, /上次练习于|已答 1|放弃本轮|练习保存在本机/);
  await after.ui.openResume();
  assert.equal(after.ui.status.value, "setup");
  assert.equal(after.ui.resumeDetails.value.question.id, "q2");
  assert.equal(after.ui.resumeDetails.value.position, 2);
  assert.equal(after.ui.resumeDetails.value.done, 1);
  const preview = await after.render();
  for (const label of ["上次练习于", "从第 <b>2</b> 题继续", "顺序刷题", "简答题", "放弃本轮", "继续练习"]) {
    assert.ok(preview.includes(label), label);
  }
  assert.doesNotMatch(preview, /local draft/);
  after.ui.closeResume();
  assert.equal(after.ui.resumeDetails.value, null);
  assert.equal(after.ui.canResume.value, true);
  await after.ui.chooseSubject("mayuan");
  assert.match(await after.render(), /可续练/);
  assert.equal(after.ui.canResume.value, false);
  await after.ui.chooseSubject("maogai");
  await after.ui.openResume();
  after.ui.resumeQuiz();
  assert.equal(after.ui.resumeOpen.value, false);
  assert.equal(after.ui.currentIndex.value, 1);
  assert.equal(after.ui.userInputText.value, "local draft");
  assert.equal(after.ui.stats.value.wrong, 1);
  after.ui.prevQuestion();
  assert.equal(after.ui.hasSubmitted.value, true);
  after.ui.submitAnswer();
  assert.equal(after.ui.stats.value.wrong, 1);
  after.ui.nextQuestion();
  after.ui.nextQuestion();
  assert.equal(after.ui.status.value, "result");
  assert.equal(disk.getItem(QuizSession.key(null, "maogai")), null);
  after.scope.stop();
});


test("replacement waits for confirmation, preserves drafts on cancel, and remembers only an explicit opt-out", async () => {
  const map = new Map();
  const disk = { getItem:k=>map.get(k)??null, setItem:(k,v)=>map.set(k,v), removeItem:k=>map.delete(k) };
  const { ui, render, scope } = await guest(disk);
  await ui.startQuiz();
  ui.nextQuestion();
  ui.userInputText.value = "private draft";
  ui.goToSetup();
  const key = QuizSession.key(null, "maogai");
  const saved = disk.getItem(key);
  await ui.startQuiz(true);
  const prompt = await render();
  assert.match(prompt, /上次练到第 2 \/ 2 题/);
  assert.match(prompt.replace(/<[^>]+>/g, ""), /“继续上次练习”的记录会被替换，您的错题、标记和私人笔记不会被影响。/);
  assert.match(prompt, /不再显示此提示/);
  assert.doesNotMatch(prompt, /private draft/);
  assert.equal(ui.status.value, "setup");
  ui.hideReminder.value = true;
  ui.cancelReplacement();
  ui.confirmReplacement();
  assert.equal(disk.getItem(key), saved);
  assert.equal(ui.replacementHidden(), false);
  assert.equal(ui.hideReminder.value, false);
  ui.resumeQuiz();
  assert.equal(ui.userInputText.value, "private draft");
  ui.goToSetup();

  await ui.startQuiz(true);
  ui.confirmReplacement();
  assert.equal(ui.status.value, "quiz");
  assert.equal(ui.isMemorizeMode.value, true);
  assert.equal(ui.replacementHidden(), false);
  assert.doesNotMatch(disk.getItem(key), /private draft/);
  ui.goToSetup();
  ui.practiceChapter("第一章", "all");
  assert.ok(ui.pendingRound.value);
  ui.hideReminder.value = true;
  ui.confirmReplacement();
  assert.equal(ui.isMemorizeMode.value, false);
  assert.equal(ui.status.value, "quiz");
  assert.equal(ui.replacementHidden(), true);
  ui.goToSetup();
  scope.stop();

  const reloaded = await guest(disk);
  await reloaded.ui.startQuiz();
  assert.equal(reloaded.ui.status.value, "quiz");
  reloaded.ui.goToSetup();
  reloaded.ui.restoreReminder();
  await reloaded.ui.startQuiz();
  assert.ok(reloaded.ui.pendingRound.value);
  reloaded.scope.stop();
});

test("a new subject, a refreshed round or a sync conflict cannot be overwritten by a stale confirmation", async () => {
  const map = new Map();
  const { ui, scope } = await guest({
    getItem:k=>map.get(k)??null, setItem:(k,v)=>map.set(k,v), removeItem:k=>map.delete(k),
  });
  await ui.startQuiz();
  ui.goToSetup();
  await ui.startQuiz();
  ui.hideReminder.value = true;
  await ui.chooseSubject("mayuan");
  ui.confirmReplacement();
  assert.equal(ui.status.value, "setup");
  assert.equal(ui.pendingRound.value, null);
  assert.equal(ui.replacementHidden(), false);
  await ui.chooseSubject("maogai");
  await ui.startQuiz();
  const view = ui.sessionView.value;
  view.snapshot = { ...view.snapshot, index:1 };
  ui.confirmReplacement();
  assert.equal(ui.status.value, "setup");
  assert.equal(ui.pendingRound.value.position, 2);
  view.conflict = { snapshot:null, updatedAt:Date.now() };
  ui.hideReminder.value = true;
  ui.confirmReplacement();
  assert.equal(ui.replacementHidden(), false);
  assert.equal(ui.resumeOpen.value, true);
  ui.closeResume();
  map.set(QuizSession.reminderKey(null), "1");
  await ui.startQuiz();
  assert.equal(ui.resumeOpen.value, true);
  assert.equal(ui.status.value, "setup");
  scope.stop();
});

test("retrying one self-assessed mistake updates the chapter without losing lifetime errors", async () => {
  const map = new Map();
  const { ui,scope } = await guest({
    getItem:k=>map.get(k)??null, setItem:(k,v)=>map.set(k,v), removeItem:k=>map.delete(k),
  });
  await ui.startQuiz();
  ui.nextQuestion();
  ui.submitAnswer();
  ui.markSubjective(false);
  ui.nextQuestion();
  assert.equal(ui.reviewWrong.value.length,1);
  assert.equal(ui.reviewUnanswered.value.length,1);
  ui.startSubset(ui.reviewWrong.value);
  assert.equal(ui.queue.value.length,1);
  assert.equal(ui.currentQuestion.value.id,"q2");
  assert.equal(ui.hasSubmitted.value,false);
  ui.submitAnswer();
  ui.markSubjective(true);
  assert.equal(ui.study.value.total.done,1);
  assert.equal(ui.study.value.total.wrong,0);
  assert.equal(ui.currentQuestion.value.error_count,1);
  scope.stop();
});


test("filter settings are scoped by subject, survive a reload, and can be reset", async () => {
  const map = new Map();
  const disk = { getItem:k=>map.get(k)??null, setItem:(k,v)=>map.set(k,v), removeItem:k=>map.delete(k) };
  const first = await guest(disk);
  first.ui.mode.value = "random";
  first.ui.randomCount.value = 1;
  first.ui.selectedTypes.value = ["简答题"];
  await Vue.nextTick();
  await first.ui.chooseSubject("mayuan");
  assert.equal(first.ui.mode.value, "sequence");
  await first.ui.chooseSubject("maogai");
  assert.equal(first.ui.randomCount.value,1);
  first.scope.stop();
  const second = await guest(disk);
  assert.equal(second.ui.mode.value,"random");
  assert.equal(second.ui.randomCount.value, 1);
  assert.deepEqual([...second.ui.selectedTypes.value], ["简答题"]);
  second.ui.resetFilters();
  assert.equal(second.ui.mode.value,"sequence");
  assert.equal(second.ui.selectedTypes.value.length,2);
  second.scope.stop();
});

test("progress opens on demand and the selected chapter drills only its own mistakes", async () => {
  const map = new Map([["quiz_results_v1:guest", JSON.stringify({
    records: { q1:[1,true], q2:[2,false] }, pending:[],
  })]]);
  const { ui, render, scope } = await guest({
    getItem:k=>map.get(k)??null, setItem:(k,v)=>map.set(k,v), removeItem:k=>map.delete(k),
  }, "第二章");
  const home = await render();
  assert.match(home, /学习进度/);
  assert.doesNotMatch(home, /chart-plot|study-overview|章节明细/);
  await ui.openChapters();
  const chart = await render();
  assert.match(chart, /chart-plot/);
  assert.match(chart, /章节明细/);
  assert.equal(ui.chartSelection.value.name,"第二章");
  assert.equal(ui.chartSelection.value.rate,100);
  ui.focusChapter.value = "第一章";
  assert.equal(ui.chartSelection.value.rate,0);
  ui.practiceChapter("第二章", "wrong");
  assert.equal(ui.queue.value.length,1);
  assert.equal(ui.currentQuestion.value.id,"q2");
  scope.stop();
});

test("resume preview follows refreshed records and keeps conflicts and stale banks out of practice", async () => {
  const map = new Map();
  const { ui, scope, render } = await guest({
    getItem:k=>map.get(k)??null, setItem:(k,v)=>map.set(k,v), removeItem:k=>map.delete(k),
  });
  const snapshot = { ids:["q2","q1"], bank:"a".repeat(64), index:1, mode:"random", memorize:true, answers:{q2:["viewed"]} };
  const view = ui.sessionView.value;
  view.snapshot = snapshot;
  view.updatedAt = new Date(2026,8,17,10,30).getTime();
  await ui.openResume();
  assert.match(await render(),/2026年9月17日 10:30/);
  assert.equal(ui.resumeDetails.value.question.id,"q1");
  view.snapshot.index = 0;
  assert.equal(ui.resumeDetails.value.question.id,"q2");
  assert.equal(ui.resumeDetails.value.countLabel,"已看");
  view.conflict = {snapshot:null, updatedAt:view.updatedAt};
  assert.equal(ui.resumeDetails.value,null);
  assert.match(await render(),/采用云端记录/);
  ui.resumeQuiz();
  assert.equal(ui.status.value,"setup");
  view.conflict = null;
  view.snapshot.bank = "c".repeat(64);
  assert.match(await render(),/题库不匹配/);
  assert.equal(ui.canResume.value,false);
  await ui.chooseSubject("mayuan");
  assert.equal(ui.resumeOpen.value,false);
  scope.stop();
});
