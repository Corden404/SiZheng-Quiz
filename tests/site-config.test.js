const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { siteConfig } = require("../scripts/site-config.js");

const source = fs.readFileSync("config.js", "utf8");
const main = siteConfig({ WORKERS_CI_BRANCH: "main" }, source);
const testSite = siteConfig({ WORKERS_CI_BRANCH: "codex/private-banks-archive" }, source);
const live = "https://scau-test.top";
const branch = "https://codex-private-banks-archive-maogai-quiz-tool.14w23y.workers.dev";
function at(script, origin) {
  const window = { location: { origin } };
  vm.runInNewContext(script, { window });
  return window.APP_CONFIG;
}

function openEntry(script, url, storage = {}, cookie = "") {
  const redirects = [];
  const location = new URL(url);
  location.replace = target => redirects.push(target);
  const window = { location, localStorage: storage, document: { cookie } };
  vm.runInNewContext(script, { window });
  return { config: window.APP_CONFIG, redirects };
}

test("fresh HTTP visits upgrade to the fixed HTTPS homepage without forwarding untrusted input", () => {
  for (const url of ["http://scau-test.top/?next=//example.org#access_token=example",
    "http://www.scau-test.top/index.html?code=example", "http://scau-test.top/#quiz"]) {
    const { config, redirects } = openEntry(main.script, url, { theme: "dark" });
    assert.deepEqual(redirects, [live + "/"]);
    assert.equal(config.environment, "guest");
    assert.equal(config.SUPABASE_KEY, undefined);
  }
});

test("HTTP visitors can keep local practice and explicitly open secure login", () => {
  for (const key of ["quiz_session_v1:guest:mayuan", "quiz_results_v1:guest",
    "maogai_progress_v1", "maogai_progress_v2:anonymous"]) {
    const storage = { [key]: "existing" };
    const { config, redirects } = openEntry(main.script, "http://scau-test.top/", storage);
    assert.deepEqual(redirects, []);
    assert.equal(config.secureLogin, live + "/?auth=login");
    assert.equal(config.SUPABASE_URL, undefined);
    assert.deepEqual(storage, { [key]: "existing" });
  }
  const blocked = new Proxy({}, { ownKeys() { throw Error("storage blocked"); } });
  assert.equal(openEntry(main.script, "http://scau-test.top/", blocked).config.secureLogin, live + "/?auth=login");
});

test("only the designated old homepage of each build can offer upgrades", () => {
  for (const [script, url] of [[testSite.script, "http://scau-test.top/"], [source, "http://scau-test.top/"],
    [main.script, "http://scau-test.top.example.org/"], [main.script, "http://scau-test.top/reset-password"],
    [main.script, live + "/"], [testSite.script, "http://localhost:8080/"], [testSite.script, branch]]) {
    const { config, redirects } = openEntry(script, url);
    assert.deepEqual(redirects, []);
    assert.equal(config.secureLogin, undefined);
  }
});

test("the isolated upgrade host cannot use production login or redirect a test visit into production", () => {
  const host = "upgrade-dev.scau-test.top";
  assert.deepEqual(openEntry(testSite.script, "http://" + host + "/").redirects, ["https://" + host + "/"]);
  assert.equal(at(testSite.script, "https://" + host).SUPABASE_URL, testSite.SUPABASE_URL);
  assert.equal(at(main.script, "https://" + host).environment, "guest");
  assert.deepEqual(openEntry(main.script, "http://" + host + "/").redirects, []);
  assert.deepEqual(openEntry(main.script, "http://scau-test.top/", { "sb-project-auth-token": "unused" }).redirects, [live + "/"]);
});

test("only an exact acknowledgement skips the upgrade prompt and the old copy is still accessible", () => {
  const id = "a".repeat(32);
  const storage = { "quiz_results_v1:guest": "old", getItem: key => key === "quiz_guest_upgrade" ? id : null };
  const open = (cookie, path = "") => openEntry(main.script, "http://scau-test.top/" + path, storage, cookie).redirects;
  assert.deepEqual(open(""), []);
  assert.deepEqual(open("quiz_upgrade_ack=" + id + "1"), []);
  assert.deepEqual(open("other=value; quiz_upgrade_ack=" + id), [live + "/"]);
  assert.deepEqual(open("quiz_upgrade_ack=" + id, "?previous"), []);
});

