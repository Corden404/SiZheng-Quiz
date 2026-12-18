(() => {
  "use strict";

  // This static app uses Supabase's implicit recovery flow. Keep it isolated
  // from the quiz session, even if a different account is signed in there.
  function takeRecoveryToken() {
    const params = new URLSearchParams(location.hash.slice(1));
    history.replaceState(null, "", location.pathname);
    if (params.get("type") !== "recovery" || params.has("error") || params.has("error_code")) return null;
    return params.get("access_token");
  }

  let token = takeRecoveryToken();
  const { SUPABASE_URL, SUPABASE_KEY } = window.APP_CONFIG || {};
  const byId = (id) => document.getElementById(id);
  const form = byId("password-form");
  const password = byId("password");
  const confirm = byId("confirm");
  const submit = form.querySelector("button");
  const retry = byId("retry");
  const next = byId("next");

  // A second email opened in this tab may change only the fragment.
  // Discard the old form before accepting a different account's link.
  window.addEventListener("hashchange", () => {
    token = null;
    form.hidden = true;
    form.reset();
    location.reload();
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) location.reload();
  });

  function describe(title, message) {
    byId("title").textContent = title;
    byId("message").textContent = message;
  }

  function invalidate() {
    token = null;
    form.reset();
    form.hidden = true;
    next.hidden = false;
    describe("重置链接已失效", "链接可能已过期、已使用或不完整。请重新申请，并打开最新一封邮件里的链接。");
  }

  // Use the Auth API with the link's access token only. Never persist it or
  // exchange a refresh token, and never use an existing browser session.
  async function authRequest(method, path, body) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(`${SUPABASE_URL}/auth/v1/${path}`, {
        method,
        headers: {
          apikey: SUPABASE_KEY,
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: body && JSON.stringify(body),
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        keepalive: method === "POST",
        signal: controller.signal,
      });
      if (!response.ok) {
        const { error_code, code } = await response.json().catch(() => ({}));
        throw Object.assign(new Error("Auth request failed"), {
          status: response.status, code: error_code || code,
        });
      }
      if (method !== "POST") return await response.json();
    } finally {
      clearTimeout(timeout);
    }
  }

  async function verify() {
    retry.hidden = true;
    if (!token) return invalidate();
    if (!SUPABASE_URL || !SUPABASE_KEY) {
      describe("无法连接到账号服务", "请稍后重新打开邮件中的链接。");
      return;
    }
    describe("正在验证重置链接", "请稍候…");
    try {
      const user = await authRequest("GET", "user");
      if (!user?.id || !user.email) return invalidate();
      describe("设置新密码", `当前账号为 ${user.email}`);
      form.hidden = false;
    } catch (error) {
      if (error.status === 401 || error.status === 403) return invalidate();
      describe("暂时无法验证链接", "请检查网络连接后重试。");
      retry.hidden = false;
    }
  }

  retry.addEventListener("click", verify);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (form.hidden || submit.disabled || !token) return;
    const errorText = byId("error");
    if (password.value.length < 6) {
      errorText.textContent = "新密码至少需要 6 位。";
      password.focus();
      return;
    }
    if (password.value !== confirm.value) {
      errorText.textContent = "两次输入的密码不一致，请重新确认。";
      confirm.focus();
      return;
    }
    errorText.textContent = "";
    submit.disabled = password.disabled = confirm.disabled = true;
    submit.textContent = "正在修改…";
    try {
      const user = await authRequest("PUT", "user", { password: password.value });
      if (!user?.id) throw new Error("Missing user");
      // Revocation is best-effort. A failed logout cannot undo the update.
      authRequest("POST", "logout?scope=local").catch(() => {});
      token = null;
      form.reset();
      form.hidden = true;
      describe("密码已重置", "请使用新密码登录，原有的刷题进度已保留。");
      next.href = "/?auth=login";
      next.textContent = "返回登录";
      next.hidden = false;
    } catch (error) {
      if (error.code === "same_password") {
        errorText.textContent = "新密码不能与原密码相同。";
      } else if (error.code === "weak_password") {
        errorText.textContent = "密码强度不足，请使用更长的密码并组合字母、数字和符号。";
      } else if (error.status === 401 || error.status === 403) {
        invalidate();
      } else if (error.status === 429) {
        errorText.textContent = "操作过于频繁，请稍后重试。";
      } else {
        errorText.textContent = "暂时无法确认修改结果，请检查网络或尝试用新密码登录。";
      }
    } finally {
      submit.disabled = password.disabled = confirm.disabled = false;
      submit.textContent = "确认修改密码";
    }
  });

  verify();
})();
