const test = require("node:test"), assert = require("node:assert/strict");
const F = require("../supabase/functions/_shared/bank-format.js");
const IO = require("../src/bank-files.js");
const zip = require("fflate");
const q = { id: "a", type: "单选", question_content: "1+1?", options: { A: "1", B: "2" }, answer: "B" };
const bytes = (text) => new TextEncoder().encode(text);
test("ZIP import, quoted CSV, local SVG and binary round trip", async () => {
  const table = '题号,题型,题干,A,B,答案,题干图\r\nx,单选,"题干,\n多行",1,2,B,media/a.svg';
  const data = zip.zipSync({
    "questions.csv": bytes(table),
    "media/a.svg": bytes('<svg xmlns="http://www.w3.org/2000/svg"><circle r="12"/></svg>'),
  });
  const book = await IO.read([new File([data], "bank.zip")], zip);
  assert.deepEqual(F.unpack(book.data), book);
  assert.equal(book.questions[0].question_content, "题干,\n多行");
  assert.throws(() => F.unpack(book.data.slice(1)));
});
test("reject mixed ownership paths, active SVG, invalid answers and duplicate IDs", () => {
  for (
    const markup of [
      "<script/>",
      '<image href="https://test"/>',
      '<g onload="run"/>',
      '<path fill="url(#a)"/>',
    ]
  ) {
    const svg = bytes('<svg xmlns="http://www.w3.org/2000/svg">' + markup + "</svg>");
    assert.throws(() => F.pack([{ ...q, 题干图: "media/x.svg" }], new Map([["media/x.svg", svg]])), /SVG/);
  }
  assert.throws(() => F.pack([{ ...q, A图: "media/missing.png" }], new Map()), /第 1 题A图缺少附件/);
  assert.throws(() => F.validatePath("../media/b.png"));
  assert.throws(() => F.normalize([q, q]), /重复/);
  assert.throws(() => F.normalize([{ ...q, answer: "D" }]), /不匹配/);
});
test("exact bank limits", () => {
  const rows = Array.from({ length: 2000 }, (_, i) => ({ ...q, id: i }));
  assert.equal(F.normalize(rows).length, 2000);
  assert.throws(() => F.normalize([...rows, q]));
  F.quota([], 1e7);
  F.quota([{ bytes: 6e6 }], 4e6);
  assert.throws(() => F.quota([], 1e7 + 1));
  assert.throws(() => F.quota([{ bytes: 6e6 }], 4e6 + 1));
  assert.throws(() => F.quota(Array(10).fill({ bytes: 1 }), 1));
});

test("a full 10 MB bank can be exported and imported again", async () => {
  const rows = Array.from({ length: 320 }, (_, id) => ({ ...q, id, explanation: "x".repeat(31000) }));
  const remaining = F.LIMIT - F.pack(rows, new Map()).data.length;
  for (let i = 0; i < remaining; i += 1000) {
    rows[i / 1000].explanation += "y".repeat(Math.min(1000, remaining - i));
  }
  const book = F.pack(rows, new Map());
  assert.equal(book.data.length, F.LIMIT);
  const restored = await IO.read([new File([IO.archive(book, zip)], "bank.zip")], zip);
  assert.deepEqual(restored.data, book.data);
});
