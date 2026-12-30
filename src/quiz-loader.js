(() => {
  "use strict";
  const base = document.currentScript.src ? new URL("dist/", document.baseURI) : document.baseURI;
  const loaded = new Map();
  const cacheName = "sizheng-assets-v1";
  const LOAD_TIMEOUT = 3 * 60_000;
  const RETRY_WINDOW = 5 * 60_000;
  const RETRY_INTERVAL = 5_000;

  // Cache only the files in the build manifest, never requests made by the SDK.
  async function cachedBytes(asset) {
    try {
      const cache = await caches.open(cacheName);
      const hit = await cache.match(new URL(asset.path, base));
      if (!hit) return;
      const bytes = await hit.arrayBuffer();
      const hash = await crypto.subtle.digest("SHA-384", bytes);
      if (btoa(String.fromCharCode(...new Uint8Array(hash))) === asset.hash) return bytes;
    } catch {
      // Private browsing or storage policies may disable Cache Storage.
    }
  }

  async function saveBytes(asset, bytes) {
    try {
      const cache = await caches.open(cacheName);
      await cache.put(new URL(asset.path, base), new Response(bytes));
    } catch {
      // The current page still works if the cache is full or unavailable.
    }
  }

  async function getBytes(asset, until) {
    let timer;
    const hit = await Promise.race([
      cachedBytes(asset),
      new Promise(resolve => { timer = setTimeout(resolve, 120); }),
    ]);
    clearTimeout(timer);
    if (hit) return hit;
    const bytes = await download(asset, until);
    void saveBytes(asset, bytes);
    return bytes;
  }

  // Start another route only on error or after 2.5 s. A slow response can still win.
  function download(asset, until) {
    const urls = [new URL(asset.path, base).href, ...asset.mirrors];
    const controller = new AbortController();
    return new Promise((resolve, reject) => {
      let next = 0, pending = 0, stagger;
      const deadline = setTimeout(() => finish(null), until - Date.now());

      function finish(bytes) {
        clearTimeout(stagger);
        clearTimeout(deadline);
        controller.abort();
        if (bytes) resolve(bytes);
        else reject(new Error("Resource unavailable"));
      }

      async function tryNext() {
        clearTimeout(stagger);
        if (Date.now() >= until) return finish(null);
        const url = urls[next++];
        pending++;
        if (next < urls.length) stagger = setTimeout(tryNext, 2500);
        try {
          const response = await fetch(url, {
            credentials: "omit",
            referrerPolicy: "no-referrer",
            integrity: "sha384-" + asset.hash,
            signal: controller.signal,
          });
          if (!response.ok) throw new Error("Resource unavailable");
          const bytes = await response.arrayBuffer();
          if (!controller.signal.aborted) finish(bytes);
        } catch {
          if (controller.signal.aborted) return;
          pending--;
          if (next < urls.length) tryNext();
          else if (!pending) finish(null);
        }
      }
      tryNext();
    });
  }

  const resources = {
    vue: ["Vue", () => typeof window.Vue?.createApp === "function"],
    maogai: ["毛概题库", () => Boolean(window.QUESTIONS_DATA?.length)],
    mayuan: ["马原题库", () => Boolean(window.MAYUAN_QUESTIONS_DATA?.length)],
    account: ["Supabase SDK", () => typeof window.supabase?.createClient === "function"],
    guide: ["新手引导", () => typeof window.driver?.js?.driver === "function"],
    guideStyle: ["新手引导样式", () => true],
    pdf: ["PDF 导出组件", () => typeof window.html2pdf === "function"],
  };

  async function loadOnce(key, until) {
    const asset = window.quizAssets[key];
    const bytes = await getBytes(asset, until);
    // A suspended tab can receive a response before its overdue timeout fires.
    if (Date.now() >= until) throw new Error("Resource timeout");
    // Only the validated winner executes, even if two responses arrive together.
    const tag = document.createElement(key === "guideStyle" ? "style" : "script");
    tag.textContent = new TextDecoder().decode(bytes);
    document.head.appendChild(tag);
    if (!resources[key][1]()) throw new Error("Resource unavailable");
  }

  function load(key, retryUntil = Infinity) {
    if (!loaded.has(key)) {
      const until = Math.min(Date.now() + LOAD_TIMEOUT, retryUntil);
      loaded.set(key, loadOnce(key, until).then(() => true, () => {
        loaded.delete(key);
        return false;
      }));
    }
    return loaded.get(key);
  }

  function storage() {
    const fallback = new Map();
    return {
      temporary: false,
      retry() {
        this.temporary = false;
        // Replay failed writes and removals only, keeping failures in memory.
        for (const [key, value] of [...fallback]) {
          if (value === null) this.removeItem(key);
          else this.setItem(key, value);
        }
        this.keys();
        return !this.temporary;
      },
      keys() {
        const result = new Set(fallback.keys());
        try {
          for (let i = 0; i < window.localStorage.length; ++i) result.add(window.localStorage.key(i));
        } catch { this.temporary = true; }
        return [...result].filter(key => typeof key === "string" && fallback.get(key) !== null);
      },
      getItem(key) {
        if (fallback.has(key)) return fallback.get(key);
        try { return window.localStorage.getItem(key); }
        catch { this.temporary = true; return null; }
      },
      setItem(key, value) {
        try {
          window.GuestUpgrade?.changed(window, key);
          window.localStorage.setItem(key, value);
          fallback.delete(key);
          return true;
        } catch {
          this.temporary = true;
          fallback.set(key, String(value));
          return false;
        }
      },
      removeItem(key) {
        try {
          window.GuestUpgrade?.changed(window, key);
          window.localStorage.removeItem(key);
          fallback.delete(key);
        } catch {
          this.temporary = true;
          fallback.set(key, null);
        }
      },
    };
  }

  function renderMissing(missing) {
    const list = document.getElementById("missing-resources");
    list.replaceChildren(...Array.from(missing, key => {
      const item = document.createElement("li");
      item.textContent = resources[key][0];
      return item;
    }));
  }

  function showFailure(missing) {
    // The normal theme setup runs only after a successful mount.
    const theme = storage().getItem("theme");
    const dark = theme === "dark" || (theme === null && window.matchMedia("(prefers-color-scheme: dark)").matches);
    document.documentElement.classList.toggle("dark", dark);

    renderMissing(missing);
    const list = document.getElementById("missing-resources");
    const copy = document.getElementById("copy-resources");
    const label = document.getElementById("copy-label");
    copy.hidden = missing.size === 0;
    let resetLabel;
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(Array.from(list.children, item => item.textContent).join("\n"));
      } catch {
        const range = document.createRange();
        range.selectNodeContents(list);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        if (!document.execCommand("copy")) return;
        selection.removeAllRanges();
      }
      clearTimeout(resetLabel);
      copy.classList.add("copied");
      label.textContent = "已复制";
      resetLabel = setTimeout(() => {
        copy.classList.remove("copied");
        label.textContent = "复制诊断信息";
      }, 2000);
    };
    document.getElementById("retry-startup").onclick = () => location.reload();
    document.getElementById("app").hidden = true;
    document.getElementById("startup-failure").hidden = false;
  }

  function mountQuiz(mount) {
    document.getElementById("startup-failure").hidden = true;
    document.getElementById("app").hidden = false;
    try {
      mount();
    } catch {
      // An application exception is not evidence that any file failed to load.
      return showFailure(new Set());
    }
    if (window.quizOffline && "serviceWorker" in navigator) {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    }
  }

  function canStart(missing) {
    return !missing.has("vue") && (!missing.has("maogai") || !missing.has("mayuan"));
  }

  function retryMissing(missing, mount) {
    let stopped = false;
    // One shared deadline starting when the failure screen becomes visible.
    const until = Date.now() + RETRY_WINDOW;
    const interval = setInterval(retry, RETRY_INTERVAL);
    const deadline = setTimeout(stop, RETRY_WINDOW);
    window.addEventListener("online", retry);

    function stop() {
      stopped = true;
      clearInterval(interval);
      clearTimeout(deadline);
      window.removeEventListener("online", retry);
    }

    function retry() {
      if (Date.now() >= until) return stop();
      for (const key of missing) {
        // A slow download keeps its place. Other resources can retry independently.
        if (loaded.has(key)) continue;
        const request = load(key, until);
        if (key !== "vue") banks[key] = request;
        request.then(ok => {
          if (stopped || !ok || Date.now() >= until) return;
          missing.delete(key);
          renderMissing(missing);
          if (!canStart(missing)) return;
          stop();
          mountQuiz(mount);
        });
      }
    }
  }

  const vue = load("vue");
  const banks = { maogai: load("maogai"), mayuan: load("mayuan") };
  const account = load("account");
  window.QuizBoot = {
    load, account, storage, banks,
    async start(mount) {
      const missing = new Set(["vue", ...Object.keys(banks)]);
      const available = (key, ok) => { if (ok) missing.delete(key); };
      const firstBank = Promise.any(Object.entries(banks).map(async ([key, request]) => {
        const ok = await request;
        available(key, ok);
        if (!ok) throw new Error(key);
      })).catch(() => {});
      await Promise.all([vue.then(ok => available("vue", ok)), firstBank, window.GuestUpgrade?.ready]);
      if (canStart(missing)) return mountQuiz(mount);
      showFailure(missing);
      retryMissing(missing, mount);
    },
  };
})();
