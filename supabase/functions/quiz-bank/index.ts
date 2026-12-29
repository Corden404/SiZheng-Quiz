import { createClient } from "npm:@supabase/supabase-js@2.120.1";
import "../_shared/bank-format.js";

const url = Deno.env.get("SUPABASE_URL")!;
const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const store = admin.storage.from("quiz-private");
const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, x-client-info, content-type, x-quiz-owner",
  "Cache-Control": "private, no-store",
};
const reply = (status: number, message: string) => Response.json({ message }, { status, headers });
type BankFormat = { unpack(data: Uint8Array): { data: Uint8Array<ArrayBuffer>; questions: unknown[] } };
const format = (globalThis as typeof globalThis & { BankFormat: BankFormat }).BankFormat;

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response(null, { headers });
  if (request.method !== "POST") return reply(405, "请求方式无效");
  const jwt = request.headers.get("Authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  if (!jwt) return reply(401, "请登录后再试");
  const { data: { user }, error } = await admin.auth.getUser(jwt);
  if (error || !user) return reply(401, "登录已失效");
  const owner = user.id;
  if (request.headers.get("x-quiz-owner") !== owner) return reply(409, "登录账号已变更");
  const manage = async (action: string, id: string, meta: Record<string, unknown> = {}) => {
    const { data, error } = await admin.rpc("manage_private_bank", {
      p_owner: owner,
      p_action: action,
      p_id: id,
      p_meta: meta,
    });
    if (error) throw error;
    return data;
  };
  try {
    const size = Number(request.headers.get("content-length"));
    if (size > 10_010_000) return reply(413, "单个题库不能超过 10 MB");
    const buffer = await request.arrayBuffer();
    if (buffer.byteLength > 10_010_000) return reply(413, "题库过大");
    // Upload envelope = two-byte title length, UTF-8 title, canonical bank.
    if (request.headers.get("content-type")?.startsWith("application/octet-stream")) {
      const end = 2 + new DataView(buffer).getUint16(0);
      const title = new TextDecoder("utf-8", { fatal: true }).decode(buffer.slice(2, end)).trim();
      if (!title || title.length > 80) return reply(400, "题库名称须为 1 至 80 个字符");
      let book;
      try {
        book = format.unpack(new Uint8Array(buffer, end));
      } catch {
        return reply(400, "题库或附件格式有误");
      }
      const id = "b" + crypto.randomUUID().replaceAll("-", "");
      const hash = btoa(
        String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-384", book.data))),
      );
      const { file } = await manage("reserve", id, {
        title,
        hash,
        bytes: book.data.length,
        count: book.questions.length,
      });
      try {
        const { error } = await store.upload(owner + "/" + file, book.data, {
          contentType: "application/octet-stream",
        });
        if (error) throw error;
        await manage("publish", id);
      } catch (err) {
        // Abort only a pending reservation. A lost publish response must not remove a live object.
        await manage("abort", id).catch(() => {});
        throw err;
      }
      return Response.json({ id }, { headers });
    }
    const { action, id, title } = JSON.parse(new TextDecoder().decode(buffer));
    if (!["read", "rename", "delete"].includes(action) || !/^b[0-9a-f]{32}$/.test(id)) {
      return reply(400, "操作无效");
    }
    const { file } = await manage(
      action,
      id,
      action === "rename" ? { title: String(title ?? "").trim() } : {},
    );
    if (action === "read") {
      const { data, error } = await store.download(owner + "/" + file);
      if (error) throw error;
      return new Response(data, { headers: { ...headers, "Content-Type": "application/octet-stream" } });
    }
    if (action === "delete") await store.remove([owner + "/" + file]);
    return reply(200, "完成");
  } catch (err) {
    const dbError = err as { code?: string; message?: string };
    if (dbError.message === "Bank email verification required") {
      return reply(403, "请先验证当前邮箱，再上传私人题库。");
    }
    if (dbError.message === "Site storage busy") return reply(503, "站点存储接近上限，已暂停新增导入");
    if (dbError.code === "23505") return reply(409, "同一份题库已导入或正在上传");
    if (dbError.message === "Bank quota exceeded") return reply(409, "题库数量或总容量已达上限");
    return reply(400, "无法完成操作，请刷新题库列表后重试");
  }
});
