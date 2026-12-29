const test = require("node:test");
const assert = require("node:assert/strict");
const Vue = require("vue");
const Library = require("../src/bank-library.js");
const F = require("../supabase/functions/_shared/bank-format.js");
const prompt = require("../src/bank-prompt.js");
require("../src/bank-files.js");
global.QuizSession = require("../src/quiz-session.js");
global.StudyRecords = require("../src/study-records.js");

test("only complete sets of picture options with matching placeholders use two columns", () => {
  const options = { A: "见图 A", B: "配图 B", C: "见图", D: "如图", E: "图E", F: "" };
  const images = Object.fromEntries(Object.keys(options).map(key => [key, { src: "blob:" + key }]));
  assert.equal(Library.isImageOnlyChoice({ options, images }), true);
  assert.equal(Library.isImageOnlyChoice({ options: { A: "配图 A", B: "见图 B" }, images }), true);
  assert.equal(Library.isImageOnlyChoice({ options, images: { A: images.A } }), false);
  assert.equal(Library.isImageOnlyChoice({ options, images: {} }), false);
  assert.equal(Library.isImageOnlyChoice({ options: { ...options, A: "见图 B" }, images }), false);
  assert.equal(Library.isImageOnlyChoice({ options: { ...options, B: "图 B 中的曲线先上升" }, images }), false);
  assert.equal(Library.isImageOnlyChoice({ images }), false);
});

function fixture() {
  const ids = new Set(["official"]), calls = [], removed = [];
  const account = { owner: "a", state: "active", banks: [], bank_email_verified: true };
  const client = {
    auth: {
      getUser: async () => ({ data: { user: { id: "a", email: "owner@example.test" } } }),
      signInWithOtp: async (opts) => { calls.push({ name: "mail", opts }); return {}; },
    },
    rpc: () => ({
      abortSignal: async () => ({ data: account }),
      then: (resolve) => resolve({ data: account }),
    }),
    functions: {
      invoke: async (name, opts) => {
        calls.push({ name, opts });
        return { data: {} };
      },
    },
  };
  const library = Library.create({
    Vue,
    client: () => client,
    owner: () => "a",
    ids,
    discard: (id) => removed.push(id),
    toast() {},
    storage: { removeItem: (k) => removed.push(k) },
  });
  return { library, account, ids, calls, removed, client };
}

test("no mail on sign-up or preview, explicit verification and server approval before upload", async (t) => {
  const { library, account, calls } = fixture();
  global.location = { origin: "https://quiz.example.test" };
  t.after(() => { library.reset(); delete global.location; });
  delete account.bank_email_verified;
  await library.account("a", new AbortController().signal);
  const csv = "题号,题型,题干,答案\nq1,判断,正确吗,正确";
  await library.select({ target: { files: [new File([csv], "题库.csv")] } });
  await library.upload();
  assert.match(library.state.error, /验证/);
  assert.equal(calls.length, 0);
  await Promise.all([library.sendVerification(), library.sendVerification()]);
  await library.sendVerification();
  assert.deepEqual(calls, [{ name: "mail", opts: {
    email: "owner@example.test", options: { shouldCreateUser: false, emailRedirectTo: "https://quiz.example.test/" },
  } }]);
  assert.equal(library.state.emailVerified, false);
  await library.checkVerification();
  assert.match(library.state.error, /尚未验证/);
  account.bank_email_verified = true;
  await library.checkVerification();
  assert.equal(library.state.resendSeconds, 0);
  assert.equal(library.state.preview.count, 1);
  await library.upload();
  assert.equal(calls[1].name, "quiz-bank");
  library.reset();
  assert.equal(library.state.emailVerified, false);
});

test("a late account lookup cannot send mail after logout", async () => {
  const { library, account, calls } = fixture();
  account.bank_email_verified = false;
  await library.account("a", new AbortController().signal);
  const pending = library.sendVerification();
  library.reset();
  await pending;
  assert.equal(calls.length, 0);
});

test("pasted questions stay local pending confirmation and share the normal upload validation", async () => {
  const { library, calls, account } = fixture();
  account.bank_email_verified = false;
  await library.account("a", new AbortController().signal);
  library.togglePaste();
  const { state } = library;
  state.pasteText = '[{"题型":"判断","题干":"私人草稿"}]';
  await library.previewPaste();
  assert.match(state.importError, /第 1 题.*缺少答案/);
  assert.match(library.repairPrompt, /第 1 题.*答案/);
  assert.doesNotMatch(library.repairPrompt, /私人草稿/);
  assert.match(state.pasteText, /私人草稿/);
  assert.ok(!library.prompt.includes("私人草稿"));
  state.pasteText = prompt.slice(prompt.lastIndexOf("\n[") + 1);
  await library.previewPaste();
  assert.equal(state.pasteText, "");
  assert.equal(state.preview.count, 6);
  assert.equal(state.importError, "");
  assert.equal(library.repairPrompt, "");
  assert.equal(state.pasteOpen, false);
  await library.upload();
  assert.equal(calls.length, 0);
  account.bank_email_verified = true;
  await library.checkVerification();
  await library.upload();
  assert.deepEqual(calls.map((c) => c.name), ["quiz-bank"]);
  const { body } = calls[0].opts;
  const offset = 2 + new DataView(body).getUint16(0);
  assert.equal(F.unpack(new Uint8Array(body, offset)).questions.length, 6);
});

