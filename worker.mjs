// Only /handoff needs a Worker. Never persist a request, a key or a response.
const headers = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
};
const fail = status => new Response(`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <script>history.replaceState(null,"","/");</script>
  <p>升级未完成，原有记录已保留。请返回上一页重试，或先保存学习记录。</p>
  <button onclick="history.back()">返回上一页</button></html>`, { status, headers });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/handoff") return env.ASSETS.fetch(request);
    const production = url.origin === "https://scau-test.top";
    if ((!production && url.origin !== "https://upgrade-dev.scau-test.top") || url.search) return fail(404);
    if (request.method !== "POST") return fail(405);
    const from = request.headers.get("origin");
    if (from !== url.origin.replace("https:", "http:") &&
        !(production && from === "http://www.scau-test.top")) return fail(403);
    const size = Number(request.headers.get("content-length"));
    if (!(size >= 68 && size <= 2_000_000)) return fail(413);
    if (request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded") return fail(415);
    try {
      const body = await request.text();
      if (body.length !== size || !/^box=[A-Za-z0-9_-]+$/.test(body)) return fail(400);
      const page = await env.ASSETS.fetch(url.origin + "/guest-receiver");
      if (!page.ok) return fail(503);
      const template = await page.text();
      const marker = 'data-site="' + (production ? "production" : "test") + '"';
      if (!template.includes(marker) || !template.includes("ENCRYPTED_BOX")) return fail(503);
      return new Response(template.replace("ENCRYPTED_BOX", body.slice(4)), { headers });
    } catch {
      return fail(503);
    }
  }
};
