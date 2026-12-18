(() => {
  "use strict";
  const base = document.currentScript.src ? new URL("dist/", document.baseURI) : document.baseURI;
  const loaded = new Map();

  // Start another route only on error or after 2.5 s. A slow response can still win.
  function download(asset) {
    const urls = [new URL(asset.path, base).href, ...asset.mirrors];
    const controller = new AbortController();
    return new Promise((resolve, reject) => {
      let next = 0, pending = 0, stagger;
      const deadline = setTimeout(() => finish(null), 8000);

      function finish(bytes) {
        clearTimeout(stagger);
        clearTimeout(deadline);
        controller.abort();
        if (bytes) resolve(bytes);
        else reject(new Error("Resource unavailable"));
      }

      async function tryNext() {
        clearTimeout(stagger);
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

  async function loadOnce(key) {
    const asset = window.quizAssets[key];
    const bytes = await download(asset);
    // Only the validated winner executes, even if two responses arrive together.
    const tag = document.createElement(key === "guideStyle" ? "style" : "script");
    tag.textContent = new TextDecoder().decode(bytes);
    document.head.appendChild(tag);
    if (!resources[key][1]()) throw new Error("Resource unavailable");
  }

  function load(key) {
    if (!loaded.has(key)) {
      loaded.set(key, loadOnce(key).then(() => true, () => {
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
      getItem(key) {
        if (fallback.has(key)) return fallback.get(key);
        try { return window.localStorage.getItem(key); }
        catch { this.temporary = true; return null; }
      },
      setItem(key, value) {
        try {
          window.localStorage.setItem(key, value);
          fallback.delete(key);
        } catch {
          this.temporary = true;
          fallback.set(key, String(value));
        }
      },
      removeItem(key) {
        try {
          window.localStorage.removeItem(key);
          fallback.delete(key);
        } catch {
          this.temporary = true;
          fallback.set(key, null);
        }
      },
    };
  }

  function showFailure(missing) {
    const names = missing.map(key => resources[key][0]).join("\n");
    const list = document.getElementById("missing-resources");
    list.textContent = names;
    const copy = document.getElementById("copy-resources");
    copy.hidden = !names;
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(names);
        copy.textContent = "已复制";
      } catch {
        const range = document.createRange();
        range.selectNodeContents(list);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        document.execCommand("copy");
      }
    };
    document.getElementById("retry-startup").onclick = () => location.reload();
    document.getElementById("app").hidden = true;
    document.getElementById("startup-failure").hidden = false;
  }

  const core = ["vue", "maogai", "mayuan"];
  const ready = Promise.all(core.map(load));
  const account = load("account");
  window.QuizBoot = {
    load, account, storage,
    async start(mount) {
      const results = await ready;
      const missing = core.filter((_, i) => !results[i]);
      if (missing.length) return showFailure(missing);
      try {
        mount();
      } catch {
        // An application exception is not evidence that any file failed to load.
        showFailure([]);
      }
    },
  };
})();
