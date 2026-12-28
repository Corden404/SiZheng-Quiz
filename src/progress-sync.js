(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./user-data-security.js"));
  else root.ProgressSync = factory(root.UserDataSecurity);
})(globalThis, function (security) {
  "use strict";
  const { normalizeProgress, progressStorageKey, readPendingEdits, savePendingEdits } = security;
  const prefix = owner => progressStorageKey(owner) + ":op:";
  const keys = (storage, owner) => storage.keys().filter(k => k.startsWith(prefix(owner)));
  const clear = (storage, owner) => keys(storage, owner).forEach(k => storage.removeItem(k));

  // Upgrade old, absolute snapshots once. Only new mistakes are increments.
  function legacyOperations(progress) {
    const ops = [];
    for (const [id, tags] of Object.entries(progress.tags)) {
      for (const [field, value] of Object.entries(tags)) ops.push({ id, kind: "tag", field, value });
    }
    for (const [id, value] of Object.entries(progress.error_counts)) ops.push({ id, kind: "floor", value });
    for (const [id, value] of Object.entries(progress.notes)) ops.push({ id, kind: "note", base: "", value });
    for (const [id, value] of Object.entries(progress.reported_questions)) if (value) ops.push({ id, kind: "reported" });
    return ops;
  }

  function apply(doc, item) {
    const { id, kind, value, field } = item;
    if (kind === "tag") (doc.tags[id] ??= {})[field] = value;
    if (kind === "reported") doc.reported_questions[id] = true;
    if (kind === "note") doc.notes[id] = value;
    if (kind === "error") doc.error_counts[id] = (doc.error_counts[id] || 0) + 1;
    if (kind === "floor") doc.error_counts[id] = Math.max(doc.error_counts[id] || 0, value);
  }

  function valid(item, ids) {
    if (!item || !ids.has(item.id) || !Number.isSafeInteger(item.order) ||
        !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(item.op)) return false;
    switch (item.kind) {
      case "note": return [item.base, item.value].every(v =>
        typeof v === "string" && security.validateNoteContent(v).ok);
      case "tag": return ["tag_star", "tag_key", "tag_hard"].includes(item.field) && typeof item.value === "boolean";
      case "floor": return Number.isSafeInteger(item.value) && item.value >= 0;
      case "error": case "reported": return true;
      default: return false;
    }
  }

  // Each operation owns one storage key. A late acknowledgement cannot
  // erase edits made during the request, including those in another tab.
  function create({ storage, owner, ids, initial, request, replace, status,
                    uuid = () => crypto.randomUUID(), timers = globalThis }) {
    let queue = [];
    let conflicts = {};
    let revision = null, timer, running = false, closed = false, failures = 0;
    const key = op => prefix(owner) + op.op;
    for (const k of keys(storage, owner)) {
      try {
        const item = JSON.parse(storage.getItem(k));
        if (valid(item, ids) && k === key(item)) queue.push(item);
      } catch { /* Ignore a corrupt local operation. */ }
    }
    queue.sort((a, b) => a.order - b.order);
    let order = queue.at(-1)?.order || 0;
    function persist(change, position) {
      const item = { ...change, op: uuid(), order: position };
      storage.setItem(key(item), JSON.stringify(item));
      return item;
    }
    function append(change) {
      order = Math.max(order + 1, Date.now());
      queue.push(persist(change, order));
    }
    const legacy = readPendingEdits(storage, owner, ids);
    const migrated = legacyOperations(legacy);
    if (migrated.length) {
      migrated.forEach(append);
      if (!storage.temporary) savePendingEdits(storage, owner, null);
    }
    const seed = queue.length ? [] : legacyOperations(normalizeProgress(initial, ids));
    const blocked = item => item.kind === "note" && Object.hasOwn(conflicts, item.id);
    const emit = state => status(state, { ...conflicts });
    function schedule(ms) {
      timers.clearTimeout(timer);
      if (!closed) timer = timers.setTimeout(() => flush(failures > 0), ms);
    }

    async function flush(refresh = false) {
      if (closed || running) return;
      timers.clearTimeout(timer);
      running = true;
      try {
        do {
          // A cached account with no known server row needs a read before
          // its first write, even if the preceding read timed out.
          const batch = seed.length ? [] : queue.filter(item => !blocked(item)).slice(0, 64);
          if (!batch.length && !refresh && !seed.length) break;
          emit("syncing");
          const result = await request({
            p_owner: owner,
            p_operations: batch.map(({ order, ...op }) => op),
            p_expected: refresh ? null : revision,
          });
          if (closed) return;
          if (!Number.isSafeInteger(result?.revision) || !result.conflicts ||
              (result.missing && batch.length)) throw Error("Invalid progress response");

          if (result.missing && seed.length) {
            // A slow first read may overlap new edits. Replay the older
            // snapshot first so it cannot undo a newer tag or note.
            const before = (queue[0]?.order ?? Date.now()) - seed.length;
            queue = seed.map((change, i) => persist(change, before + i)).concat(queue);
          }
          seed.length = 0;
          revision = result.revision;
          refresh = false;
          Object.assign(conflicts, result.conflicts);
          const sent = new Set(batch);
          queue = queue.filter(item => {
            if (!sent.has(item) || blocked(item)) return true;
            storage.removeItem(key(item));
            return false;
          });
          if (result.progress_data) {
            const doc = normalizeProgress(result.progress_data, ids);
            for (const item of queue) apply(doc, item);
            replace(doc);
          }
          failures = 0;
        } while (queue.some(item => !blocked(item)));
        emit(queue.length ? "conflict" : "synced");
      } catch {
        if (closed) return;
        emit("offline");
        // Retry with the same operation IDs even after a lost response.
        schedule(Math.min(60000, 2000 * 2 ** Math.min(failures++, 5)));
      } finally {
        running = false;
      }
    }

    return {
      forgetBank(bank) {
        const removed = id => id.startsWith(bank + ":");
        queue = queue.filter(item => {
          if (!removed(item.id)) return true;
          storage.removeItem(key(item));
          return false;
        });
        for (let i=seed.length-1;i>=0;i--) if (removed(seed[i].id)) seed.splice(i,1);
        for (const id of Object.keys(conflicts)) if (removed(id)) delete conflicts[id];
        emit(queue.length ? "pending" : "synced");
      },
      record(change) {
        if (closed) return;
        append(change);
        emit(running ? "syncing" : "pending");
        schedule(1200);
      },
      refresh: () => flush(true),
      flush: () => flush(failures > 0),
      resolve(id, keep, local) {
        if (closed || running || !Object.hasOwn(conflicts, id)) return;
        const base = conflicts[id];
        const old = queue.filter(item => item.kind === "note" && item.id === id);
        if (keep) append({ kind: "note", id, base, value: local });
        for (const item of old) storage.removeItem(key(item));
        queue = queue.filter(item => !old.includes(item));
        delete conflicts[id];
        return flush(true);
      },
      close() {
        closed = true;
        timers.clearTimeout(timer);
      },
    };
  }
  return { create, clear };
});
