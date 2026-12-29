import { createClient } from "npm:@supabase/supabase-js@2.120.1";
import { getBlocks, putBlocks, seal, unseal } from "./codec.mjs";
import { healthReport } from "./health.mjs";

const secret = (key: string) => Deno.env.get(key) || "";
const admin = createClient(secret("SUPABASE_URL"), secret("SUPABASE_SERVICE_ROLE_KEY"), {
  auth: { persistSession: false, autoRefreshToken: false },
});
const live = admin.storage.from("quiz-private");
const backup = admin.storage.from("quiz-backup");
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, x-client-info, content-type",
  "Cache-Control": "private, no-store",
};
function response(status: number) {
  return new Response(null, { status, headers: cors });
}
async function rpc(name: string, args: Record<string, unknown>) {
  const { error, data } = await admin.rpc(name, args);
  if (error) throw error;
  return data;
}
async function cold(id: string, method: string, part?: number, body?: string, shard = 0) {
  const base = secret("COLD_URL");
  if (!base.startsWith("https://") || !secret("ARCHIVE_TOKEN")) throw Error("Missing archive binding");
  const res = await fetch(base + "/v1/" + id + (part === undefined ? "" : "/" + part + "?shard=" + shard), {
    method,
    headers: { Authorization: "Bearer " + secret("ARCHIVE_TOKEN") },
    body,
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw Error("Cold storage unavailable");
  return res.text();
}
async function download(bucket: typeof live, path: string) {
  const { data, error } = await bucket.download(path);
  if (error) throw error;
  return new Uint8Array(await data.arrayBuffer());
}
async function upload(bucket: typeof live, path: string, data: Uint8Array) {
  const { error } = await bucket.upload(path, data, {
    contentType: "application/octet-stream",
    upsert: false,
  });
  if (error) throw error;
}
const cleanup = (op: string, values: string[] = []) =>
  rpc("quiz_archive_cleanup", { p_op: op, p_values: values });
async function monitor() {
  try {
    const report = healthReport(await rpc("quiz_archive_health", {}));
    if (report.warnings.length) console.warn(JSON.stringify(report));
    else console.info(JSON.stringify(report));
  } catch {
    // Monitoring can't stop a return or prevent an expired file from being removed.
    console.warn("quiz_archive_health unavailable");
  }
}
async function sweep() {
  const { files, archives } = await cleanup("list");
  if (files?.length) {
    const { error } = await live.remove(files);
    if (error) throw error;
    await cleanup("files", files);
  }
  for (const id of archives || []) {
    await cold(id, "DELETE");
    const { error } = await backup.remove([id]);
    if (error) throw error;
    await cleanup("archives", [id]);
  }
}

async function work(owner: string | null) {
  const mode = secret("ARCHIVE_MODE");
  const job = await rpc("claim_quiz_archive", {
    p_owner: owner,
    p_archive: mode === "active" || mode === "verify",
  });
  if (!job) return;
  const finish = (action: string, data: unknown = {}) =>
    rpc("finish_quiz_archive", {
      p_owner: job.owner,
      p_id: job.id,
      p_lease: job.lease,
      p_action: action,
      p_data: data,
    });
  try {
    const keys = JSON.parse(secret("ARCHIVE_KEYS"));
    const loadCold = () =>
      getBlocks(job.info, (part: number) => cold(job.id, "GET", part, undefined, job.info.shard));
    if (job.state === "archiving") {
      const files = [];
      for (const b of job.doc.banks) files.push(await download(live, job.owner + "/" + b.file_id));
      const archive = await seal(job, files, keys, secret("ARCHIVE_KEY_VERSION"));
      job.info = { ...archive.info, shard: Number(secret("WRITE_SHARD") || 0) };
      await putBlocks(
        archive,
        (part: number, data: string) => cold(job.id, "PUT", part, data, job.info.shard),
      );
      await unseal(job, await loadCold(), keys);
      await upload(backup, job.id, archive.bytes);
      await unseal(job, await download(backup, job.id), keys);
      // Explicit opt-in. Verification mode never removes the original rows or files.
      await finish(mode === "active" ? "archive" : "verify", job.info);
    } else {
      let restored;
      try {
        restored = await unseal(job, await loadCold(), keys);
      } catch {
        console.warn("Using verified archive backup");
        restored = await unseal(job, await download(backup, job.id), keys);
      }
      const { doc, files } = restored;
      const paths = files.map(() => job.owner + "/" + crypto.randomUUID());
      if (paths.length) await cleanup("stage", paths);
      for (const [i, file] of files.entries()) {
        doc.banks[i].file_id = paths[i].split("/")[1];
        await upload(live, paths[i], file);
        const verify = await download(live, paths[i]);
        if (file.length !== verify.length || file.some((v: number, j: number) => v !== verify[j])) {
          throw Error("File verification failed");
        }
      }
      await finish("restore", doc);
    }
  } catch {
    await finish("retry").catch(() => {});
    throw Error("Archive processing failed, retained source");
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return response(204);
  if (req.method !== "POST") return response(405);
  const cron = secret("CRON_TOKEN");
  const scheduled = cron && req.headers.get("x-quiz-cron") === cron;
  let owner: string | null = null;
  if (!scheduled) {
    const jwt = req.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
    if (!jwt) return response(401);
    const { data, error } = await admin.auth.getUser(jwt);
    if (error || !data.user) return response(401);
    owner = data.user.id;
  }
  try {
    if (scheduled) {
      // Cleanup failure must not block returns.
      const results = await Promise.allSettled([
        sweep(), work(null), new Date().getUTCMinutes() % 5 === 0 ? monitor() : undefined,
      ]);
      if (results.some((r) => r.status === "rejected")) return response(503);
    } else await work(owner);
    return response(204);
  } catch {
    return response(503);
  }
});
