const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const fs = require("node:fs");
const Vue = require("vue");
const { renderToString } = require("vue/server-renderer");
const QuizSession = require("../src/quiz-session.js");

const html = fs.readFileSync("index.html", "utf8");
const template = html.slice(html.indexOf("<!-- 科目切换 Tab -->"), html.indexOf("<!-- 四栏并列布局 -->"));
const appScript = html.slice(html.indexOf("QuizBoot.start("), html.lastIndexOf("</script>"));

async function guest(disk) {
  const window = {
    addEventListener() {}, confirm: () => false,
    quizAssets: { maogai: { hash: "a".repeat(64) }, mayuan: { hash: "b".repeat(64) } },
    QUESTIONS_DATA: [
      { id: "q1", chapter: "第一章", type: "单项选择题", answer: "B" },
      { id: "q2", chapter: "第一章", type: "简答题" },
    ],
    MAYUAN_QUESTIONS_DATA: [{ id: "mayuan-q1", chapter: "导论", type: "单项选择题" }],
  };
  let ui;
  const scope = Vue.effectScope();
  const context = {
    window, QuizSession,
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

test("the Vue subject picker renders a saved round and restores live quiz state without grading twice", async () => {
  const map = new Map();
  const disk = {
    getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, value),
    removeItem: key => map.delete(key),
  };
  const before = await guest(disk);
  assert.doesNotMatch(await before.render(), /继续练习/);
  await before.ui.startQuiz(false);
  before.ui.selectOption("A");
  before.ui.submitAnswer();
  before.ui.nextQuestion();
  before.ui.userInputText.value = "local draft";
  await Vue.nextTick();
  before.scope.stop();

  const after = await guest(disk);
  const home = await after.render();
  assert.match(home, /继续练习/);
  assert.match(home, /第 2 \/ 2 题 · 已答 1/);
  await after.ui.chooseSubject("mayuan");
  assert.match(await after.render(), /可续练/);
  await after.ui.chooseSubject("maogai");
  after.ui.resumeQuiz();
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
