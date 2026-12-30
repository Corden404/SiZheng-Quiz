// The build embeds exactly one project. Unbuilt sources are guest-only.
(() => {
  const site = /* build:site */ null;
  const primary = "https://scau-test.top";
  const production = [
    primary,
    "https://www.scau-test.top",
    "https://maogai-quiz-tool.14w23y.workers.dev",
  ];
  const preview = /^https:\/\/[a-z0-9-]+-maogai-quiz-tool\.14w23y\.workers\.dev$/;
  const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
  const origin = window.location.origin;
  // HTTP and HTTPS have separate browser storage. Keep existing practice
  // accessible on the old origin and only start authentication on HTTPS.
  const oldEntry = site?.environment === "production" &&
    (origin === "http://scau-test.top" || origin === "http://www.scau-test.top") &&
    ["/", "/index.html"].includes(window.location.pathname);
  const secureLogin = primary + "/?auth=login";
  if (oldEntry) {
    let hasRecords = true;
    try {
      hasRecords = Object.keys(window.localStorage).some(key =>
        /^(maogai_progress_|quiz_session_|quiz_results_|sb-)/.test(key));
    } catch {
      // If storage is unavailable, leave the choice to the visitor.
    }
    // Never copy arbitrary URL parameters, tokens or fragments from HTTP.
    let upgraded = false;
    try { upgraded = window.localStorage.getItem("quiz_guest_upgraded") === "1"; } catch {}
    if (!hasRecords || (upgraded && window.location.search !== "?previous")) {
      window.location.replace(primary + "/");
    }
  }
  const allow = site?.environment === "production"
    ? production.includes(origin)
    : site?.environment === "test" && (preview.test(origin) || local.test(origin));
  // Only the primary site is registered for production email callbacks.
  const emailOrigin = site?.environment === "production" ? primary : origin;
  window.APP_CONFIG = Object.freeze(allow ? {
    ...site,
    emailRedirectTo: emailOrigin + "/",
    passwordRedirectTo: emailOrigin + "/reset-password",
  } : oldEntry ? { environment: "guest", secureLogin } : { environment: "guest" });
})();
