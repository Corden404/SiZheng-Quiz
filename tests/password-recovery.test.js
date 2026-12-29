const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const vm = require("node:vm");

const home = fs.readFileSync("index.html", "utf8");
const script = fs.readFileSync("src/reset-password.js", "utf8");

function authDialog(resetPasswordForEmail) {
  const ref = value => ({ value });
  const ctx = {
    authMode: ref("login"), authForm: ref({ email: "me@example.org", password: "old" }),
    authError: ref(""), authLoading: ref(false), recoverySeconds: ref(0), recoverySent: ref(false),
    supabaseClient: { auth: { resetPasswordForEmail } }, URL,
    window: {
      location: { origin: "https://maogai-quiz-tool.14w23y.workers.dev" },
      APP_CONFIG: {
        emailRedirectTo: "https://scau-test.top/",
        passwordRedirectTo: "https://scau-test.top/reset-password",
      },
    },
    Date: { now: () => ctx.now }, now: 0, setTimeout, clearTimeout,
    setInterval(fn) { ctx.tick = fn; }, clearInterval() {}, recoveryTimer: null,
  };
  const code = home.slice(home.indexOf("const switchAuthMode ="), home.indexOf("const logout ="));
  vm.runInNewContext(code + "\nswitchAuthMode('forgot'); this.submit = handleAuth;", ctx);
  return ctx;
}

test("request only uses the email, targets the deployed recovery route and prevents duplicate sends", async () => {
  const calls = [];
  const dialog = authDialog(async (email, options) => {
    calls.push([email, options.redirectTo]);
    return { error: null };
  });
  assert.equal(dialog.authForm.value.password, "");
  await Promise.all([dialog.submit(), dialog.submit()]);
  assert.deepEqual(calls, [["me@example.org", "https://scau-test.top/reset-password"]]);
  assert.equal(dialog.recoverySent.value, true);
  assert.equal(dialog.recoverySeconds.value, 60);
  await dialog.submit();
  assert.equal(calls.length, 1);
  dialog.now = 61000;
  dialog.tick();
  await dialog.submit();
  assert.equal(calls.length, 2);
});

test("registration uses only password signup and schedules an in-app notice for the new session", async () => {
  const dialog = authDialog();
  dialog.authMode.value = "register";
  dialog.authForm.value.password = "example-123";
  dialog.signupOwner = { value: null };
  dialog.showAuth = { value: true };
  const requests = [];
  dialog.supabaseClient.auth.signUp = async (body) => {
    assert.equal(body.options.emailRedirectTo, "https://scau-test.top/");
    requests.push(body.email);
    return { data: { session: { user: { id: "new" } } } };
  };
  await dialog.submit();
  assert.deepEqual(requests, ["me@example.org"]);
  assert.equal(dialog.signupOwner.value, "new");
  assert.equal(dialog.showAuth.value, false);
  assert.equal(dialog.authForm.value.password, "");
  assert.equal(dialog.authError.value, "");
  assert.doesNotMatch(home, /^\s*(?:window\.)?alert\(/m);
});

test("unknown email is indistinguishable from success, rate limits and network errors are recoverable", async () => {
  const unknown = authDialog(async () => ({ error: { code: "user_not_found" } }));
  await unknown.submit();
  assert.equal(unknown.recoverySent.value, true);
  assert.equal(unknown.authError.value, "");
  const limited = authDialog(async () => ({ error: { status: 429 } }));
  await limited.submit();
  assert.match(limited.authError.value, /频繁/);
  assert.equal(limited.recoverySeconds.value, 60);
  const offline = authDialog(async () => { throw new Error("network"); });
  await offline.submit();
  assert.match(offline.authError.value, /网络/);
  assert.equal(offline.authLoading.value, false);
  assert.equal(offline.recoverySent.value, false);
});

const recovery = "#type=recovery&access_token=test-token&refresh_token=unused";
const user = { id: "test-id", email: "me@example.org" };

async function resetPage(hash, responses) {
  const calls = [];
  const elements = {};
  for (const id of ["password-form", "password", "confirm", "button", "error", "retry", "next", "title", "message"]) {
    elements[id] = {
      hidden: true, value: "", focus() {},
      addEventListener(event, fn) { this[event] = fn; },
    };
  }
  const form = elements["password-form"];
  form.querySelector = () => elements.button;
  form.reset = () => { elements.password.value = elements.confirm.value = ""; };
  const ctx = {
    AbortController, setTimeout, clearTimeout, URLSearchParams,
    location: { hash, pathname: "/reset-password", reload() { ctx.reloaded = true; } },
    history: { replaceState(_, __, url) { calls.push(url); } },
    window: {
      APP_CONFIG: { SUPABASE_URL: "https://example.supabase.co", SUPABASE_KEY: "public" },
      addEventListener(event, fn) { this[event] = fn; },
    },
    document: { getElementById: id => elements[id] },
    async fetch(url, options) {
      calls.push({ url, ...options });
      const reply = responses.shift();
      if (reply instanceof Error) throw reply;
      return Response.json(reply.body, { status: reply.status || 200 });
    },
  };
  vm.runInNewContext(script, ctx);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.shift(), "/reset-password", "URL must be scrubbed before network access");
  const submit = (first, second = first) => {
    elements.password.value = first;
    elements.confirm.value = second;
    return form.submit({ preventDefault() {} });
  };
  return { calls, elements, form, submit, ctx };
}

