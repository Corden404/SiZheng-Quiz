// The library supplies banks to the existing question, grading and session engine.
(function (root) {
  // Only fixed descriptions and the numeric position may reach the UI or
  // clipboard. Parser errors may contain a filename, a URL or question text.
  function describeImport(message = "") {
    message = String(message).replace(/图缺少附件 [\s\S]*/, "图缺少附件");
    const row = message.match(/^第 \d{1,6} (?:题(?:(?:题干|[A-F]|解析)图)?|行)/)?.[0]
      .replace(/(题干|解析)图$/, "的$1").replace(/([A-F])图$/, "的选项 $1 ");
    const rules = [
      [/最多创建 10 个题库/, "已有 10 个题库，请先删除不需要的题库。", null],
      [/所有私人题库合计/, "个人题库的剩余空间不足，请先腾出空间。", null],
      [/10 MB|解压后过大|题库过大/, "题库超过 10 MB。", "请压缩并去重图片，确保解压后的题库不超过 10 MB。"],
      [/2000 题/, "每个题库需要包含 1 到 2,000 道题。", "请核对题量，超过上限时按章节拆分。"],
      [/缺少答案/, "缺少答案。", "请重新匹配原题和参考答案，原资料缺失时先问我。"],
      [/题干为空/, "缺少题干。", "请补齐题干或题干图片。"],
      [/题号重复/, "题号重复。", "请给每道题分配唯一的题号，保留所有原题。"],
      [/非选择题无需/, "这道题不应包含选项。", "请核对题型和选项的对应关系。"],
      [/正确或错误/, "判断题的答案应为“正确”或“错误”。", "请按判断题的要求整理答案。"],
      [/答案和选项/, "答案与选项不匹配。", "请核对选项字母、答案及单选或多选的题型。"],
      [/选项/, "选项不完整。", "请从 A 起按顺序补齐选项，至少两项，最多六项。"],
      [/题型无效/, "题型无法识别。", "请按照转换提示词中的六种题型重新分类。"],
      [/字段过长/, "部分文字过长或包含无法识别的字符。", "请检查各项文字的长度和特殊字符。"],
      [/图缺少附件/, "缺少配图。", "请检查图片路径，并把所有引用的原图一起打包。"],
      [/图片尺寸|1600 万像素/, "图片尺寸不符合要求。", "请将图片调整至每张不超过 1600 万像素。"],
      [/文件格式不支持/, "请上传 AI 整理好的题库文件。", "请将原资料转换为可导入的题库，有图时请打包交付。"],
      [/图片|附件|SVG|media\/|文件名/, "配图或压缩包内容不符合要求。", "请检查图片路径、实际格式和压缩包结构，移除多余文件。"],
      [/一个 ZIP/, "请一次只上传一个压缩包。", null],
      [/CSV|列数|列名|引号/, "题表缺失或排版不正确。", "请确保只有一份完整题表，每道题都有题型、题干和答案。"],
      [/JSON|字段|题目格式/, "题库内容不完整或格式不正确。", "请生成完整、可直接导入的 JSON 数组，去掉额外说明和代码框。"],
    ];
    const [, summary, suggestion] = rules.find(([pattern]) => pattern.test(message)) ||
      [null, "无法读取这份题库，请检查文件是否完整。", "请检查题表、图片和压缩包能否完整打开。"];
    const reason = (row || "") + summary;
    const repair = suggestion ? "上次生成的题库未通过导入检查。" + reason + suggestion +
      "请对照原资料修复整份题库并复查，按之前的转换要求重新交付可直接导入的完整题库。不要猜答案或让我手动修改。" : "";
    return { reason, repair };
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
      draggingFiles: false,
      importError: "",
      repairText: "",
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
      state.importError = state.repairText = state.repairStatus = "";
    }
    function reportImportError(message) {
      const issue = describeImport(message);
      state.importError = issue.reason;
      state.repairText = issue.repair;
      state.repairStatus = "";
      Vue.nextTick(() => dialog.value?.querySelector("[data-bank-error]")?.scrollIntoView({ block: "nearest" }));
    }
    function closePreview() {
      state.draggingFiles = false;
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
          options: { shouldCreateUser: false, emailRedirectTo: root.APP_CONFIG.emailRedirectTo },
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
    function handleDrag(event) {
      if (event.type === "dragleave") {
        if (!event.currentTarget.contains(event.relatedTarget)) state.draggingFiles = false;
        return;
      }
      const transfer = event.dataTransfer;
      if (!transfer || (!Array.from(transfer.types).includes("Files") && !transfer.files.length)) return;
      // Keep native text drops in the paste field. Never let file drops navigate
      // away from the page or replace a preview awaiting confirmation.
      event.preventDefault();
      const allowed = !state.busy && !state.preview && state.list.length < BankFormat.BOOKS && current(epoch);
      if (event.type === "drop") {
        state.draggingFiles = false;
        if (allowed && transfer.files.length) return previewFiles(Array.from(transfer.files));
        return;
      }
      transfer.dropEffect = allowed ? "copy" : "none";
      state.draggingFiles = !!allowed;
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
        (!repair || text === state.repairText);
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
          if (list.some(file => !/\.(csv|json|zip|png|jpe?g|webp|svg)$/i.test(file.name))) {
            throw Error("文件格式不支持");
          }
          book = await BankFiles.read(list);
          if (!current(version)) return;
          BankFormat.quota(state.list, book.data.length);
          preview = BankFiles.view(book, "preview");
        } catch (e) {
          if (current(version)) reportImportError(e?.message);
          return;
        }
        state.pasteText = state.copyStatus = "";
        state.pasteOpen = false;
        pending = book;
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
        let saved;
        try {
          saved = await request(body.buffer, version);
        } catch (error) {
          if (!current(version)) return;
          if (/^(题库或附件格式有误|题库过大|单个题库不能超过 10 MB)$/.test(error.message)) {
            closePreview();
            reportImportError(error.message);
            return;
          }
          if (/^(请先验证当前邮箱|请登录后再试|登录已失效|登录账号已变更|题库名称须|站点存储接近上限|同一份题库已导入|题库数量或总容量已达上限)/.test(error.message)) throw error;
          throw Error("暂时无法上传，请检查网络后重试。");
        }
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
      get repairPrompt() { return state.repairText; },
      copyRepairPrompt: () => copyText(state.repairText, true),
      clearImportError,
      togglePaste,
      previewPaste,
      sendVerification,
      checkVerification,
      handleDrag,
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