test("dialog close and account changes remove unsubmitted JSON and ignore late parsing", async () => {
  const { library, calls } = fixture();
  await library.account("a", new AbortController().signal);
  library.togglePaste();
  library.state.pasteText = "private draft";
  library.closePreview();
  assert.equal(library.state.pasteText, "");
  library.togglePaste();
  library.state.pasteText = prompt.slice(prompt.lastIndexOf("\n[") + 1);
  const pending = library.previewPaste();
  library.reset();
  await pending;
  assert.equal(library.state.pasteText, "");
  assert.equal(library.state.preview, null);
  assert.equal(library.state.importError, "");
  assert.equal(calls.length, 0);
});

test("file repair hints identify missing images without copying filenames or raw errors", async () => {
  const { library, calls } = fixture();
  await library.account("a", new AbortController().signal);
  const row = { type: "判断题", question_content: "私人题干", answer: "正确" };
  const select = () => library.select({ target: { files: [new File([JSON.stringify([row])], "高数复习.json")] } });
  await select();
  assert.equal(library.state.title, "高数复习");
  row.media = { 题干: { path: "media/私人图.png" } };
  await select();
  assert.equal(library.state.preview, null);
  assert.match(library.repairPrompt, /第 1 题.*图片路径/);
  assert.doesNotMatch(library.repairPrompt, /私人题干|高数复习|私人图/);
  library.state.importError = "Decoder error at owner@example.test";
  assert.doesNotMatch(library.repairPrompt, /Decoder|owner/);
  library.closePreview();
  assert.equal(library.repairPrompt, "");
  assert.equal(calls.length, 0);
});

test("coalesce restore requests, reject mismatched identities, clear removed private IDs", async () => {
  const { library, account, calls, ids, removed } = fixture();
  const signal = new AbortController().signal;
  account.state = "restoring";
  await assert.rejects(library.account("other", signal));
  for (let i = 0; i < 3; i++) assert.equal(await library.account("a", signal), "restoring");
  assert.deepEqual(calls.map((c) => c.name), ["quiz-archive"]);
  const id = "b" + "4".repeat(32);
  account.state = "active";
  account.banks = [{ id, count: 2000, bytes: 100 }];
  await library.account("a", signal);
  assert(ids.has(id + ":2000"));
  account.banks = [];
  await library.refresh();
  assert.deepEqual([...ids], ["official"]);
  assert.deepEqual(removed, [id, QuizSession.key("a", id), StudyRecords.filterKey("a", id)]);
});
test("upload uses the validated data, includes current owner, and clears preview", async () => {
  const { library, calls } = fixture();
  await library.account("a", new AbortController().signal);
  const csv = "题号,题型,题干,答案\nq1,判断,正确吗,正确";
  await library.select({ target: { files: [new File([csv], "题库.csv")] } });
  assert.equal(library.state.preview.count, 1);
  assert.deepEqual(library.state.preview.types, ["判断题 1 题"]);
  assert.equal(library.state.preview.chapters, 1);
  await library.upload();
  const { headers, body } = calls[0].opts;
  assert.equal(headers["x-quiz-owner"], "a");
  const start = 2 + new DataView(body).getUint16(0);
  assert.equal(F.unpack(new Uint8Array(body, start)).questions[0].type, "判断题");
  assert.equal(library.state.preview, null);
});

test("manual retry, cancellation and timeout resume only the current account check", async () => {
  const { library } = fixture();
  const controller = new AbortController();
  const pending = library.waitForRetry(controller.signal, 30000);
  assert.equal(library.state.waiting, true);
  library.retry();
  library.retry();
  await pending;
  assert.equal(library.state.waiting, false);
  const second = library.waitForRetry(controller.signal, 30000);
  controller.abort();
  await second;
  await library.waitForRetry(controller.signal, 30000);
  await library.waitForRetry(new AbortController().signal, 1);
  assert.equal(library.state.waiting, false);
  library.state.restoring = true;
  library.state.checks = 5;
  library.reset();
  assert.equal(library.state.checks, 0);
  assert.equal(library.state.restoring, false);
});
test("do not expose a late private preview across identity changes", async () => {
  const { library } = fixture();
  await library.account("a", new AbortController().signal);
  const csv = "题号,题型,题干,答案\nq1,判断,私人试题,错误";
  const pending = library.select({ target: { files: [new File([csv], "试题.csv")] } });
  library.reset();
  await pending;
  assert.equal(library.state.preview, null);
  assert.equal(library.state.title, "");
});

test("page illustrated questions first without changing the original numbers or upload order", async () => {
  const { library, calls } = fixture();
  await library.account("a", new AbortController().signal);
  const csv = ["题号,题型,题干,答案,解析图", ...Array.from({ length: 7 }, (_, i) =>
    [i + 1, "判断", "第" + (i + 1) + "题", "正确", i >= 5 ? "media/a.svg" : ""].join(","))].join("\n");
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="5" height="5"><circle r="1"/></svg>';
  const files = [new File([csv], "quiz.csv"), new File([svg], "a.svg")];
  await library.select({ target: { files } });
  const preview = library.state.preview;
  assert.equal(preview.pages, 2);
  assert.deepEqual(preview.sample.map((q) => q.number), [6, 7, 1, 2, 3]);
  assert.ok(preview.sample[0].images.解析.src);
  library.previewPage(2);
  library.previewPage(3);
  assert.deepEqual(preview.sample.map((q) => q.number), [4, 5]);
  await library.upload();
  const { body } = calls[0].opts;
  const offset = 2 + new DataView(body).getUint16(0);
  const book = F.unpack(new Uint8Array(body, offset));
  assert.deepEqual(book.questions.map((q) => q.id), ["1", "2", "3", "4", "5", "6", "7"]);
});
