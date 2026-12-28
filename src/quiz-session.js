(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.QuizSession = factory();
})(globalThis, function () {
  "use strict";
  const subjects = ["maogai", "mayuan"];
  const key = (owner, subject) => "quiz_session_v1:" + (owner || "guest") + ":" + subject;
  const reminderKey = owner => "quiz_hide_replace_v1:" + (owner || "guest");
  const clear = (storage, owner) => {
    subjects.forEach(subject => storage.removeItem(key(owner, subject)));
    for (const k of storage.keys?.() || []) if (k.startsWith(key(owner,"b"))) storage.removeItem(k);
    storage.removeItem(reminderKey(owner));
  };
  const uuid = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
  const choices = ["A", "B", "C", "D", "E", "F", "正确", "错误"];
  const object = value => value && typeof value === "object" && !Array.isArray(value);
  const validOptions = v => Array.isArray(v) && v.length <= 6 &&
    new Set(v).size === v.length && v.every(item => choices.includes(item));

  function newRoundId() {
    if (crypto.randomUUID) return crypto.randomUUID();
    // Local development over HTTP may only expose getRandomValues.
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    return Array.from(bytes, (b, i) =>
      ([4, 6, 8, 10].includes(i) ? "-" : "") + b.toString(16).padStart(2, "0")).join("");
  }

  // Persist IDs, never copies of live questions (which include personal notes).
  // The wire format contains no text fields for free-form answers.
  function capture({ id, bank, queue, index, mode, memorize, attempts }) {
    const ids = queue.map(q => q.id);
    const answers = {}, drafts = {};
    for (const qid of ids) {
      const a = attempts[qid];
      if (!a) continue;
      if (memorize) {
        if (a.viewed) answers[qid] = ["viewed"];
        continue;
      }
      const selection = a.userSelection || [];
      if (a.hasSubmitted) {
        const correct = a.subjectiveStatus === "correct" || a.isCorrect;
        answers[qid] = a.graded ? [correct ? "correct" : "wrong", ...selection] : ["pending"];
      }
      if (a.userInputText || (!a.hasSubmitted && selection.length)) {
        drafts[qid] = { text: a.userInputText || "", choices: a.hasSubmitted ? [] : [...selection] };
      }
    }
    return { snapshot: { v: 1, id, bank, ids, index, mode, memorize, answers }, drafts };
  }

  // Normalize field and key ordering (Postgres jsonb may reorder object keys).
  function normalize(s, subject, knownIds) {
    if (!object(s) || s.v !== 1 || !uuid.test(s.id) || typeof s.bank !== "string" ||
        !/^[a-zA-Z0-9+/]{64}$/.test(s.bank) || !["sequence","random"].includes(s.mode) ||
        typeof s.memorize !== "boolean" || !Array.isArray(s.ids) || !s.ids.length || s.ids.length > 2000 ||
        new Set(s.ids).size !== s.ids.length || !Number.isInteger(s.index) || s.index < 0 ||
        s.index >= s.ids.length || !object(s.answers)) return null;
    const answers = {};
    for (const id of s.ids) {
      if (!knownIds.has(id)) return null;
      if (subjects.includes(subject)) {
        if (/^b[0-9a-f]{32}:/.test(id) || id.startsWith("mayuan-") !== (subject === "mayuan")) return null;
      } else if (!/^b[0-9a-f]{32}$/.test(subject) || !id.startsWith(subject+":")) return null;
      if (!Object.hasOwn(s.answers, id)) continue;
      const a = s.answers[id];
      if (!Array.isArray(a) || !validOptions(a.slice(1)) ||
          !["viewed","pending","correct","wrong"].includes(a[0]) ||
          (a[0] === "viewed") !== s.memorize ||
          (["pending","viewed"].includes(a[0]) && a.length !== 1)) return null;
      answers[id] = a;
    }
    if (Object.keys(answers).length !== Object.keys(s.answers).length) return null;
    const { id, bank, ids, index, mode, memorize } = s;
    return { v: 1, id, bank, ids, index, mode, memorize, answers };
  }

  function restore(snapshot, drafts, bank, questions) {
    if (!snapshot || snapshot.bank !== bank) return null;
    const map = new Map(questions.map(q => [q.id, q]));
    const queue = [], attempts = {}, stats = { correct: 0, wrong: 0 };
    for (const id of snapshot.ids) {
      const q = map.get(id);
      if (!q) return null;
      queue.push(q);
      const a = snapshot.answers[id], draft = drafts?.[id];
      if (!a && !draft) continue;
      if (snapshot.memorize) {
        if (a) attempts[id] = { viewed: true };
        continue;
      }
      const objective = /选择|判断|辨析/.test(q.type);
      const result = a?.[0];
      const graded = result === "correct" || result === "wrong";
      if (graded) stats[result]++;
      const localChoices = validOptions(draft?.choices) ? draft.choices : [];
      attempts[id] = {
        userSelection: a ? a.slice(1) : [...localChoices],
        userInputText: typeof draft?.text === "string" ? draft.text : "",
        hasSubmitted: Boolean(a), graded, isCorrect: result === "correct",
        subjectiveStatus: !objective && graded ? result : "pending",
      };
    }
    return { queue, attempts, stats };
  }

  // The saved position is a queue index. Skipped questions make it independent of the completed count.
  function describe(snapshot) {
    if (!snapshot) return null;
    const done = Object.values(snapshot.answers).filter(a => a[0] !== "pending").length;
    const mode = snapshot.mode === "random" ? "随机" : "顺序";
    return {
      mode: mode + (snapshot.memorize ? "背题" : "刷题"),
      countLabel: snapshot.memorize ? "已看" : "已答",
      questionId: snapshot.ids[snapshot.index],
      position: snapshot.index + 1,
      total: snapshot.ids.length,
      done,
    };
  }

  function summary(snapshot) {
    const record = describe(snapshot);
    if (!record) return "这一轮已结束";
    return record.mode + " · 第 " + record.position + " / " + record.total + " 题 · " + record.countLabel + " " + record.done;
  }

  // Each subject owns an independent revision and one durable, replaceable write.
  // Writes are serialized. Acknowledging an earlier save never clears a newer one.
  function create({ owner, subject, storage, knownIds, request, notify, active = () => false,
                    timers = globalThis, newId = newRoundId }) {
    const storageKey = key(owner, subject);
    let state = { revision: 0, snapshot: null, drafts: {}, pending: null, updatedAt: 0 };
    let running = false, closed = false, conflict = null, timer, failures = 0;
    let invalid = false;
    function read(raw) {
      const snapshot = raw.snapshot === null ? null : normalize(raw.snapshot, subject, knownIds);
      return {
        snapshot, revision: raw.revision, updatedAt: raw.updatedAt || 0,
        invalid: raw.snapshot !== null && !snapshot,
      };
    }
    try {
      const raw = JSON.parse(storage.getItem(storageKey) || "null");
      if (raw && Number.isSafeInteger(raw.revision) && raw.revision >= 0) {
        const saved = read(raw);
        invalid = saved.invalid || raw.invalid === true;
        state = { ...saved, invalid, drafts: object(raw.drafts) ? raw.drafts : {},
          pending: !invalid && uuid.test(raw.pending) ? raw.pending : null };
      }
    } catch { invalid = true; }

    function emit() {
      const status = conflict ? "conflict" : !owner ? "local" : running ? "syncing" :
        failures ? "offline" : state.pending ? "pending" : "synced";
      notify({ ...state, invalid, status, conflict, temporary: storage.temporary });
    }
    function persist() {
      if (!owner && !state.snapshot) storage.removeItem(storageKey);
      else storage.setItem(storageKey, JSON.stringify({ ...state, invalid }));
    }
    function schedule(delay) {
      timers.clearTimeout(timer);
      if (owner && !closed && !conflict) timer = timers.setTimeout(flush, delay);
    }
    function adopt(remote) {
      const sameRound = remote.snapshot && remote.snapshot.id === state.snapshot?.id;
      state = { ...remote, pending: null, drafts: sameRound ? state.drafts : {} };
      invalid = remote.invalid;
      conflict = null;
    }
    async function sync(refresh) {
      if (!owner || closed || running || conflict || (!state.pending && !refresh)) return;
      timers.clearTimeout(timer);
      running = true;
      emit();
      try {
        do {
          const sent = state.pending;
          const result = await request({
            p_owner: owner, p_subject: subject,
            p_expected: sent ? state.revision : null,
            p_change: sent, p_snapshot: sent ? state.snapshot : null,
          });
          if (closed) return;
          if (!Number.isSafeInteger(result?.revision) || result.revision < state.revision ||
              typeof result.accepted !== "boolean" || !Object.hasOwn(result, "snapshot")) {
            throw Error("Invalid session response");
          }
          failures = 0;
          if (sent && result.accepted) {
            state.revision = result.revision;
            if (state.pending === sent) {
              state.pending = null;
              state.updatedAt = result.updatedAt;
            }
          } else if (result.revision > state.revision || sent || invalid) {
            const remote = read(result);
            const hasDrafts = Object.keys(state.drafts).length > 0;
            const replacesDrafts = hasDrafts && remote.snapshot?.id !== state.snapshot?.id;
            if (!remote.invalid && !invalid &&
                JSON.stringify(remote.snapshot) === JSON.stringify(state.snapshot)) {
              adopt(remote);
            } else if (state.pending || active() || replacesDrafts) {
              conflict = remote;
            } else {
              adopt(remote);
            }
          }
          persist();
        } while (!conflict && state.pending);
      } catch {
        if (closed) return;
        failures++;
        schedule(Math.min(60000, 2000 * 2 ** Math.min(failures - 1, 5)));
      } finally {
        running = false;
        if (!closed) emit();
      }
    }
    function flush() { return sync(failures > 0); }
    function save(snapshot, drafts = {}) {
      if (closed) return;
      const changed = invalid || JSON.stringify(state.snapshot) !== JSON.stringify(snapshot);
      if (!changed && JSON.stringify(state.drafts) === JSON.stringify(drafts)) return;
      invalid = false;
      state.snapshot = snapshot;
      state.drafts = drafts;
      state.updatedAt = Date.now();
      if (changed && owner) {
        state.pending = newId();
        schedule(650);
      }
      persist();
      emit();
    }
    emit();
    return {
      save, flush,
      refresh: () => sync(true),
      resolve(keepLocal) {
        if (!conflict || running || closed) return;
        if (keepLocal) {
          state.revision = conflict.revision;
          state.pending = newId();
          conflict = null;
        } else {
          adopt(conflict);
        }
        persist();
        emit();
        return sync(true);
      },
      close() {
        closed = true;
        timers.clearTimeout(timer);
      },
    };
  }

  return { subjects, key, reminderKey, clear, newRoundId, capture, normalize, restore, describe, summary, create };
});
