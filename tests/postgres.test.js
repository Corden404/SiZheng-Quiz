// Run the real migrations in an ephemeral PostgreSQL engine. No cloud credentials.
const { PGlite } = require("@electric-sql/pglite");
const fs = require("node:fs");
const test = require("node:test");

test("database contracts on a fresh Supabase-shaped database", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role authenticated;
    create role anon;
    create role service_role;
    create schema auth;
    create schema storage;
    create table storage.buckets (id text primary key, name text, public boolean);
    create table storage.objects (bucket_id text, name text, metadata jsonb);
    create table auth.users (
      id uuid primary key, email text, created_at timestamptz, updated_at timestamptz,
      last_sign_in_at timestamptz, email_confirmed_at timestamptz, confirmation_sent_at timestamptz, phone text
    );
    create table auth.sessions (user_id uuid, updated_at timestamptz);
    create function auth.jwt() returns jsonb language sql as $$
      select nullif(current_setting('request.jwt.claims',true),'')::jsonb
    $$;
    create function auth.uid() returns uuid language sql as $$
      select (nullif(current_setting('request.jwt.claims', true),'')::jsonb->>'sub')::uuid
    $$;
    grant usage on schema auth to authenticated, anon;
  `);
  const files = (dir) => fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files("supabase/migrations")) {
    await db.exec(fs.readFileSync("supabase/migrations/" + file, "utf8"));
  }
  for (const file of files("tests")) {
    if (!file.startsWith("database-") || /legacy-fixture|precutover/.test(file)) continue;
    await t.test(file, async () => {
      try {
        await db.exec(fs.readFileSync("tests/" + file, "utf8"));
      } catch (err) {
        await db.exec("rollback");
        throw err;
      }
    });
  }
});
