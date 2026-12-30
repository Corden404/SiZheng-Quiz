const test = require("node:test");
const assert = require("node:assert/strict");
const live = "https://scau-test.top";
const dev = "https://upgrade-dev.scau-test.top";
const box = "box=" + "a".repeat(64);
async function submit({ url = dev + "/handoff", method = "POST", body = box, site = "test",
  origin = dev.replace("https:", "http:"), type = "application/x-www-form-urlencoded" } = {}) {
  const worker = (await import("../worker.mjs")).default;
  const request = new Request(url, { method, body: method === "POST" ? body : undefined, headers: {
    origin, "content-type": type, "content-length": String(body.length)
  } });
  return worker.fetch(request, { ASSETS: { fetch: path => {
    assert.equal(path, new URL(url).origin + "/guest-receiver");
    return new Response('<html data-site="' + site + '"><script>const box="ENCRYPTED_BOX"</script>');
  } } });
}

test("only a single bounded form reaches the isolated, non-cacheable receiver", async () => {
  for (const options of [{}, { url: live + "/handoff", origin: "http://scau-test.top", site: "production" },
    { url: live + "/handoff", origin: "http://www.scau-test.top", site: "production" }]) {
    const response = await submit(options);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control"), /no-store/);
    assert.match(response.headers.get("content-security-policy"), /default-src 'none'/);
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.ok((await response.text()).includes(box.slice(4)));
  }
  assert.equal((await submit({ body: "box=" + "b".repeat(1_999_996) })).status, 200);
});

test("the receiver rejects mixed builds, other origins, query strings, oversized or non-opaque forms", async () => {
  for (const [options, status] of [
    [{ method: "GET" }, 405], [{ origin: "null" }, 403], [{ origin: "http://scau-test.top" }, 403],
    [{ url: live + "/handoff" }, 403], [{ site: "production" }, 503], [{ url: dev + "/handoff?k=x" }, 404],
    [{ type: "text/plain" }, 415], [{ body: box + ".second" }, 400], [{ body: box + '"></script>' }, 400],
    [{ body: "box=" + "a".repeat(1_999_997) }, 413]
  ]) {
    const response = await submit(options);
    assert.equal(response.status, status);
    assert.doesNotMatch(await response.text(), /a{64}/);
  }
});
