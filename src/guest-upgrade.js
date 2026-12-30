// The old and new origins never exchange an account ID, credentials or signed-in caches.
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./user-data-security"), require("./quiz-session"), require("./study-records"));
  } else {
    root.GuestUpgrade = factory(root.UserDataSecurity, root.QuizSession, root.StudyRecords);
    root.GuestUpgrade.init(root);
  }
})(globalThis, function (security, sessions, study) {
  "use strict";
  const primary = "https://scau-test.top";
  const origins = ["http://scau-test.top", "http://www.scau-test.top"];
  const progress = security.progressStorageKey(null);
  const results = study.key(null);
  const keys = [progress, results, ...sessions.subjects.map(s => sessions.key(null, s))];
  const limit = 6 * 1024 * 1024;
  const object = x => x && typeof x === "object" && !Array.isArray(x);
  function check(ok) { if (!ok) throw Error("Upgrade incomplete"); }
  function changed(win, key) {
    if (win.APP_CONFIG?.secureLogin && keys.includes(key) && win.localStorage.getItem("quiz_guest_upgraded")) {
      win.localStorage.removeItem("quiz_guest_upgraded");
      win.dispatchEvent(new Event("quiz-guest-edited"));
    }
  }
  function snapshot(storage) {
    const values = keys.map(key => storage.getItem(key));
    values[0] ??= storage.getItem("maogai_progress_v1");
    return JSON.stringify({ v: 1, values });
  }
  function parse(value) {
    if (value === null) return {};
    check(typeof value === "string");
    const item = JSON.parse(value);
    check(object(item));
    return item;
  }

  function restore(storage, data, ids, assets) {
    check(typeof data === "string" && data.length <= limit);
    const { v, values } = JSON.parse(data);
    check(v === 1 && Array.isArray(values) && values.length === keys.length);
    const before = keys.map(key => storage.getItem(key));
    const next = before.slice();
    const source = values.map(parse);
    const dest = before.map(parse);
    if (values[0] !== null) {
      const old = security.normalizeProgress(source[0], ids);
      const saved = security.normalizeProgress(parse(before[0] ?? storage.getItem("maogai_progress_v1")));
      for (const [id, tags] of Object.entries(old.tags)) {
        const existing = saved.tags[id] ||= {};
        for (const [tag, marked] of Object.entries(tags)) if (marked) existing[tag] = true;
      }
      for (const [id, n] of Object.entries(old.error_counts)) {
        saved.error_counts[id] = Math.max(saved.error_counts[id] || 0, n);
      }
      for (const [id, note] of Object.entries(old.notes)) {
        const prior = saved.notes[id];
        if (!prior) saved.notes[id] = note;
        else if (note && prior !== note && !prior.endsWith("\n\n" + note)) {
          const combined = prior + "\n\n" + note;
          check(security.validateNoteContent(combined).ok);
          saved.notes[id] = combined;
        }
      }
      for (const [id, reported] of Object.entries(old.reported_questions)) {
        if (reported) saved.reported_questions[id] = true;
      }
      next[0] = JSON.stringify(saved);
    }
    if (values[1] !== null) {
      const records = { ...dest[1].records };
      check(object(source[1].records));
      for (const [id, pair] of Object.entries(source[1].records)) {
        if (!ids.has(id)) continue;
        check(Array.isArray(pair) && pair.length === 2 && Number.isSafeInteger(pair[0]) && pair[0] > 0 &&
          typeof pair[1] === "boolean");
        if (!records[id] || pair[0] > records[id][0]) records[id] = pair;
      }
      next[1] = JSON.stringify({ records, pending: [] });
    }
    for (const [i, subject] of sessions.subjects.entries()) {
      const at = i + 2, incoming = source[at];
      if (values[at] === null || incoming.snapshot === null) continue;
      const round = sessions.normalize(incoming.snapshot, subject, ids);
      check(round && round.bank === assets[subject].hash);
      const drafts = {};
      for (const id of round.ids) {
        const draft = incoming.drafts?.[id];
        if (!draft) continue;
        check(typeof draft.text === "string" && Array.isArray(draft.choices) && draft.choices.length <= 6 &&
          draft.choices.every(c => typeof c === "string" && /^(?:[A-F]|正确|错误)$/.test(c)));
        drafts[id] = { text: draft.text, choices: draft.choices };
      }
      if (dest[at].snapshot) {
        // Never replace another unfinished round or a newer edit in the same round.
        if (JSON.stringify(sessions.normalize(dest[at].snapshot, subject, ids)) !== JSON.stringify(round) ||
            JSON.stringify(dest[at].drafts || {}) !== JSON.stringify(drafts)) return "conflict";
        continue;
      }
      next[at] = JSON.stringify({ revision: 0, snapshot: round, drafts, pending: null, updatedAt: Date.now() });
    }

    const written = [];
    try {
      for (const [i, key] of keys.entries()) {
        if (before[i] === next[i]) continue;
        check(storage.getItem(key) === before[i]);
        storage.setItem(key, next[i]);
        written.push(i);
        check(storage.getItem(key) === next[i]);
      }
    } catch (error) {
      for (const i of written.reverse()) {
        if (storage.getItem(keys[i]) !== next[i]) continue;
        if (before[i] === null) storage.removeItem(keys[i]);
        else storage.setItem(keys[i], before[i]);
      }
      throw error;
    }
    return "done";
  }

  const apply = (win, data) =>
    restore(win.localStorage, data, new Set(win.quizQuestionIds), win.quizAssets);

  function launch(win, login) {
    const source = origins.indexOf(win.location.origin);
    check(source >= 0 && win.APP_CONFIG?.secureLogin);
    const data = snapshot(win.localStorage);
    const token = Array.from(win.crypto.getRandomValues(new Uint8Array(16)),
      x => x.toString(16).padStart(2, "0")).join("");
    return new Promise(resolve => {
      let sent = false, child;
      function finish(result) {
        win.clearTimeout(timer);
        win.removeEventListener("message", receive);
        resolve(result);
      }
      function receive(event) {
        if (event.origin !== primary || event.source !== child || event.data?.token !== token) return;
        if (!sent && event.data.type === "ready") {
          sent = true;
          child.postMessage({ type: "practice", token, data }, primary);
        } else if (sent && event.data.type === "done") {
          try {
            if (snapshot(win.localStorage) === data) win.localStorage.setItem("quiz_guest_upgraded", "1");
          } catch {}
          finish("done");
        } else if (sent && event.data.type === "failed") finish("failed");
      }
      const timer = win.setTimeout(() => finish("failed"), 18000);
      win.addEventListener("message", receive);
      try {
        child = win.open(primary + "/?upgrade=" + source + (login ? "L" : "U") + token, "_blank");
        if (!child) finish("failed");
      } catch { finish("failed"); }
    });
  }

  function init(win) {
    if (win.location.origin !== primary || win.APP_CONFIG?.environment !== "production" || win.top !== win) return;
    const match = /^\?upgrade=([01])([LU])([a-f0-9]{32})$/.exec(win.location.search);
    if (!match && win.location.search !== "?upgrade=choose") return;
    const parent = win.opener;
    win.opener = null;
    win.history.replaceState(null, "", "/");
    if (!match || !parent) {
      api.result = "choose";
      return;
    }
    const [, host, action, token] = match;
    const origin = origins[Number(host)];
    api.ready = new Promise(resolve => {
      function finish(result) {
        win.clearTimeout(timer);
        win.removeEventListener("message", receive);
        api.result = result;
        if (result === "done" && action === "L") win.history.replaceState(null, "", "/?auth=login");
        resolve();
        try { parent.postMessage({ type: result === "done" ? "done" : "failed", token }, origin); } catch {}
      }
      function receive(event) {
        if (event.source !== parent || event.origin !== origin || event.data?.token !== token ||
            event.data.type !== "practice") return;
        let result;
        try { result = apply(win, event.data.data); } catch { result = "choose"; }
        finish(result);
      }
      const timer = win.setTimeout(() => finish("choose"), 12000);
      win.addEventListener("message", receive);
      try { parent.postMessage({ type: "ready", token }, origin); }
      catch { finish("choose"); }
    });
  }

  function save(win) {
    const data = snapshot(win.localStorage);
    const url = URL.createObjectURL(new Blob([data], { type: "application/json" }));
    const link = win.document.createElement("a");
    link.href = url;
    link.download = "刷题助手学习记录.json";
    link.click();
    win.setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  async function load(win, file) {
    check(file.size <= 4 * limit && win.location.origin === primary && win.APP_CONFIG?.environment === "production");
    const result = apply(win, await file.text());
    if (result === "done") win.location.replace(primary + "/");
    return result;
  }
  const api = { init, launch, save, load, snapshot, restore, changed };
  return api;
});
