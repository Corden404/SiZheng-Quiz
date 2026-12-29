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
  const opened = [];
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
    owner: () => account.owner,
    ids,
    open: (bank, questions) => opened.push({ bank, questions }),
    leave() {},
    discard: (id) => removed.push(id),
    toast() {},
    storage: { removeItem: (k) => removed.push(k) },
  });
  return { library, account, ids, calls, removed, client, opened };
}

function sampleBank(id, title) {
  const icon = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="5" height="5"><circle r="1"/></svg>');
  const { data } = F.pack([{ type: "判断", question_content: title, answer: "正确", 题干图: "media/a.svg" }],
    new Map([["media/a.svg", icon]]));
  const hash = require("node:crypto").createHash("sha384").update(data).digest("base64");
  return { row: { id, title, hash, count: 1, bytes: data.length }, data };
}

test("switching back reuses validated content, rebuilds image URLs and respects catalog changes", async () => {
  const { library, account, client, opened } = fixture();
  const a = sampleBank("a1", "甲"), b = sampleBank("b1", "乙");
  account.banks = [a.row, b.row];
  let reads = 0;
  client.functions.invoke = async (_, { body }) => {
    reads++;
    return { data: new Blob([body.id === a.row.id ? a.data : b.data]) };
  };
  await library.account("a", new AbortController().signal);
  const first = library.manage("read", a.row);
  assert.equal(library.state.opening, a.row.id);
  await first;
  await library.manage("read", b.row);
  account.banks = [{ ...a.row, title: "改名" }, b.row];
  await library.refresh();
  await library.manage("read", account.banks[0]);
  assert.equal(reads, 2);
  assert.equal(library.state.selected.title, "改名");
  assert.notEqual(opened[0].questions[0].images.题干.src, opened[2].questions[0].images.题干.src);
  account.banks = [b.row];
  await library.refresh();
  assert.equal(library.state.selected, null);
  account.banks = [a.row, b.row];
  await library.refresh();
  await library.manage("read", a.row);
  assert.equal(reads, 3);
  account.banks = [{ ...a.row, hash: "different" }];
  await library.refresh();
  assert.equal(library.state.selected, null);
  await library.manage("read", account.banks[0]);
  assert.match(library.state.error, /校验失败/);
  assert.equal(library.state.opening, null);
  assert.equal(reads, 4);
  library.reset();
});

test("discard cached books and late reads on logout, even if the next catalog matches", async () => {
  const { library, account, client, opened } = fixture();
  const a = sampleBank("a1", "甲"), b = sampleBank("b1", "乙");
  account.banks = [a.row, b.row];
  const signal = new AbortController().signal;
  await library.account("a", signal);
  let finish;
  client.functions.invoke = async (_, { body }) => body.id === a.row.id
    ? { data: new Blob([a.data]) } : new Promise(resolve => { finish = resolve; });
  await library.manage("read", a.row);
  const pending = library.manage("read", b.row);
  library.reset();
  account.owner = "b";
  await library.account("b", signal);
  finish({ data: new Blob([b.data]) });
  await pending;
  client.functions.invoke = async () => ({ error: new Error("offline") });
  for (const bank of account.banks) {
    await library.manage("read", bank);
    assert.match(library.state.error, /失败/);
  }
  assert.equal(opened.length, 1);
  assert.equal(library.state.selected, null);
  assert.equal(library.state.busy, false);
});

