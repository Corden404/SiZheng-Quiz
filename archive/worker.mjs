// No Supabase credentials or decryption keys here. The service protocol only
// accepts authenticated ciphertext blocks under a random generation identifier.
function reply(status, body = null) {
  return new Response(body, {
    status,
    headers: { "Cache-Control": "no-store", "Content-Type": "text/plain" },
  });
}
export default {
  async fetch(request, env) {
    if (!env.ARCHIVE_TOKEN || request.headers.get("Authorization") !== "Bearer " + env.ARCHIVE_TOKEN) {
      return reply(403);
    }
    const { pathname, searchParams } = new URL(request.url);
    const match = /^\/v1\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(?:\/(\d{1,3}))?$/.exec(pathname);
    if (!match) return reply(404);
    const [, id, part] = match;
    if (request.method === "DELETE" && part === undefined) {
      // Retired or interrupted generations may predate the current write shard.
      if (!env.COLD) return reply(503);
      for (let i = 0; i < 10; i++) {
        const db = env[i === 0 ? "COLD" : "COLD" + i];
        if (db) await db.prepare("delete from archive_blocks where generation=?").bind(id).run();
      }
      return reply(204);
    }
    if (part === undefined || Number(part) >= 512) return reply(400);
    const shard = searchParams.get("shard") || "0";
    if (!/^[0-9]$/.test(shard)) return reply(400);
    const db = env[shard === "0" ? "COLD" : "COLD" + shard];
    if (!db) return reply(503);
    if (request.method === "PUT") {
      const length = Number(request.headers.get("Content-Length"));
      if (!length || length > 180000) return reply(413);
      const payload = await request.text();
      if (!/^[a-zA-Z0-9+/=]+$/.test(payload)) return reply(400);
      await db.prepare("insert into archive_blocks (generation,part,payload) values(?,?,?)")
        .bind(id, Number(part), payload).run();
      return reply(201);
    }
    if (request.method === "GET") {
      const payload = await db.prepare("select payload from archive_blocks where generation=? and part=?")
        .bind(id, Number(part)).first("payload");
      return payload === null ? reply(404) : reply(200, payload);
    }
    return reply(405);
  },
  async scheduled(_event, env) {
    if (!env.CRON_TOKEN || !env.QUIZ_ARCHIVE_URL) throw Error("Missing scheduler configuration");
    const response = await fetch(env.QUIZ_ARCHIVE_URL, {
      method: "POST",
      redirect: "error",
      headers: { "x-quiz-cron": env.CRON_TOKEN },
    });
    if (!response.ok) throw Error("Archive task failed: " + response.status);
  },
};
