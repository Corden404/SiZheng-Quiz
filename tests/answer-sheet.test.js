const assert = require("node:assert/strict");
const test = require("node:test");

const {
  PAGE_SIZE, getPage, nextUnanswered,
  getAnswerSheetSummary,
  isQuestionAnswered,
} = require("../src/answer-sheet.js");

test("requires a grade in practice mode", () => {
  assert.equal(isQuestionAnswered({ id: "q1" }, undefined), false);
  assert.equal(isQuestionAnswered({ id: "q1" }, { hasSubmitted: true, graded: false }), false);
  assert.equal(isQuestionAnswered({ id: "q1" }, { graded: true }), true);
});

test("summarizes answered and unanswered questions", () => {
  const queue = [{ id: "q1" }, { id: "q2" }, { id: "q3" }];
  const attempts = {
    q1: { graded: true },
    q2: { hasSubmitted: true, graded: false },
  };

  assert.deepEqual(getAnswerSheetSummary(queue, attempts), {
    total: 3,
    answered: 1,
    unanswered: 2,
  });
});

test("pages preserve absolute numbers across all 560 questions, including the short last page", () => {
  const queue = Array.from({ length: 560 }, (_, i) => ({ id: String(i + 1) }));
  const pages = Array.from({ length: Math.ceil(queue.length / PAGE_SIZE) }, (_, i) => getPage(queue, i));
  assert.equal(pages[0].length, 30);
  assert.equal(pages.at(-1).length, 20);
  assert.deepEqual(pages.flat(), queue.map((question, index) => ({ question, index })));
});

test("memorization counts unique visits, including subjective questions, and jumps wrap around", () => {
  const queue = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];
  const attempts = { a: { viewed: true }, d: { viewed: true, graded: false } };
  assert.equal(getAnswerSheetSummary(queue, attempts).answered, 2);
  assert.equal(nextUnanswered(queue, attempts, 3), 1);
  attempts.b = { graded: false, hasSubmitted: true };
  assert.equal(nextUnanswered(queue, attempts, 0), 1);
  attempts.c = { graded: true };
  attempts.b.graded = true;
  assert.equal(nextUnanswered(queue, attempts, 3), -1);
});