test("a cached HTTP page rechecks the receipt on return without clearing or forwarding anything", () => {
  const id = "a".repeat(32), events = {}, redirects = [];
  const location = new URL("http://scau-test.top/?source=wx#quiz");
  location.replace = target => redirects.push(target);
  const storage = { "quiz_results_v1:guest": "old", getItem: key => key === "quiz_guest_upgrade" ? id : null };
  const window = { location, localStorage: storage, document: { cookie: "" },
    addEventListener: (name, fn) => { events[name] = fn; } };
  vm.runInNewContext(main.script, { window });
  events.pageshow({ persisted: true });
  window.document.cookie = "quiz_upgrade_ack=" + id;
  events.pageshow({ persisted: false });
  assert.deepEqual(redirects, []);
  events.pageshow({ persisted: true });
  assert.deepEqual(redirects, [live + "/"]);
  assert.equal(storage["quiz_results_v1:guest"], "old");
});

test("only an explicit main build receives the production configuration", () => {
  assert.equal(main.environment, "production");
  assert.equal(testSite.environment, "test");
  for (const env of [{}, { WORKERS_CI_BRANCH: "other" }, { CF_PAGES_BRANCH: "main-copy" },
    { WORKERS_CI_BRANCH: "main", CF_PAGES_BRANCH: "preview" }]) {
    assert.equal(siteConfig(env, source).script, testSite.script);
  }
  for (const [site, other] of [[main, testSite], [testSite, main]]) {
    assert(!site.script.includes(other.SUPABASE_URL));
    assert(!site.script.includes(other.SUPABASE_KEY));
    assert(site.script.includes(site.SUPABASE_URL));
    assert(site.script.includes(site.SUPABASE_KEY));
  }
});

test("production email links use the primary site while test links stay on the test host", () => {
  for (const origin of [live, "https://www.scau-test.top", "https://maogai-quiz-tool.14w23y.workers.dev"]) {
    const config = at(main.script, origin);
    assert.equal(config.emailRedirectTo, live + "/");
    assert.equal(config.passwordRedirectTo, live + "/reset-password");
  }
  for (const origin of [branch, "http://localhost:8080"]) {
    const config = at(testSite.script, origin);
    assert.equal(config.emailRedirectTo, origin + "/");
    assert.equal(config.passwordRedirectTo, origin + "/reset-password");
    assert.equal(at(main.script, origin).emailRedirectTo, undefined);
    assert.equal(at(main.script, origin).passwordRedirectTo, undefined);
  }
});

test("build, host and public project must agree before enabling login and recovery", () => {
  assert.equal(at(main.script, live).SUPABASE_URL, main.SUPABASE_URL);
  for (const origin of [branch, "https://1234abcd-maogai-quiz-tool.14w23y.workers.dev",
    "http://localhost:8080", "http://127.0.0.1:8000"]) {
    assert.equal(at(testSite.script, origin).SUPABASE_URL, testSite.SUPABASE_URL);
    assert.equal(at(main.script, origin).environment, "guest");
  }
  for (const origin of [live, "https://www.scau-test.top", "https://maogai-quiz-tool.14w23y.workers.dev"]) {
    assert.equal(at(testSite.script, origin).environment, "guest");
  }
  for (const origin of ["http://scau-test.top", live + ".example.org", branch + ".example.org"]) {
    for (const script of [testSite.script, main.script, source]) {
      const config = at(script, origin);
      assert.equal(config.environment, "guest");
      assert.equal(config.SUPABASE_KEY, undefined);
      assert.equal(config.SUPABASE_URL, undefined);
    }
  }
  assert.equal(at(source, branch).environment, "guest");
});
