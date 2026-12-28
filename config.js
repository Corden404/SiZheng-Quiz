// The build embeds exactly one project. Unbuilt sources are guest-only.
(() => {
  const site = /* build:site */ null;
  const production = [
    "https://scau-test.top",
    "https://www.scau-test.top",
    "https://maogai-quiz-tool.14w23y.workers.dev",
  ];
  const preview = /^https:\/\/[a-z0-9-]+-maogai-quiz-tool\.14w23y\.workers\.dev$/;
  const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
  const origin = window.location.origin;
  const allow = site?.environment === "production"
    ? production.includes(origin)
    : site?.environment === "test" && (preview.test(origin) || local.test(origin));
  window.APP_CONFIG = Object.freeze(allow ? site : { environment: "guest" });
})();