test("no mail on sign-up or preview, explicit verification and server approval before upload", async (t) => {
  const { library, account, calls } = fixture();
  global.location = { origin: "https://alternate.example.test" };
  global.APP_CONFIG = { emailRedirectTo: "https://quiz.example.test/" };
  t.after(() => { library.reset(); delete global.location; delete global.APP_CONFIG; });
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

test("file drag previews locally, leaves text drops alone and protects pending uploads", async () => {
  const { library, account, calls } = fixture();
  account.bank_email_verified = false;
  await library.account("a", new AbortController().signal);
  const { state } = library;
  const file = new File(['[{"题型":"判断","题干":"判断题","答案":"正确"}]'], "测试题库.json");
  const drag = async (type, files) => {
    const dataTransfer = { files: files || [], types: files ? ["Files"] : ["text/plain"] };
    let prevented = false;
    await library.handleDrag({ type, dataTransfer, currentTarget: { contains: () => false },
      preventDefault() { prevented = true; } });
    return { prevented, effect: dataTransfer.dropEffect };
  };
  assert.equal((await drag("drop")).prevented, false);
  assert.deepEqual(await drag("dragover", []), { prevented: true, effect: "copy" });
  assert.equal(state.draggingFiles, true);
  await drag("dragleave");
  assert.equal(state.draggingFiles, false);
  await drag("dragenter", [file]);
  await drag("drop", [file]);
  assert.equal(state.draggingFiles, false);
  assert.equal(state.title, "测试题库");
  assert.equal(state.preview.count, 1);
  assert.equal((await drag("dragover", [file])).effect, "none");
  await drag("drop", [new File(["[]"], "其他题库.json")]);
  assert.equal(state.title, "测试题库");
  assert.equal(state.importError, "");
  await library.upload();
  assert.match(state.error, /验证/);
  assert.equal(calls.length, 0);
  library.reset();
  assert.equal((await drag("dragover", [file])).effect, "none");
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
  assert.equal(library.state.importError, "第 1 题的题干缺少配图。");
  assert.match(library.repairPrompt, /第 1 题.*图片路径/);
  assert.doesNotMatch(library.repairPrompt, /私人题干|高数复习|私人图/);
  const broken = { name: "私人题目.json", size: 20, arrayBuffer: async () => { throw Error("Decoder error at owner@example.test"); } };
  await library.select({ target: { files: [broken] } });
  assert.match(library.state.importError, /无法读取/);
  assert.doesNotMatch(library.state.importError + library.repairPrompt, /Decoder|owner|私人/);
  library.closePreview();
  assert.equal(library.repairPrompt, "");
  assert.equal(calls.length, 0);
});

test("import failures show plain language and keep AI repair separate from account limits", async () => {
  const { library, account } = fixture();
  await library.account("a", new AbortController().signal);
  library.togglePaste();
  library.state.pasteText = "not json with personal details";
  await library.previewPaste();
  assert.match(library.state.importError, /题库内容不完整/);
  assert.doesNotMatch(library.state.importError, /JSON|数组|字段|personal/);
  assert.match(library.repairPrompt, /完整.*JSON/);
  const row = { type: "单选", question_content: "用户隐私", options: { A: "a", B: "b" }, answer: "C" };
  library.state.pasteText = JSON.stringify([row]);
  await library.previewPaste();
  assert.match(library.state.importError, /第 1 题答案与选项不匹配/);
  assert.doesNotMatch(library.repairPrompt, /用户隐私/);
  account.banks = [{ id: "b1", count: 1, bytes: 10000000 }];
  await library.refresh();
  library.state.pasteText = JSON.stringify([{ ...row, answer: "A" }]);
  await library.previewPaste();
  assert.match(library.state.importError, /剩余空间不足/);
  assert.equal(library.repairPrompt, "");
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
test("upload sends the current owner, clears preview and reuses the server-confirmed book", async () => {
  const { library, calls, account, client, opened } = fixture();
  client.functions.invoke = async (name, opts) => {
    calls.push({ name, opts });
    const offset = 2 + new DataView(opts.body).getUint16(0);
    const data = new Uint8Array(opts.body, offset);
    const hash = require("node:crypto").createHash("sha384").update(data).digest("base64");
    account.banks = [{ id: "a1", title: "题库", count: 1, bytes: data.length, hash }];
    return { data: { id: "a1" } };
  };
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
  await library.manage("read", account.banks[0]);
  assert.equal(calls.length, 1);
  assert.equal(opened[0].questions[0].question_content, "正确吗");
  library.reset();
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
