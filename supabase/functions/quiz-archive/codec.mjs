const CHUNK = 128 * 1024;
const text = new TextEncoder();
function requireValid(ok) {
  if (!ok) throw Error("Archive integrity check failed");
}
function base64(bytes) {
  if (bytes.toBase64) return bytes.toBase64();
  let s = "";
  for (let i = 0; i < bytes.length; i += 16384) s += String.fromCharCode(...bytes.subarray(i, i + 16384));
  return btoa(s);
}
function unbase64(s) {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(s);
  const str = atob(s);
  const bytes = new Uint8Array(str.length);
  for (let i = 0; i < str.length; ++i) bytes[i] = str.charCodeAt(i);
  return bytes;
}
const digest = async (bytes, algorithm = "SHA-256") =>
  base64(new Uint8Array(await crypto.subtle.digest(algorithm, bytes)));
const transform = async (data, stream) =>
  new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(stream)).arrayBuffer());
const keyFor = (secrets, id) => {
  requireValid(Object.hasOwn(secrets, id));
  const key = unbase64(secrets[id]);
  requireValid(key.length === 32);
  return crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt", "decrypt"]);
};
const aad = (job, version) => text.encode(["quiz-v1", job.owner, job.id, version].join(":"));

// Bind the database payload and ordered binary files to the same owner & generation.
// Never archive credentials, public posts, or auth records.
export async function seal(job, files, secrets, version) {
  const header = text.encode(JSON.stringify(job.doc));
  requireValid(job.doc.banks.length === files.length && job.doc.owner === job.owner);
  for (const [i, file] of files.entries()) {
    const b = job.doc.banks[i];
    requireValid(file.length === b.bytes && await digest(file, "SHA-384") === b.hash);
  }
  const prefix = new Uint8Array(4);
  new DataView(prefix.buffer).setUint32(0, header.length);
  const packed = await transform(new Blob([prefix, header, ...files]), new CompressionStream("gzip"));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad(job, version) },
    await keyFor(secrets, version),
    packed,
  );
  const bytes = new Uint8Array(12 + encrypted.byteLength);
  bytes.set(iv);
  bytes.set(new Uint8Array(encrypted), 12);
  const blocks = Math.ceil(bytes.length / CHUNK);
  requireValid(blocks <= 512);
  return { bytes, info: { blocks, digest: await digest(bytes), key: version } };
}
export async function unseal(job, bytes, secrets) {
  requireValid(await digest(bytes) === job.info.digest);
  const data = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: aad(job, job.info.key) },
    await keyFor(secrets, job.info.key),
    bytes.slice(12),
  );
  const raw = await transform(data, new DecompressionStream("gzip"));
  let at = 4 + new DataView(raw.buffer).getUint32(0);
  const doc = JSON.parse(new TextDecoder().decode(raw.subarray(4, at)));
  requireValid(doc.v === 1 && doc.owner === job.owner && doc.banks.length <= 10);
  const files = [];
  for (const bank of doc.banks) {
    const file = raw.subarray(at, at + bank.bytes);
    at += bank.bytes;
    requireValid(bank.user_id === job.owner && await digest(file, "SHA-384") === bank.hash);
    files.push(file);
  }
  requireValid(raw.length === at);
  return { doc, files };
}

// Limit parallelism on large image banks. A missing or corrupt block fails the
// whole generation, never a partial restore.
async function parts(count, callback) {
  requireValid(count > 0 && count <= 512);
  const items = [];
  for (let start = 0; start < count; start += 4) {
    const indexes = Array.from({ length: Math.min(count - start, 4) }, (_, i) => i + start);
    items.push(...await Promise.all(indexes.map(callback)));
  }
  return items;
}
export async function putBlocks(archive, put) {
  await parts(
    archive.info.blocks,
    (i) => put(i, base64(archive.bytes.subarray(i * CHUNK, (i + 1) * CHUNK))),
  );
}
export async function getBlocks(info, get) {
  const blocks = await parts(info.blocks, async (i) => unbase64(await get(i)));
  const bytes = new Uint8Array(await new Blob(blocks).arrayBuffer());
  requireValid(await digest(bytes) === info.digest);
  return bytes;
}
