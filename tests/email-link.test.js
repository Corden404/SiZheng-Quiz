const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const test = require("node:test");
const vm = require("node:vm");

const home = readFileSync("index.html", "utf8");
const start = home.indexOf("const localStorage = QuizBoot.storage()");
const startup = home.slice(start, home.indexOf("createApp({", start));

function boot(hash, setSession) {
  const location = new URL("https://quiz.example.test/?source=mail" + hash);
  const history = {
    state: { page: 1 },
    replaceState(state, _, url) {
      assert.equal(state, this.state);
      location.href = url;
    },
  };
  let load;
  const account = new Promise(resolve => { load = resolve; });
  const client = { auth: { setSession } };
  const window = {
    history, location,
    APP_CONFIG: { SUPABASE_URL: "https://auth.example.test", SUPABASE_KEY: "public" },
    supabase: { createClient(_, __, options) {
      assert.equal(options.auth.detectSessionInUrl, false);
      return client;
    } },
  };
  const state = vm.runInNewContext(startup + `
    ({ ready: accountReady, owner: () => emailReturnOwner, error: () => emailReturnError })
  `, { window, QuizBoot: { account, storage: () => ({}) }, URLSearchParams });
  return { ...state, location, load, client };
}

const link = "#access_token=demo-token&refresh_token=demo-refresh&expires_in=3600&type=magiclink";
test("email callback survives the quiz history reset and waits for Auth before opening an account", async () => {
  let accept;
  const session = new Promise(resolve => { accept = resolve; });
  const calls = [];
  const page = boot(link, tokens => { calls.push({ ...tokens }); return session; });
  assert.equal(page.location.href, "https://quiz.example.test/?source=mail");
  assert.equal(calls.length, 0);
  page.location.hash = "#quiz";
  page.load(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [{ access_token: "demo-token", refresh_token: "demo-refresh" }]);
  assert.equal(page.owner(), null);
  accept({ data: { session: { user: { id: "verified-owner" } } } });
  assert.equal(await page.ready, page.client);
  assert.equal(page.owner(), "verified-owner");
  assert.equal(page.error(), "");
});

test("invalid, expired and password recovery fragments never replace a saved login", async () => {
  for (const hash of ["#error=access_denied&error_code=otp_expired", "#type=signup", link + "&error=invalid",
    link.replace("magiclink", "recovery"), "#access_token=demo-token&type=email"]) {
    let calls = 0;
    const page = boot(hash, () => { calls++; });
    page.load(true);
    assert.equal(await page.ready, page.client);
    assert.equal(page.location.hash, "");
    assert.equal(calls, 0);
    assert.equal(page.owner(), null);
    assert.match(page.error(), /重新发送/);
  }
});

test("Auth rejection leaves normal login available without reporting success for the old session", async () => {
  for (const reject of [
    async () => ({ error: new Error("unauthorized"), data: { session: { user: { id: "old" } } } }),
    async () => { throw Error("network"); },
  ]) {
    const page = boot(link, reject);
    page.load(true);
    assert.equal(await page.ready, page.client);
    assert.equal(page.owner(), null);
    assert.match(page.error(), /重新发送/);
  }
  const quiz = boot("#quiz", null);
  quiz.load(true);
  assert.equal(await quiz.ready, quiz.client);
  assert.equal(quiz.location.hash, "#quiz");
  assert.equal(quiz.error(), "");
});
