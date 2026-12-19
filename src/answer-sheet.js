(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.AnswerSheet = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : window, function () {
  function isQuestionAnswered(question, attempt) {
    if (!question || !question.id || !attempt) return false;
    return attempt.graded === true || attempt.viewed === true;
  }

  const PAGE_SIZE = 30;

  function getPage(queue, page) {
    const start = page * PAGE_SIZE;
    return queue.slice(start, start + PAGE_SIZE).map((question, i) => ({ question, index: start + i }));
  }

  function nextUnanswered(queue, attempts, current) {
    for (let step = 1; step <= queue.length; step++) {
      const index = (current + step) % queue.length;
      const question = queue[index];
      if (!isQuestionAnswered(question, attempts[question.id])) return index;
    }
    return -1;
  }

  function getAnswerSheetSummary(queue, attempts) {
    const list = Array.isArray(queue) ? queue : [];
    const attemptMap = attempts && typeof attempts === "object" ? attempts : {};
    const answered = list.filter((question) =>
      isQuestionAnswered(question, attemptMap[question.id]),
    ).length;

    return {
      total: list.length,
      answered,
      unanswered: Math.max(0, list.length - answered),
    };
  }

  return {
    PAGE_SIZE, getPage, nextUnanswered,
    isQuestionAnswered,
    getAnswerSheetSummary,
  };
});
