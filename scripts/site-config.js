// These are publishable browser keys only. No API secrets belong in the site build.
const production = {
  environment: "production",
  SUPABASE_URL: "https://kgaoioulvbkhnvoihlhn.supabase.co",
  SUPABASE_KEY: "sb_publishable_iCCU7nVxCQOGYLGteRPZLw_oFZy3qMv",
};
const preview = {
  environment: "test",
  SUPABASE_URL: "https://bvdkhujmtxmosjlxkple.supabase.co",
  SUPABASE_KEY: "sb_publishable_d3AgPuunyEeZFev7ucEqXQ_11iFXF3A",
};

function siteConfig(env, template) {
  if (production.SUPABASE_URL === preview.SUPABASE_URL ||
      production.SUPABASE_KEY === preview.SUPABASE_KEY) throw Error("Test and production must be separate");
  const branches = [env.WORKERS_CI_BRANCH, env.CF_PAGES_BRANCH].filter(Boolean);
  // Local builds and unrecognized branches never receive production credentials.
  const site = branches.length && branches.every(branch => branch === "main") ? production : preview;
  if (!/^sb_publishable_[\w-]+$/.test(site.SUPABASE_KEY) ||
      !/^https:\/\/[a-z0-9]{20}\.supabase\.co$/.test(site.SUPABASE_URL)) {
    throw Error("Invalid public project configuration");
  }
  const marker = "/* build:site */ null";
  if (!template.includes(marker)) throw Error("Missing site configuration marker");
  return { ...site, script: template.replace(marker, JSON.stringify(site)) };
}

module.exports = { siteConfig };
