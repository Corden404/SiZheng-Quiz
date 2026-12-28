const test = require("node:test");
const assert = require("node:assert/strict");
const Quiz = require("../src/quiz-session.js");
const b = "b" + "1".repeat(32);
const queue = Array.from(
  { length: 2000 },
  (_, i) => ({ id: b + ":" + (i + 1), type: "单项选择题", images: { 题干: "private" } }),
);
const ids = new Set(queue.map((q) => q.id));
for (const index of [0, 1000, 1999]) {
  test("private round restores at " + (index + 1) + " without copying attachments", () => {
    const bank = "a".repeat(64);
    const { snapshot } = Quiz.capture({
      id: Quiz.newRoundId(),
      queue,
      index,
      bank,
      mode: "sequence",
      memorize: false,
      attempts: {},
    });
    assert.doesNotMatch(JSON.stringify(snapshot), /private/);
    assert.equal(Quiz.normalize(snapshot, "maogai", ids), null);
    assert.equal(Quiz.normalize(snapshot, b.replace("1", "2"), ids), null);
    const normalized = Quiz.normalize(snapshot, b, ids);
    const round = Quiz.restore(normalized, {}, bank, queue);
    assert.equal(normalized.index, index);
    assert.equal(round.queue[index].id, queue[index].id);
  });
}
