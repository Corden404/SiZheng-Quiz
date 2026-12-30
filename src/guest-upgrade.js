// The old and new origins never exchange an account ID, credentials or signed-in caches.
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./user-data-security"), require("./quiz-session"), require("./study-records"),
      require("fflate"), require("tweetnacl"));
  } else {
    root.GuestUpgrade = factory(root.UserDataSecurity, root.QuizSession, root.StudyRecords, root.fflate, root.nacl);
    root.GuestUpgrade.init(root);
  }
})(globalThis, function (security, sessions, study, fflate, nacl) {
  "use strict";
  const primary = "https://scau-test.top";
  const development = "https://upgrade-dev.scau-test.top";
  const marker = "quiz_guest_upgrade";
  const receipt = "quiz_upgrade_result";
  const pending = "quiz_upgrade_return";
  const budget = 2_000_000;
  const progress = security.progressStorageKey(null);
  const results = study.key(null);
  const keys = [progress, results, ...sessions.subjects.map(s => sessions.key(null, s))];
  const limit = 6 * 1024 * 1024;
  const object = x => x && typeof x === "object" && !Array.isArray(x);
  function check(ok) { if (!ok) throw Error("Upgrade incomplete"); }
  function changed(win, key, value) {
    if (win.APP_CONFIG?.secureLogin && keys.includes(key) && win.localStorage.getItem(marker) &&
        win.localStorage.getItem(key) !== value) win.localStorage.removeItem(marker);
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
    check(typeof data === "string" && data.length <= 4 * limit);
    const { v, values } = JSON.parse(data);
    check(v === 1 && Array.isArray(values) && values.length === keys.length && values.some(item => item !== null));
    const before = keys.map(key => storage.getItem(key));
    const next = before.slice();
    const source = values.map(parse);
    const dest = before.map(parse);
    if (values[0] !== null) {
      const old = security.normalizeProgress(source[0], ids);
      for (const field of ["notes", "tags", "error_counts", "reported_questions"]) {
        const entries = source[0][field] ?? {};
        check(object(entries) && Object.keys(entries).every(id => Object.hasOwn(old[field], id)));
      }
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
        check(ids.has(id));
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
      check(Object.keys(drafts).length === Object.keys(incoming.drafts || {}).length);
      if (dest[at].snapshot) {
        // Never replace another unfinished round or a newer edit in the same round.
        if (JSON.stringify(sessions.normalize(dest[at].snapshot, subject, ids)) !== JSON.stringify(round) ||
            JSON.stringify(dest[at].drafts || {}) !== JSON.stringify(drafts)) return "conflict";
        continue;
      }
      const updatedAt = Number.isSafeInteger(incoming.updatedAt) && incoming.updatedAt > 0
        ? Math.min(incoming.updatedAt, Date.now()) : 0;
      next[at] = JSON.stringify({ revision: 0, snapshot: round, drafts, pending: null, updatedAt });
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

  function encode(bytes) {
    const strings = [];
    for (let i=0; i<bytes.length; i+=12288) {
      strings.push(btoa(String.fromCharCode(...bytes.subarray(i,i+12288))));
    }
    return strings.join("").replaceAll("+","-").replaceAll("/","_").replace(/=+$/, "");
  }
  function decode(value) {
    const bytes = new Uint8Array(Math.floor(value.length * 3 / 4));
    for (let i=0, at=0; i<value.length; i+=16384) {
      const chunk = atob(value.slice(i,i+16384).replaceAll("-","+").replaceAll("_","/"));
      for (let j=0; j<chunk.length; j++) bytes[at++] = chunk.charCodeAt(j);
    }
    return bytes;
  }

  function seal(data) {
    if (data.length > limit) return null;
    const plain = new TextEncoder().encode(data);
    const compressed = fflate.zlibSync(plain, {level: 3});
    const packed = new Uint8Array(4 + compressed.length);
    new DataView(packed.buffer).setUint32(0,plain.length);
    packed.set(compressed,4);
    const key = nacl.randomBytes(nacl.secretbox.keyLength);
    const nonce = nacl.randomBytes(nacl.secretbox.nonceLength);
    const box = nacl.secretbox(packed,nonce,key);
    const payload = new Uint8Array(nonce.length + box.length);
    payload.set(nonce);
    payload.set(box, nonce.length);
    // base64url needs no form escaping. Include the four bytes of "box=".
    if (Math.ceil(payload.length * 4 / 3) + 4 > budget) return null;
    return { box: encode(payload), key: encode(key) };
  }

  function open(box, fragment) {
    const match = /^#k=([A-Za-z0-9_-]{43})$/.exec(fragment);
    check(match && box.length + 4 <= budget && /^[A-Za-z0-9_-]+$/.test(box));
    const payload = decode(box);
    check(encode(payload) === box);
    const n = nacl.secretbox.nonceLength;
    const packed = nacl.secretbox.open(payload.subarray(n),payload.subarray(0,n),decode(match[1]));
    check(packed && packed.length >= 5);
    const size = new DataView(packed.buffer,packed.byteOffset,packed.byteLength).getUint32(0);
    check(size > 0 && size <= 3 * limit);
    const raw = fflate.unzlibSync(packed.subarray(4), {out:new Uint8Array(size+1)});
    check(raw.length === size);
    const data = new TextDecoder("utf-8",{fatal:true}).decode(raw);
    check(data.length <= limit);
    return data;
  }

  function makeId() {
    return Array.from(nacl.randomBytes(16), b => b.toString(16).padStart(2, "0")).join("");
  }

  function launch(win, login) {
    const source = win.location.origin;
    const target = source === "http://upgrade-dev.scau-test.top" ? development : primary;
    check(win.top === win && (source === target.replace("https:", "http:") || source === "http://www.scau-test.top") &&
      win.APP_CONFIG?.secureLogin === target + "/?auth=login");
    const id = makeId();
    const packet = seal(JSON.stringify({ id, login: !!login, data: snapshot(win.localStorage) }));
    if (!packet) return "large";
    // A pending ID alone never suppresses migration. Only a verified write acknowledges it.
    try { win.localStorage.setItem(marker, id); } catch {}
    const form = win.document.createElement("form");
    form.method = "post";
    form.action = target + "/handoff#k=" + packet.key;
    form.target = "_self";
    const input = win.document.createElement("input");
    input.type = "hidden";
    input.name = "box";
    input.value = packet.box;
    form.append(input);
    win.document.body.append(form);
    try { win.sessionStorage.setItem(pending, "1"); } catch {}
    try { form.submit(); } finally { form.remove(); }
    return "working";
  }

  function finish(win, result, id, login) {
    if (result === "done" && /^[0-9a-f]{32}$/.test(id)) {
      // Non-secret acknowledgement only. The original HTTP tab needs to read it.
      try { win.document.cookie = "quiz_upgrade_ack=" + id + "; Path=/; SameSite=Lax; Max-Age=31536000"; } catch {}
    }
    try { win.sessionStorage.setItem(receipt, result); } catch {}
    // Fetch a fresh homepage without deleting practice, settings or login data.
    const fresh = "/?upgrade=refresh-" + Date.now();
    win.location.replace(result !== "done" ? "/" : login ? "/?auth=login" : fresh);
    return result;
  }

  function receive(win, box, fragment, site) {
    check(win.top === win && ((site === "production" && win.location.origin === primary) ||
      (site === "test" && win.location.origin === development)));
    const { id, login, data } = JSON.parse(open(box, fragment));
    check(/^[0-9a-f]{32}$/.test(id) && typeof login === "boolean");
    return finish(win, apply(win, data), id, login);
  }

  function allowed(win) {
    return win.top === win && ((win.location.origin === primary && win.APP_CONFIG?.environment === "production") ||
      (win.location.origin === development && win.APP_CONFIG?.environment === "test"));
  }

  function init(win) {
    if (win.APP_CONFIG?.secureLogin) {
      try {
        if (win.sessionStorage.getItem(pending) && win.location.search !== "?previous") api.result = "failed";
        win.sessionStorage.removeItem(pending);
      } catch {}
      return;
    }
    if (!allowed(win)) return;
    if (/^\?upgrade=refresh-\d+$/.test(win.location.search)) {
      win.history.replaceState(null, "", "/");
    }
    if (win.location.search === "?upgrade=choose") {
      win.history.replaceState(null, "", "/");
      api.result = "choose";
      return;
    }
    try {
      const result = win.sessionStorage.getItem(receipt);
      win.sessionStorage.removeItem(receipt);
      if (["done", "conflict"].includes(result)) api.result = result;
    } catch {}
  }

  function save(win, storage) {
    check(win.APP_CONFIG?.secureLogin);
    const id = makeId();
    const data = JSON.stringify({ ...JSON.parse(snapshot(storage)), id });
    try { win.localStorage.setItem(marker, id); } catch {}
    const url = URL.createObjectURL(new Blob([data], { type: "application/json" }));
    const link = win.document.createElement("a");
    link.href = url;
    link.download = "刷题助手学习记录.json";
    link.click();
    win.setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  async function load(win, file) {
    check(allowed(win) && file.size <= 12 * limit);
    const data = await file.text();
    const { id } = JSON.parse(data);
    return finish(win, apply(win, data), id, false);
  }
  function preferredSubject(views, assets) {
    return sessions.subjects
      .filter(subject => views[subject]?.snapshot && !views[subject].invalid &&
        views[subject].snapshot.bank === assets[subject]?.hash)
      .sort((a, b) => views[b].updatedAt - views[a].updatedAt)[0];
  }
  // A slow bank may arrive after the homepage is usable. Never undo a visitor's choice.
  async function whenReady(request, page, select) {
    const events = ["pointerdown", "keydown", "click", "input"];
    let untouched = true;
    const cancel = () => { untouched = false; };
    for (const event of events) page.addEventListener(event, cancel, true);
    try {
      if (await request && untouched) select();
    } finally {
      for (const event of events) page.removeEventListener(event, cancel, true);
    }
  }
  const api = { init, launch, save, load, snapshot, restore, changed, receive, seal, open, preferredSubject, whenReady };
  return api;
});
