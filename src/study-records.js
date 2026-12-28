(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.StudyRecords = factory();
})(globalThis, function () {
  const key = owner => "quiz_results_v1:" + (owner || "guest");
  const filterKey = (owner, subject) => "quiz_filters_v1:" + (owner || "guest") + ":" + subject;
  const read = (storage, name) => {
    try { return JSON.parse(storage.getItem(name)) || {}; }
    catch { return {}; }
  };
  const clear = (storage, owner) => {
    storage.removeItem(key(owner));
    for (const k of storage.keys?.() || []) if (k.startsWith(filterKey(owner,"b"))) storage.removeItem(k);
    for (const s of ["maogai","mayuan"]) storage.removeItem(filterKey(owner, s));
  };

  function review(queue, attempts, kind) {
    return queue.filter(q => {
      const a = attempts[q.id];
      if (kind === "unanswered") return !a?.graded && !a?.viewed;
      return kind === "wrong" && a?.graded && a.subjectiveStatus !== "correct" && !a.isCorrect;
    });
  }

  function summarize(questions, records) {
    const blank = () => ({ total: 0, done: 0, wrong: 0, accuracy: null, percent: 0 });
    const total = blank(), chapters = Object.create(null);
    for (const q of questions) {
      const result = records[q.id];
      for (const entry of [total, chapters[q.chapter] ??= blank()]) {
        entry.total++;
        if (result) {
          entry.done++;
          if (!result[1]) entry.wrong++;
        }
      }
    }
    for (const entry of [total, ...Object.values(chapters)]) {
      if (entry.done) {
        entry.accuracy = Number((100 * (entry.done - entry.wrong) / entry.done).toFixed(1));
        const percent = 100 * entry.done / entry.total;
        entry.percent = percent < 1 || percent > 99 ? Number(percent.toFixed(1)) : Math.round(percent);
      }
    }
    return { total, chapters };
  }

  // Both series use a 0–100 scale. A chapter without grades breaks the line.
  function chapterChart(summary) {
    const entries = Object.entries(summary.chapters);
    let line = "", previousGraded = false, focus = null;
    const points = entries.map(([name, row], i) => {
      const rate = row.done ? Number((100 - row.accuracy).toFixed(1)) : null;
      const x = (i + 0.5) * 100 / entries.length;
      if (rate !== null) line += (previousGraded ? " L" : " M") + x + " " + (100 - rate);
      previousGraded = rate !== null;
      const label = name.match(/^第(.+?)章/)?.[1] || (name === "结束语" ? "结语" : name);
      const point = { ...row, name, label, rate };
      if (!focus || row.wrong > focus.wrong || (!focus.done && row.done)) focus = point;
      return point;
    });
    return { points, line: line.trim(), focus };
  }

  function filters(storage, owner, subject, config) {
    const saved = read(storage, filterKey(owner, subject));
    const subset = (list, values) => {
      const selected = Array.isArray(values) ? list.filter(name => values.includes(name)) : [];
      return selected.length ? selected : [...list];
    };
    const tags = ["mistake","global_mistake","star","key","hard"].filter(t => Array.isArray(saved.tags) && saved.tags.includes(t));
    return {
      chapters: subset(config.chapters, saved.chapters), types: subset(config.types, saved.types),
      mode: saved.mode === "random" ? "random" : "sequence",
      count: Number.isSafeInteger(saved.count) && saved.count > 0 ? saved.count : 20,
      tags: tags.length ? tags : ["all"],
      mistakes: Number.isSafeInteger(saved.mistakes) && saved.mistakes > 0 ? saved.mistakes : 1,
      rate: Number.isFinite(saved.rate) && saved.rate >= 0 && saved.rate <= 100 ? saved.rate : 20,
    };
  }

  // Compact [time, correct] pairs. A late offline submission cannot replace
  // a newer result. No question text, notes or subjective drafts are sent.
  function connect({ storage, owner, ids, request, notify, timers = globalThis }) {
    const cached = read(storage, key(owner));
    const records = {}, pending = new Set();
    let closed = false, running = false, timer, failed = false;
    const valid = (id, pair) => ids.has(id) && Array.isArray(pair) && pair.length === 2 &&
      Number.isSafeInteger(pair[0]) && pair[0] > 0 && typeof pair[1] === "boolean";
    for (const [id, pair] of Object.entries(cached.records || {})) {
      if (valid(id, pair)) records[id] = pair;
    }
    if (owner && Array.isArray(cached.pending)) {
      for (const id of cached.pending) if (records[id]) pending.add(id);
    }
    const emit = () => notify({ records: { ...records }, failed, pending: pending.size, temporary: storage.temporary });
    const persist = () => {
      storage.setItem(key(owner), JSON.stringify({ records, pending: [...pending] }));
      emit();
    };
    function schedule(ms) {
      timers.clearTimeout(timer);
      timer = timers.setTimeout(() => sync(failed), ms);
    }
    async function sync(refresh = false) {
      if (closed || running || !owner || (!refresh && !pending.size)) return;
      timers.clearTimeout(timer);
      running = true;
      try {
        do {
          const batch = Object.fromEntries([...pending].slice(0, 100).map(id => [id, records[id]]));
          const result = await request({ p_owner: owner, p_updates: batch, p_refresh: refresh });
          if (closed) return;
          if (!result || typeof result !== "object" || Array.isArray(result) ||
              Object.keys(batch).some(id => !valid(id, result[id]))) throw Error("Incomplete results");
          for (const [id, pair] of Object.entries(result)) {
            if (!valid(id, pair)) continue;
            if (batch[id] === records[id] || !records[id] || records[id][0] <= pair[0]) {
              records[id] = pair;
              pending.delete(id);
            }
          }
          failed = false;
          refresh = false;
          persist();
        } while (pending.size);
      } catch {
        if (!closed) {
          failed = true;
          emit();
          schedule(15000);
        }
      } finally { running = false; }
    }
    emit();
    return {
      forgetBank(bank) {
        for (const id of Object.keys(records)) if (id.startsWith(bank + ":")) {
          pending.delete(id);
          delete records[id];
        }
        persist();
      },
      mark(id, correct) {
        if (closed || !ids.has(id) || typeof correct !== "boolean") return;
        records[id] = [Math.max(Date.now(), (records[id]?.[0] || 0) + 1), correct];
        if (owner) { pending.add(id); schedule(750); }
        persist();
      },
      sync,
      close() { closed = true; timers.clearTimeout(timer); },
    };
  }
  return { key, filterKey, clear, filters, summarize, review, connect, chapterChart };
});
