const test = require("node:test");
const assert = require("node:assert/strict");
const Vue = require("vue");
const Library = require("../src/bank-library.js");
const F = require("../supabase/functions/_shared/bank-format.js");
require("../src/bank-files.js");
global.QuizSession = require("../src/quiz-session.js");
global.StudyRecords = require("../src/study-records.js");

function fixture() {
  const ids = new Set(["official"]), calls = [], removed = [];
  const account = { owner: "a", state: "active", banks: [] };
  const client = {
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
  return { library, account, ids, calls, removed };
}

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
