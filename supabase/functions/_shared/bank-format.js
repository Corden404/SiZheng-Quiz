// Same portable format and validation in the importer and the authenticated Edge Function.
(function (root) {
  "use strict";
  const LIMIT = 10_000_000, COUNT = 2000, BOOKS = 10;
  const slots = ["题干", ..."ABCDEF", "解析"];
  const header = [
    "题号",
    "章节",
    "题型",
    ...slots.slice(0, -1),
    "答案",
    "解析",
    ...slots.map((s) => s + "图"),
    ...slots.map((s) => s + "图说明"),
  ];
  const encoder = new TextEncoder();
  const decode = (bytes) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  function check(ok, message) {
    if (!ok) throw Error(message);
  }
  function quota(banks, size) {
    check(banks.length < BOOKS, "每人最多创建 10 个题库");
    check(size <= LIMIT, "单个题库不能超过 10 MB");
    const left = LIMIT - banks.reduce((sum, b) => sum + b.bytes, 0);
    check(size <= left, "所有私人题库合计不能超过 10 MB，超出 " + (size - left) + " 字节");
  }
  function csv(text) {
    const rows = [];
    let row = [], cell = "", quoted = false, closed = false;
    for (let i = 0; i <= text.length; i++) {
      const c = text[i] ?? "\n";
      if (quoted) {
        if (c !== '"') cell += c;
        else if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          quoted = false;
          closed = true;
        }
      } else if (c === "," || c === "\n" || c === "\r") {
        row.push(cell.trim());
        cell = "";
        closed = false;
        check(row.length <= 64, "CSV 列数过多");
        if (c !== ",") {
          if (row.some(Boolean)) rows.push(row);
          check(rows.length <= COUNT + 1, "每库最多 2000 题");
          row = [];
        }
      } else if (c === '"' && !cell && !closed) quoted = true;
      else {
        check(!closed && c !== '"', "CSV 引号格式错误");
        cell += c;
      }
    }
    check(!quoted, "CSV 引号未闭合");
    const fields = rows.shift() || [];
    check(
      fields.includes("题型") && fields.includes("题干") && fields.includes("答案") &&
        new Set(fields).size === fields.length && fields.every((f) => header.includes(f)),
      "请使用题型、题干、答案等标准列名",
    );
    return rows.map((values, i) => {
      check(values.length === fields.length, "第 " + (i + 2) + " 行列数不匹配");
      return Object.fromEntries(fields.map((f, j) => [f, values[j]]));
    });
  }

  function validatePath(path) {
    check(
      typeof path === "string" && /^media\/[^\\/:?#\x00-\x1f]{1,160}\.(svg|png|jpe?g|webp)$/i.test(path),
      "请使用 media/ 下的本地图片",
    );
  }
  // A deliberately small static SVG dialect. No entity references, stylesheets,
  // event attributes, foreign content, URL-valued paint, or document embedding.
  function svg(text) {
    check(text.length <= 1_000_000 && !/[&\0]|url\s*\(|\\|<!/i.test(text), "SVG 含不支持的内容");
    const tags = new Set(
      "svg title desc g path rect circle ellipse line polyline polygon text tspan".split(" "),
    );
    const attrs = new Set(
      ("xmlns viewBox width height x y dx dy x1 y1 x2 y2 cx cy r rx ry d points transform " +
        "fill fill-rule stroke stroke-width stroke-linecap stroke-linejoin stroke-dasharray stroke-opacity " +
        "opacity fill-opacity text-anchor font-family font-size font-weight dominant-baseline").split(" "),
    );
    let value = text.trim().replace(/^<\?xml [^<>?]*\?>\s*/, ""), count = 0;
    const stack = [];
    while (value) {
      const m = /^<(\/?)([a-z]+)([^<>]*?)(\/?)>/.exec(value);
      check(m && tags.has(m[2]) && ++count <= 12000, "SVG 元素无效或过于复杂");
      const [, end, name, body, empty] = m;
      if (end) check(!body.trim() && !empty && stack.pop() === name, "SVG 闭合错误");
      else {
        check((count === 1) === (name === "svg") && stack.length < 60, "SVG 结构无效");
        let tail = body;
        const seen = new Set();
        while (tail.trim()) {
          const a = /^\s+([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(tail);
          check(a && attrs.has(a[1]) && !seen.has(a[1]), "SVG 含不支持的属性");
          const v = a[2] ?? a[3];
          if (a[1] === "xmlns") check(v === "http://www.w3.org/2000/svg", "SVG 命名空间错误");
          else check(!/[:;@%]/.test(v.replace(/\d%/g, "")) && !/\/\*/.test(v), "SVG 属性值无效");
          seen.add(a[1]);
          tail = tail.slice(a[0].length);
        }
        if (name === "svg") check(seen.has("xmlns"), "SVG 缺少 xmlns");
        if (!empty) stack.push(name);
      }
      value = value.slice(m[0].length).replace(/^[^<]*/, "");
      check(stack.length || !value, "SVG 只能有一个根元素");
    }
    check(count && !stack.length, "SVG 不完整");
  }
  // Bound decoded image allocation before handing the file to a browser decoder.
  function dimensions(bytes, kind) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    const big = (i) => view.getUint16(i), little = (i) => view.getUint16(i, true);
    if (kind === "png") return [view.getUint32(16), view.getUint32(20)];
    if (kind === "webp") {
      const tag = String.fromCharCode(...bytes.subarray(12, 16));
      if (tag === "VP8X" && !(bytes[20] & 2)) {
        return [1 + little(24) + bytes[26] * 65536, 1 + little(27) + bytes[29] * 65536];
      }
      if (tag === "VP8 ") return [little(26) & 16383, little(28) & 16383];
      if (tag === "VP8L") {
        const bits = view.getUint32(21, true);
        return [1 + (bits & 16383), 1 + ((bits >> 14) & 16383)];
      }
    }
    if (kind === "jpeg") {
      let i = 2;
      while (i + 9 <= bytes.length && bytes[i] === 255) {
        if (bytes[i + 1] === 255) {
          i++;
          continue;
        }
        if ([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207].includes(bytes[i + 1])) {
          return [big(i + 7), big(i + 5)];
        }
        if (bytes[i + 1] === 218 || big(i + 2) < 2) break;
        i += 2 + big(i + 2);
      }
    }
    return [0, 0];
  }
  function mime(path, bytes) {
    validatePath(path);
    const at = (offset, text) => [...text].every((c, i) => bytes[i + offset] === c.charCodeAt(0));
    if (/\.svg$/i.test(path)) {
      svg(decode(bytes));
      return "image/svg+xml";
    }
    const raster = (kind) => {
      const [w, h] = dimensions(bytes, kind);
      check(
        w > 0 && h > 0 && w * h <= 16000000 && Math.max(w, h) <= 16384,
        "图片尺寸无效或超过 1600 万像素",
      );
      return "image/" + kind;
    };
    if (/\.png$/i.test(path) && at(0, "\x89PNG\r\n\x1a\n") && at(12, "IHDR")) return raster("png");
    if (/\.jpe?g$/i.test(path) && at(0, "\xff\xd8\xff")) return raster("jpeg");
    if (/\.webp$/i.test(path) && at(0, "RIFF") && at(8, "WEBP")) return raster("webp");
    throw Error("图片格式与扩展名不符");
  }
  function normalize(input) {
    check(Array.isArray(input) && input.length && input.length <= COUNT, "每库需有 1 至 2000 题");
    const ids = new Set();
    return input.map((item, i) => {
      const where = "第 " + (i + 1) + " 题：";
      check(item && typeof item === "object" && !Array.isArray(item), where + "题目格式错误");
      const str = (v, max = 32000) => {
        check(v == null || ["string", "number"].includes(typeof v), where + "字段格式错误");
        const text = String(v ?? "").trim();
        check(text.length <= max && !text.includes("\0"), where + "字段过长或含非法字符");
        return text;
      };
      const id = str(item.id ?? item.题号, 100) || String(i + 1);
      check(!ids.has(id), where + "题号重复");
      ids.add(id);
      const label = str(item.type ?? item.题型);
      const type =
        new Map([["单选", "单项选择题"], ["多选", "多项选择题"], ["判断", "判断题"], ["简答", "简答题"]])
          .get(label) || label;
      check(
        ["单项选择题", "多项选择题", "判断题", "简答题", "论述题", "材料分析题"].includes(type),
        where + "题型无效",
      );
      const media = {}, options = {};
      for (const slot of slots) {
        const ref = item.media?.[slot];
        const path = str(ref?.path ?? item[slot + "图"]);
        if (path) {
          validatePath(path);
          media[slot] = { path, alt: str(ref?.alt ?? item[slot + "图说明"], 300) || slot + "配图" };
        }
      }
      const question_content = str(item.question_content ?? item.题干);
      check(question_content || media.题干, where + "题干为空");
      let answer = str(item.answer ?? item.答案);
      check(answer, where + "缺少答案");
      for (const opt of "ABCDEF") {
        const value = str(item.options?.[opt] ?? item[opt]);
        if (value || media[opt]) options[opt] = value || "配图 " + opt;
      }
      const keys = Object.keys(options).join("");
      if (type.includes("选择")) {
        check(keys.length >= 2 && "ABCDEF".startsWith(keys), where + "请从 A 起连续填写至少两个选项");
        answer = answer.toUpperCase().replace(/[\s,，、]/g, "");
        check(
          (type === "单项选择题" ? answer.length === 1 : answer.length >= 2) &&
            new Set(answer).size === answer.length && [...answer].every((opt) => keys.includes(opt)),
          where + "答案和选项不匹配",
        );
        answer = [...answer].sort().join("");
      } else {
        check(!keys, where + "非选择题无需填写选项");
        if (type === "判断题") check(["正确", "错误"].includes(answer), where + "请填正确或错误");
      }
      return {
        id,
        chapter: str(item.chapter ?? item.章节, 120) || "未分章",
        type,
        question_content,
        options,
        answer,
        explanation: str(item.explanation ?? item.解析),
        media,
      };
    });
  }

  // A length-prefixed UTF-8 manifest followed by the referenced bytes. No base64 overhead.
  function pack(input, files) {
    const questions = normalize(input);
    const paths = new Set(), images = [];
    for (const [i, q] of questions.entries()) {
      for (const [slot, { path }] of Object.entries(q.media)) {
        if (paths.has(path)) continue;
        const data = files.get(path);
        check(data instanceof Uint8Array && data.length, "第 " + (i + 1) + " 题" + slot + "图缺少附件 " + path);
        images.push({ path, length: data.length, type: mime(path, data) });
        paths.add(path);
      }
    }
    check(files.size === images.length, "请移除未引用的附件");
    const json = encoder.encode(JSON.stringify({ v: 1, questions, images }));
    const size = 4 + json.length + images.reduce((n, m) => n + m.length, 0);
    quota([], size);
    const data = new Uint8Array(size);
    new DataView(data.buffer).setUint32(0, json.length);
    data.set(json, 4);
    let at = 4 + json.length;
    for (const m of images) {
      data.set(files.get(m.path), at);
      at += m.length;
    }
    return { data, questions, images, files };
  }
  function unpack(data) {
    check(data.length >= 4 && data.length <= LIMIT, "题库大小无效");
    let at = 4 + new DataView(data.buffer, data.byteOffset).getUint32(0);
    const manifest = JSON.parse(decode(data.subarray(4, at)));
    const files = new Map();
    check(manifest.v === 1 && Array.isArray(manifest.images), "不支持的题库版本");
    for (const { path, length } of manifest.images) {
      check(
        !files.has(path) && Number.isSafeInteger(length) && length > 0 && at + length <= data.length,
        "附件损坏",
      );
      files.set(path, data.subarray(at, at + length));
      at += length;
    }
    check(at === data.length, "题库数据不完整");
    return pack(manifest.questions, files);
  }
  root.BankFormat = {
    LIMIT,
    COUNT,
    BOOKS,
    slots,
    header,
    csv,
    decode,
    check,
    quota,
    normalize,
    pack,
    unpack,
    validatePath,
  };
  if (typeof module === "object") module.exports = root.BankFormat;
})(globalThis);
