// The library supplies banks to the existing question, grading and session engine.
(function (root) {
  // Only pass a row number and fixed guidance to the clipboard. Browser and
  // decoder errors can contain filenames or fragments of a private document.
  function repairPrompt(message) {
    if (!message) return "";
    const row = message.match(/^第 \d+ (?:题(?:(?:题干|[A-F]|解析)图)?|行)/)?.[0];
    const focus = [
      [/10 MB|字节|过大/, "文件超出容量，请去重并压缩图片，检查解压后的总大小，保留全部题目。"],
      [/2000 题/, "检查题量，每个文件应有 1 至 2000 题，必要时按章节分成独立文件。"],
      [/图片|附件|图缺少|SVG|media\/|解压|文件名/, "检查压缩包结构、图片路径和真实格式，补齐原图并移除多余文件。"],
      [/缺少答案/, "这道题缺少答案，请重新匹配原题和答案页。若原资料没有答案，先问我，不要猜。"],
      [/答案|选项/, "请对照原题核对答案、选项和题型，缺少依据时先问我，不要猜。"],
      [/题号重复/, "请重新分配全库唯一的题号，保留所有原题。"],
      [/题型|题干|字段/, "检查六种题型、必填字段、题干和字段长度。"],
      [/JSON|题表|CSV|列名|引号/, "检查 UTF-8 编码和题表格式，确保 JSON 是完整数组，没有额外说明或截断。"],
    ].find(([pattern]) => pattern.test(message))?.[1] || "请检查文件是否完整、可读并符合导入格式。";
    return "上次生成的题库未通过「思政刷题助手」导入检查。" +
      (row ? "请重点检查生成文件的" + row + "。" : "") + focus +
      "请按之前的转换要求对照原资料修复整份题库，复查所有题目和配图，重新交付完整的可导入成品。不要只给修改片段或让我手动处理。";
  }

  function isImageOnlyChoice(question) {
    if (!question?.images || !question.options) return false;
    const keys = Object.keys(question.options);
    return keys.length >= 2 && keys.every(key => {
      if (!question.images[key]?.src) return false;
      const label = question.options[key].trim();
      if (!label) return true;
      const match = /^(?:见图|配图|如图|图)\s*([A-F])?$/i.exec(label);
      return match && (!match[1] || match[1].toUpperCase() === key);
    });
  }

  async function bookHash(bytes) {
    const digest = await crypto.subtle.digest("SHA-384", bytes);
    return btoa(String.fromCharCode(...new Uint8Array(digest)));
  }

  function create({ Vue, client, owner, ids, storage, open, leave, discard, toast }) {
    const builtins = new Set(ids);
    const state = Vue.reactive({
      list: [],
      busy: false,
      opening: null,
      error: "",
      title: "",
      preview: null,
      copyStatus: "",
      pasteOpen: false,
      pasteText: "",
      importError: "",
      repairStatus: "",
      selected: null,
      zoom: null,
      loading: "",
      restoring: false,
      waiting: false,
      checks: 0,
      emailVerified: false,
      verificationSent: false,
      resendSeconds: 0,
      editing: null,
      rename: "",
      removing: null,
    });
    const dialog = Vue.ref(null);
    let active, pending, preview, epoch = 0, tenant = null, lastWake = 0;
    // Account-local, memory only. Keep parsed books, never a live quiz, object
    // URLs or a second copy of the packed upload. The catalog is capped at 10 MB.
    const books = new Map();
    function remember(bank, { questions, images, files }) {
      books.set(bank.id, { hash: bank.hash, book: { questions, images, files } });
    }
    let cooldown;
    const current = (version) => version === epoch && tenant && tenant === owner();
    const used = Vue.computed(() => state.list.reduce((sum, b) => sum + b.bytes, 0));
    let retry;
    function waitForRetry(signal, delay) {
      if (signal.aborted) return Promise.resolve();
      return new Promise((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", finish);
          root.removeEventListener?.("online", finish);
          retry = null;
          state.waiting = false;
          resolve();
        };
        const timer = setTimeout(finish, delay);
        retry = finish;
        signal.addEventListener("abort", finish, { once: true });
        root.addEventListener?.("online", finish, { once: true });
        state.waiting = true;
      });
    }
    function install(rows) {
      for (const [id, entry] of books) {
        if (!rows.some(b => b.id === id && b.hash === entry.hash)) books.delete(id);
      }
      state.list = rows;
      ids.clear();
      for (const id of builtins) ids.add(id);
      for (const b of rows) for (let i = 1; i <= b.count; i++) ids.add(b.id + ":" + i);
    }
    function clearImportError() {
      state.importError = state.repairStatus = "";
    }
    function closePreview() {
      clearImportError();
      state.pasteText = state.copyStatus = "";
      state.pasteOpen = false;
      preview?.close();
      preview = pending = null;
      state.preview = null;
      state.title = "";
    }
    const pageSize = 5;
    function previewPage(page) {
      const info = state.preview;
      if (!info || page < 1 || page > info.pages) return;
      info.page = page;
      const start = (page - 1) * pageSize;
      info.sample = preview.order.slice(start, start + pageSize).map((index) => ({
        ...preview.questions[index],
        pictureChoices: isImageOnlyChoice(preview.questions[index]),
        number: index + 1,
      }));
    }
    function release() {
      active?.close();
      active = null;
      state.selected = state.zoom = null;
    }
    function reset() {
      retry?.();
      clearInterval(cooldown);
      state.emailVerified = state.verificationSent = false;
      state.resendSeconds = 0;
      state.restoring = false;
      state.checks = 0;
      epoch++;
      tenant = null;
      books.clear();
      lastWake = 0;
      dialog.value?.close();
      state.busy = false;
      state.opening = null;
      state.error = state.loading = state.rename = "";
      state.editing = state.removing = null;
      closePreview();
      release();
      install([]);
    }
    function setVerification(data) {
      state.emailVerified = data.bank_email_verified === true;
      if (state.emailVerified) {
        clearInterval(cooldown);
        state.verificationSent = false;
        state.resendSeconds = 0;
      }
    }
    async function account(user, signal) {
      const { data, error } = await client().rpc("prepare_account").abortSignal(signal);
      if (error || data?.owner !== user || !["active", "restoring"].includes(data?.state)) {
        throw Error("无法获取个人数据");
      }
      if (signal.aborted) return;
      if (data.state === "restoring" && Date.now() - lastWake > 30000) {
        lastWake = Date.now();
        // Only wakes a job already marked restoring. The scheduled runner also retries it.
        client().functions.invoke("quiz-archive", { body: {} }).catch(() => {});
      }
      if (data.state === "active") {
        if (tenant && tenant !== user) reset();
        tenant = user;
        setVerification(data);
        install(data.banks);
      }
      return data.state;
    }
    async function request(body, version) {
      if (!current(version)) throw Error("登录已变更");
      const { data, error } = await client().functions.invoke("quiz-bank", {
        body,
        headers: { "x-quiz-owner": tenant },
      });
      if (!current(version)) throw Error("登录已变更");
      if (error) {
        if (error.context?.status === 403) state.emailVerified = false;
        const info = await error.context?.json?.().catch(() => null);
        throw Error(info?.message || "题库操作失败，请稍后再试");
      }
      return data;
    }
    async function run(task) {
      if (state.busy || !current(epoch)) return;
      const version = epoch;
      state.busy = true;
      state.error = "";
      try {
        await task(version);
      } catch (e) {
        if (current(version)) {
          state.error = e.message || "操作失败，请重试";
          if (state.opening && !dialog.value?.open) toast("题库打开失败", "error", state.error);
        }
      } finally {
        if (current(version)) {
          state.busy = false;
          state.opening = null;
        }
      }
    }
    function forget(b) {
      discard(b.id);
      storage.removeItem(QuizSession.key(tenant, b.id));
      storage.removeItem(StudyRecords.filterKey(tenant, b.id));
      if (state.selected?.id === b.id) {
        leave();
        release();
      }
    }
    async function refresh(version) {
      const { data, error } = await client().rpc("prepare_account");
      if (!current(version)) return;
      if (error || data?.owner !== tenant || data?.state !== "active") {
        throw Error("暂时无法刷新，请稍后重试");
      }
      const removed = state.list.filter((b) => !data.banks.some((r) => r.id === b.id));
      setVerification(data);
      install(data.banks);
      for (const b of removed) forget(b);
      if (state.selected) {
        const latest = state.list.find((r) => r.id === state.selected.id);
        if (latest?.hash === state.selected.hash) state.selected = latest;
        else {
          leave();
          release();
        }
      }
    }
    function show() {
      state.error = "";
      state.removing = state.editing = null;
      dialog.value.showModal();
      return run(refresh);
    }
    function sendVerification() {
      if (state.emailVerified || state.resendSeconds) return;
      return run(async (version) => {
        const auth = client().auth;
        const { data, error } = await auth.getUser();
        if (!current(version)) return;
        if (error || data?.user?.id !== tenant || !data.user.email) {
          throw Error("无法确认当前邮箱，请重新登录。");
        }
        const result = await auth.signInWithOtp({
          email: data.user.email,
          options: { shouldCreateUser: false, emailRedirectTo: root.location.origin + "/" },
        });
        if (!current(version)) return;
        if (result.error && result.error.status !== 429) {
          throw Error("验证邮件发送失败，请稍后再试或联系站点管理员。");
        }
        const deadline = Date.now() + 60000;
        state.resendSeconds = 60;
        cooldown = setInterval(() => {
          state.resendSeconds = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
          if (!state.resendSeconds) clearInterval(cooldown);
        }, 1000);
        if (result.error) throw Error("邮件发送次数已达上限，请稍后再试。");
        state.verificationSent = true;
      });
    }
    function checkVerification() {
      return run(async (version) => {
        await refresh(version);
        if (current(version) && !state.emailVerified) {
          throw Error("尚未验证。请等邮件链接打开的页面显示“邮箱已验证”。若链接已失效，请重新发送。");
        }
      });
    }
    function select(event) {
      const list = [...event.target.files];
      event.target.value = "";
      if (!list.length) return;
      return previewFiles(list);
    }
    async function copyText(text, repair = false) {
      if (!text) return;
      const version = epoch;
      const key = repair ? "repairStatus" : "copyStatus";
      const visible = () => current(version) && dialog.value?.open &&
        (!repair || text === repairPrompt(state.importError));
      try {
        await root.navigator.clipboard.writeText(text);
        if (visible()) state[key] = "copied";
      } catch {
        if (!visible()) return;
        state[key] = "manual";
        await Vue.nextTick();
        if (visible()) dialog.value.querySelector(repair ? "[data-bank-repair]" : "[data-bank-prompt]")?.select();
      }
    }
    function togglePaste() {
      state.pasteOpen = !state.pasteOpen;
      clearImportError();
      state.pasteText = state.error = "";
      if (state.pasteOpen) Vue.nextTick(() => dialog.value?.querySelector("[data-bank-paste]")?.focus());
    }
    function previewPaste() {
      if (!state.pasteText.trim() || state.busy) return;
      return previewFiles([new File([state.pasteText], "我的题库.json", { type: "application/json" })]);
    }
    function previewFiles(list) {
      return run(async (version) => {
        // A failed replacement should not leave the previous book ready to upload.
        if (state.preview) closePreview();
        clearImportError();
        let book;
        try {
          book = await BankFiles.read(list);
          if (!current(version)) return;
          BankFormat.quota(state.list, book.data.length);
        } catch (e) {
          if (current(version)) state.importError = e.message || "文件无法读取，请检查后重试。";
          return;
        }
        closePreview();
        pending = book;
        preview = BankFiles.view(book, "preview");
        const illustrated = [], plain = [];
        preview.questions.forEach((q, i) => {
          (Object.keys(q.images).length ? illustrated : plain).push(i);
        });
        // Only reorder the preview. The original order defines the saved question IDs.
        preview.order = illustrated.concat(plain);
        state.title = (list.find((f) => /\.(csv|json|zip)$/i.test(f.name))?.name || "新题库").replace(
          /\.[^.]+$/,
          "",
        ).slice(0, 80);
        const types = new Map();
        for (const { type } of book.questions) types.set(type, (types.get(type) || 0) + 1);
        state.preview = {
          page: 1,
          pages: Math.ceil(book.questions.length / pageSize),
          sample: [],
          size: book.data.length,
          count: book.questions.length,
          types: Array.from(types, ([type, count]) => type + " " + count + " 题"),
          chapters: new Set(book.questions.map((q) => q.chapter)).size,
          images: book.images.length,
        };
        previewPage(1);
        await Vue.nextTick();
        if (current(version)) dialog.value?.querySelector("[data-bank-preview]")?.scrollIntoView({ block: "nearest" });
      });
    }
    function upload() {
      return run(async (version) => {
        if (!state.emailVerified) throw Error("请先验证当前邮箱，再上传私人题库。");
        const name = new TextEncoder().encode(state.title.trim());
        if (!name.length || !pending) throw Error("请输入题库名称");
        BankFormat.quota(state.list, pending.data.length);
        const body = new Uint8Array(2 + name.length + pending.data.length);
        new DataView(body.buffer).setUint16(0, name.length);
        body.set(name, 2);
        body.set(pending.data, 2 + name.length);
        const saved = await request(body.buffer, version);
        if (!current(version)) return;
        const book = pending;
        closePreview();
        await refresh(version);
        if (!current(version)) return;
        const bank = state.list.find(b => b.id === saved?.id);
        if (bank && root.crypto?.subtle) {
          // Reuse the parsed upload only when the server catalog confirms it.
          const hash = await bookHash(book.data).catch(() => null);
          if (current(version) && hash && hash === bank.hash) remember(bank, book);
        }
        if (current(version)) toast("已导入我的题库", "success");
      });
    }
    function beginRename(b) {
      state.rename = b.title;
      state.editing = b.id;
      Vue.nextTick(() => dialog.value?.querySelector(".bank-rename input")?.select());
    }
    function manage(action, b) {
      return run(async (version) => {
        if (action === "read" || action === "export") {
          const entry = books.get(b.id);
          let book = entry?.hash === b.hash ? entry?.book : null;
          if (!book) {
            if (action === "read") state.opening = b.id;
            const data = await request({ action: "read", id: b.id }, version);
            const bytes = await data.arrayBuffer();
            const hash = await bookHash(bytes);
            if (!current(version)) return;
            if (hash !== b.hash) throw Error("文件校验失败，请重试");
            book = BankFormat.unpack(new Uint8Array(bytes));
            remember(b, book);
          }
          if (action === "export") return BankFiles.save(book, b.title);
          const next = BankFiles.view(book, b.id);
          release();
          active = next;
          state.selected = b;
          open(b, active.questions);
          if (dialog.value?.open) dialog.value.close();
          return;
        }
        await request({ action, id: b.id, title: state.rename.trim() }, version);
        if (!current(version)) return;
        if (action === "delete") books.delete(b.id);
        state.editing = state.removing = null;
        await refresh(version);
      });
    }
    return {
      state,
      dialog,
      used,
      reset,
      account,
      waitForRetry,
      retry: () => retry?.(),
      show,
      get prompt() { return root.BankPrompt; },
      copyPrompt: () => copyText(root.BankPrompt),
      get repairPrompt() { return repairPrompt(state.importError); },
      copyRepairPrompt: () => copyText(repairPrompt(state.importError), true),
      clearImportError,
      togglePaste,
      previewPaste,
      sendVerification,
      checkVerification,
      select,
      upload,
      beginRename,
      manage,
      release,
      closePreview,
      previewPage,
      refresh: () => run(refresh),
      size: (n) => (n / 1e6).toFixed(3) + " MB",
    };
  }
  root.BankLibrary = { create, isImageOnlyChoice };
  if (typeof module === "object") module.exports = root.BankLibrary;
})(globalThis);