test("missing, wrong and expired links never expose a form or use a stored session", async () => {
  for (const hash of ["", "#type=signup&access_token=x", "#type=recovery", "#error=access_denied", recovery + "&error_code=otp_expired"]) {
    const page = await resetPage(hash, []);
    await page.submit("example");
    assert.equal(page.form.hidden, true);
    assert.equal(page.calls.length, 0);
    assert.equal(page.elements.next.hidden, false);
  }
  const denied = await resetPage(recovery, [{ status: 401, body: {} }]);
  assert.equal(denied.form.hidden, true);
  assert.match(denied.elements.title.textContent, /失效/);
});

test("verification can be retried, invalid passwords stay local, and only the recovery session is used", async () => {
  const { calls, elements, submit, form } = await resetPage(recovery, [
    new Error("offline"), { body: user }, { status: 422, body: { error_code: "same_password" } },
    { body: user }, { body: {} },
  ]);
  assert.equal(elements.retry.hidden, false);
  await elements.retry.click();
  assert.equal(form.hidden, false);
  assert.match(elements.message.textContent, /me@example.org/);
  await submit("short");
  assert.match(elements.error.textContent, /6/);
  await submit("example", "different");
  assert.match(elements.error.textContent, /不一致/);
  assert.equal(calls.length, 2);
  await submit("example");
  assert.match(elements.error.textContent, /原密码/);
  await Promise.all([submit("different"), submit("different")]);
  assert.deepEqual(calls.map(r => r.method), ["GET", "GET", "PUT", "PUT", "POST"]);
  for (const call of calls) {
    assert.equal(call.headers.Authorization, "Bearer test-token");
    assert.equal(call.headers.apikey, "public");
    assert.equal(call.credentials, "omit");
  }
  assert.deepEqual(JSON.parse(calls[3].body), { password: "different" });
  assert.equal(calls[3].url, "https://example.supabase.co/auth/v1/user");
  assert.match(calls[4].url, /logout\?scope=local$/);
  assert.equal(form.hidden, true);
  assert.equal(elements.password.value, "");
  assert.equal(elements.next.href, "/?auth=login");
});

test("an expired session during password submission clears inputs and offers another email", async () => {
  const page = await resetPage(recovery, [{ body: user }, { status: 403, body: {} }]);
  await page.submit("example");
  assert.equal(page.form.hidden, true);
  assert.equal(page.elements.password.value, "");
  assert.match(page.elements.title.textContent, /失效/);
  assert.equal(page.calls.length, 2);
});

test("a second link in the same tab cannot submit the previous account's form", async () => {
  const page = await resetPage(recovery, [{ body: user }]);
  page.elements.password.value = "not-submitted";
  page.ctx.window.hashchange();
  assert.equal(page.ctx.reloaded, true);
  assert.equal(page.form.hidden, true);
  assert.equal(page.elements.password.value, "");
  await page.submit("example");
  assert.equal(page.calls.length, 1);
});
