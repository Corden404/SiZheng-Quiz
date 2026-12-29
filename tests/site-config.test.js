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
