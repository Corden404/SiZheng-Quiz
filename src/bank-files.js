(function (root) {
  const F = root.BankFormat;
  const { check } = F;
  function jsonQuestions(text) {
    const source = text.trim();
    // Accept a single Markdown fence from a chat reply. Never evaluate code or guess missing data.
    const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(source);
    let rows;
    try {
      rows = JSON.parse(fence ? fence[1] : source);
    } catch {
      throw Error("JSON 格式有误。请检查内容是否完整，只保留从 [ 到 ] 的题目数组。");
    }
    check(Array.isArray(rows), "JSON 最外层应为题目数组 [ … ]，请去掉外层对象或说明文字。");
    return rows;
  }
  async function read(list, zip = root.fflate) {
    const entries = new Map(), names = new Set();
    let total = 0;
    function add(name, bytes) {
      check(!names.has(name), "重复的文件名");
      names.add(name);
      check(names.size <= 4000 && (total += bytes.length) <= F.LIMIT, "导入文件合计不能超过 10 MB");
      if (!/^[^\\/]+\.(csv|json)$/i.test(name)) F.validatePath(name);
      entries.set(name, bytes);
    }
    check(
      list.length && list.reduce((n, f) => n + f.size, 0) <= F.LIMIT + 500000,
      "请选择不超过 10 MB 的题库",
    );
    for (const file of list) {
      const data = new Uint8Array(await file.arrayBuffer());
      if (!/\.zip$/i.test(file.name)) {
        add(/\.(csv|json)$/i.test(file.name) ? file.name : "media/" + file.name, data);
        continue;
      }
      check(list.length === 1, "每次请选择一个 ZIP");
      const archive = new zip.Unzip((entry) => {
        if (entry.name === "media/") return;
        check(entry.originalSize == null || entry.originalSize <= F.LIMIT - total, "附件解压后过大");
        const parts = [];
        let size = 0;
        entry.ondata = (error, chunk, end) => {
          if (error) throw error;
          size += chunk.length;
          check(total + size <= F.LIMIT, "解压后不能超过 10 MB");
          parts.push(chunk);
          if (end) {
            const bytes = new Uint8Array(size);
            let pos = 0;
            for (const part of parts) {
              bytes.set(part, pos);
              pos += part.length;
            }
            add(entry.name, bytes);
          }
        };
        entry.start();
      });
      archive.register(zip.UnzipInflate);
      for (let i = 0; i < data.length; i += 4096) {
        archive.push(data.subarray(i, i + 4096), i + 4096 >= data.length);
      }
    }
    const sheets = [...entries.keys()].filter((p) => /\.(csv|json)$/i.test(p));
    check(sheets.length === 1, "请选择一份 CSV 或 JSON 题表");
    const name = sheets[0], text = F.decode(entries.get(name));
    entries.delete(name);
    const book = F.pack(/\.json$/i.test(name) ? jsonQuestions(text) : F.csv(text), entries);
    // Decode before displaying. Never place imported markup in the application DOM.
    if (root.createImageBitmap) {
      for (const img of book.images) {
        if (img.type === "image/svg+xml") continue;
        const bitmap = await createImageBitmap(new Blob([entries.get(img.path)], { type: img.type }));
        const pixels = bitmap.width * bitmap.height;
        bitmap.close();
        check(pixels <= 16000000, "图片超过 1600 万像素");
      }
    }
    return book;
  }
  function download(file, name) {
    const a = document.createElement("a");
    a.download = name;
    a.href = URL.createObjectURL(file);
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }
  function template(format) {
    if (format === "prompt") {
      download(new Blob([root.BankPrompt], { type: "text/plain;charset=utf-8" }), "题库转换提示词.txt");
      return;
    }
    const row = [
      "q1",
      "第一章",
      "单选",
      "一周有几天？",
      "五天",
      "六天",
      "七天",
      "八天",
      "",
      "",
      "C",
      "一周有七天",
    ];
    if (format === "json") {
      const example = Object.fromEntries(row.map((value, i) => [F.header[i], value]));
      download(
        new Blob([JSON.stringify(F.normalize([example]), null, 2)], { type: "application/json" }),
        "私人题库模板.json",
      );
      return;
    }
    download(
      new Blob(["\ufeff", F.header.join(","), "\r\n", F.header.map((_, i) => row[i] || "").join(",")], {
        type: "text/csv;charset=utf-8",
      }),
      "私人题库模板.csv",
    );
  }
  function archive(book, zip = root.fflate) {
    // Keep the exported sheet within the original manifest's uncompressed size.
    const files = { "questions.json": new TextEncoder().encode(JSON.stringify(book.questions)) };
    for (const [path, bytes] of book.files) files[path] = bytes;
    return zip.zipSync(files, { level: 1 });
  }
  function save(book, name) {
    download(
      new Blob([archive(book)], { type: "application/zip" }),
      name + ".zip",
    );
  }
  function view(book, id) {
    const urls = new Map();
    const questions = book.questions.map((q, i) => {
      const images = {};
      for (const [slot, image] of Object.entries(q.media)) {
        if (!urls.has(image.path)) {
          const source = book.images.find((v) => v.path === image.path);
          urls.set(
            image.path,
            URL.createObjectURL(new Blob([book.files.get(image.path)], { type: source.type })),
          );
        }
        images[slot] = { src: urls.get(image.path), alt: image.alt };
      }
      return { ...q, id: id + ":" + (i + 1), images };
    });
    return { questions, close: () => urls.forEach((url) => URL.revokeObjectURL(url)) };
  }
  root.BankFiles = { read, save, view, template, archive };
  if (typeof module === "object") module.exports = root.BankFiles;
})(globalThis);
