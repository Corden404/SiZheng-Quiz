const test = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { randomBytes, createHash } = require("node:crypto");
const fs = require("node:fs");

test("health alerts use only aggregate counts and warn before admission limits", async () => {
  const { healthReport } = await import("../supabase/functions/quiz-archive/health.mjs");
  const metrics = {
    database_bytes: 399999999, storage_bytes: 799999999, cold_payload_estimate_bytes: 349999999,
    restoring: 9, overdue_jobs: 0, overdue_cleanup: 0, missing_backups: 0,
  };
  assert.deepEqual(healthReport(metrics).warnings, []);
  for (const name of Object.keys(metrics)) {
    const report = healthReport({ ...metrics, [name]: metrics[name] + 1, owner: "private" });
    assert.deepEqual(report.warnings, [name]);
    assert.ok(!("owner" in report.metrics));
  }
  assert.throws(() => healthReport({}));
});

test("10 MB incompressible archive: D1 transport, owner binding, corruption and cleanup", async () => {
  const { default: worker } = await import("../archive/worker.mjs");
  const { seal, unseal, putBlocks, getBlocks } = await import(
    "../supabase/functions/quiz-archive/codec.mjs"
  );
  const db = new DatabaseSync(":memory:");
  db.exec(fs.readFileSync("archive/schema.sql", "utf8"));
  const env = {
    ARCHIVE_TOKEN: "test",
    COLD: {
      prepare(sql) {
        const statement = db.prepare(sql);
        return {
          bind: (...args) => ({
            first: (k) => statement.get(...args)?.[k] ?? null,
            run: () => statement.run(...args),
          }),
        };
      },
    },
  };
  const owner = crypto.randomUUID(), id = crypto.randomUUID();
  const file = randomBytes(10000000);
  const keys = { v1: randomBytes(32).toString("base64") };
  const job = {
    owner,
    id,
    doc: {
      v: 1,
      owner,
      banks: [{
        user_id: owner,
        bytes: file.length,
        hash: createHash("sha384").update(file).digest("base64"),
      }],
      notes: "私有记录",
    },
  };
  const archive = await seal(job, [file], keys, "v1");
  job.info = archive.info;
  const request = (part, method, body, token = "test") =>
    worker.fetch(
      new Request("https://cold.test/v1/" + id + (part == null ? "" : "/" + part), {
        method,
        body,
        headers: {
          Authorization: "Bearer " + token,
          ...(body ? { "Content-Length": String(body.length) } : {}),
        },
      }),
      env,
    );
  assert.equal((await request(0, "GET", null, "bad")).status, 403);
  await putBlocks(archive, async (i, data) => assert.equal((await request(i, "PUT", data)).status, 201));
  const read = () => getBlocks(job.info, async (i) => (await request(i, "GET")).text());
  const result = await unseal(job, await read(), keys);
  assert.deepEqual(result.doc, job.doc);
  assert.equal(Buffer.compare(result.files[0], file), 0);
  await assert.rejects(() => unseal({ ...job, owner: crypto.randomUUID() }, archive.bytes, keys));
  db.exec("update archive_blocks set payload='AAAA' where part=1");
  await assert.rejects(read);
  assert.deepEqual((await unseal(job, archive.bytes, keys)).doc, job.doc);
  assert.equal((await request(null, "DELETE")).status, 204);
  assert.equal((await request(1, "GET")).status, 404);
  db.close();
});
