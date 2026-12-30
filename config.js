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
  const target = site?.environment === "production" ? primary : "https://upgrade-dev.scau-test.top";
  const oldEntry = site && (origin === target.replace("https:", "http:") ||
    (site.environment === "production" && origin === "http://www.scau-test.top")) &&
    ["/", "/index.html"].includes(window.location.pathname);
  const secureLogin = target + "/?auth=login";
  if (oldEntry) {
    let hasRecords = true;
    try {
      hasRecords = Object.keys(window.localStorage).some(key => [
        "maogai_progress_v1", "maogai_progress_v2:anonymous", "quiz_results_v1:guest",
        "quiz_session_v1:guest:mayuan", "quiz_session_v1:guest:maogai"
      ].includes(key));
    } catch {
      // If storage is unavailable, leave the choice to the visitor.
    }
    // Never copy arbitrary URL parameters, tokens or fragments from HTTP.
    const confirmed = () => {
      if (window.location.search === "?previous") return false;
      try {
        const id = window.localStorage.getItem("quiz_guest_upgrade");
        return /^[a-f0-9]{32}$/.test(id) && window.document.cookie.split(/;\s*/).includes("quiz_upgrade_ack=" + id);
      } catch { return false; }
    };
    if (!hasRecords || confirmed()) {
      window.location.replace(target + "/");
    } else {
      // WeChat can restore the old document without running its scripts again.
      window.addEventListener?.("pageshow", event => {
        if (event.persisted && confirmed()) window.location.replace(target + "/");
      });
    }
  }
  const allow = site?.environment === "production"
    ? production.includes(origin)
    : site?.environment === "test" && (preview.test(origin) || local.test(origin) || origin === target);
  // Only the primary site is registered for production email callbacks.
  const emailOrigin = site?.environment === "production" ? primary : origin;
  window.APP_CONFIG = Object.freeze(allow ? {
    ...site,
    emailRedirectTo: emailOrigin + "/",
    passwordRedirectTo: emailOrigin + "/reset-password",
  } : oldEntry ? { environment: "guest", secureLogin } : { environment: "guest" });
})();
