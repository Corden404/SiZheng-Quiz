// Generate a self-contained entry page. Keep the sources usable with a local HTTP server.
const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { loadQuestionIds } = require("./generate-valid-question-sql.js");
const { devDependencies } = require("../package.json");
const { siteConfig } = require("./site-config.js");

const read = path => fs.readFileSync(path, "utf8").replace(/\r\n/g, "\n");
const write = (path, contents) => fs.writeFileSync("dist/" + path, contents);
fs.mkdirSync("dist/vendor", { recursive: true });
fs.mkdirSync("dist/src", { recursive: true });
const site = siteConfig(process.env, read("config.js"));
write("config.js", site.script);
write("bank-prompt.txt", require("../src/bank-prompt.js"));
write("reset-password.html", read("reset-password.html")
  .replace("https://*.supabase.co", site.SUPABASE_URL)
  .replace("/config.js", "/config.js?v=" + createHash("sha256").update(site.script).digest("hex").slice(0, 16)));
for (const path of ["icon.png", "privacy.html", "src/reset-password.js"]) {
  fs.copyFileSync(path, "dist/" + path);
}

function revision(path) {
  const sha = process.env.WORKERS_CI_COMMIT_SHA || process.env.CF_PAGES_COMMIT_SHA;
  if (/^[0-9a-f]{40}$/i.test(sha)) return sha;
  try {
    return execFileSync("git", ["log", "-1", "--format=%H", "--", path], { encoding: "utf8" }).trim() || "main";
  } catch {
    return "main"; // The content hash is always checked, including in archive builds.
  }
}

const assets = {};
function asset(key, path, data, mirrors) {
  const hash = createHash("sha384").update(data).digest("base64");
  write(path, data);
  assets[key] = { path: path + "?v=" + encodeURIComponent(hash.slice(0, 16)), hash, mirrors };
}

for (const [key, path] of [["maogai", "questions.js"], ["mayuan", "mayuan_questions.js"]]) {
  const mirror = "https://cdn.jsdelivr.net/gh/Corden404/SiZheng-Quiz@" + revision(path) + "/" + path;
  asset(key, path, read(path), [mirror]);
}

const notices = [];
for (const [key, pkg, file] of [
  ["vue", "vue", "vue.global.prod.js"],
  ["account", "@supabase/supabase-js", "umd/supabase.js"],
  ["guide", "driver.js", "driver.js.iife.js"],
  ["guideStyle", "driver.js", "driver.css"],
  ["pdf", "html2pdf.js", "html2pdf.bundle.min.js"],
]) {
  const dir = "node_modules/" + pkg + "/";
  const version = devDependencies[pkg];
  if (JSON.parse(read(dir + "package.json")).version !== version) throw Error("Version mismatch: " + pkg);
  const path = pkg + "@" + version + "/dist/" + file;
  const mirrors = ["https://cdn.jsdelivr.net/npm/", "https://unpkg.com/"].map(base => base + path);
  asset(key, "vendor/" + file.split("/").pop(), fs.readFileSync(dir + "dist/" + file), mirrors);
  if (key !== "guideStyle") notices.push(pkg + "@" + version, read(dir + (pkg === "driver.js" ? "license" : "LICENSE")));
}
notices.push("fflate@"+devDependencies.fflate, read("node_modules/fflate/LICENSE"));
notices.push("tweetnacl@" + devDependencies.tweetnacl, read("node_modules/tweetnacl/LICENSE"));
write("vendor/LICENSES.txt", notices.join("\n\n"));
fs.copyFileSync("node_modules/html2pdf.js/dist/html2pdf.bundle.min.js.LICENSE.txt", "dist/vendor/html2pdf.bundle.min.js.LICENSE.txt");
// Progress normalization needs both ID sets even if only one bank has loaded.
write("manifest.js", "window.quizQuestionIds = " + JSON.stringify(loadQuestionIds(".")) +
  ";\nwindow.quizAssets = " + JSON.stringify(assets) + ";");

// No external stylesheet, config or helper can block rendering the loading and retry UI.
const html = read("index.html")
  .replace("<head>", () => '<head>\n  <meta http-equiv="Content-Security-Policy" content="connect-src \'self\' ' +
    site.SUPABASE_URL + ' https://cdn.jsdelivr.net https://unpkg.com blob: data:">' +
    (site.environment === "test" ? '\n  <meta name="robots" content="noindex,nofollow">' : ""))
  .replace('<script src="./config.js"></script>', () => "<script>\n" + site.script + "\n</script>")
  .replace('<link rel="stylesheet" href="style.css">', () => "<style>" + read("style.css") + "</style>")
  .replace(/<script src="((?:\.\/)?(?:src\/[\w-]+|node_modules\/(?:fflate\/umd\/index|tweetnacl\/nacl-fast\.min)|supabase\/functions\/_shared\/bank-format|dist\/manifest)\.js)(?:\?[^"]*)?"><\/script>/g,
    (_, path) => "<script>\n" + read(path).replace(/<\/script/gi, "<\\/script") + "\n</script>");
if (/<script src=|rel="stylesheet"/.test(html)) throw Error("Unexpected blocking dependency in homepage");
const revisionId = createHash("sha256").update(html).digest("hex").slice(0, 24);
const paths = Object.values(assets).map(asset => asset.path);
write("index.html", html.replace("</head>", '<script>window.quizOffline = "' + revisionId + '";</script>\n</head>'));
// The POST response runs only the local restore code, before any account or analytics script.
const receiver = ["dist/manifest.js", "node_modules/fflate/umd/index.js", "node_modules/tweetnacl/nacl-fast.min.js",
  "src/quiz-session.js", "src/study-records.js", "src/user-data-security.js", "src/guest-upgrade.js"];
write("guest-receiver.html", read("src/guest-receiver.html")
  .replace("BUILD_ENV", site.environment)
  .replace("/* restore */", () => receiver.map(path => read(path).replace(/<\/script/gi, "<\\/script")).join("\n;\n")));
write("sw.js", "const revision = " + JSON.stringify(revisionId) + ";\n" +
  "const paths = " + JSON.stringify(paths) + ";\n" + read("src/offline-worker.js"));
