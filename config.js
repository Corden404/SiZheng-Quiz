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
  const allow = site?.environment === "production"
    ? production.includes(origin)
    : site?.environment === "test" && (preview.test(origin) || local.test(origin));
  // Only the primary site is registered for production email callbacks.
  const emailOrigin = site?.environment === "production" ? primary : origin;
  window.APP_CONFIG = Object.freeze(allow ? {
    ...site,
    emailRedirectTo: emailOrigin + "/",
    passwordRedirectTo: emailOrigin + "/reset-password",
  } : { environment: "guest" });
})();
