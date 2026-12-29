# 私人题库与 90 天归档部署指南

在独立测试项目按下列顺序部署。静态网站使用仓库根目录的部署配置，归档 Worker 在本目录单独部署。环境之间使用不同项目、D1 库、Worker 名称、令牌和密钥。无需 Azure 服务器。

## 数据流与容量

- 浏览器先调用 `prepare_account`，再开始同步。私人题库由 `quiz-bank` 校验身份、媒体和配额，存入 Supabase 的 `quiz-private` 私有桶。每次打开或导出按整库下载，单库上限 10,000,000 字节。
- Worker 每分钟调用一次 `quiz-archive`，每次优先处理一位待恢复用户，没有待恢复任务时再检查归档条件，同时回收过期文件。连续 2,160 小时没有有效活动且近期未登录的账号才可归档。归档期间有新活动会取消切换。
- Supabase Edge Function 将私人题库、练习记录、笔记和同步凭据压缩，用 AES-256-GCM 加密并绑定到账号与本次归档 ID。密文按 128 KiB 分块写入 D1，每批最多并发 4 块，同时在 Supabase 私有桶 `quiz-backup` 保留加密副本。D1 和备份都通过完整回读、解密与校验后，才允许切换并清理原数据。登录信息、公开笔记、收藏和全网统计留在 Supabase。
- 用户回来时，客户端可以直接唤起本人的恢复任务。D1 不可用时自动尝试加密备份。恢复完成前禁止写入学习记录。失败会重试，过期任务不能提交，恢复成功后旧归档延迟至少 10 分钟清理。
- **归档主要释放 PostgreSQL 热数据占用。** 备份占用同一个 Supabase 项目的 Storage，图片压缩后仍可能接近原大小。它不重复计入用户的题库额度。全站文件加预留量预计超过 900 MB 时暂停新导入，文件占用超过 940 MB 时暂停新归档。两者是应用设置，不能代替平台用量监控。D1 使用 Base64 文本保存密文，另有编码和索引开销。

## 1. Supabase

在仓库根目录运行本地检查，建议使用 Node.js 24。测试使用临时 PostgreSQL 和 SQLite，无需线上访问权限。

```powershell
npm ci
npm test
npm run build
```

先备份目标数据库，在 Supabase CLI 中连接测试项目，检查已有迁移历史。对已更新到 `20261219020222` 的站点，依次应用 `20261228130000_private_quiz_banks.sql`、`20261228130100_archive_lifecycle.sql`、`20261229043545_archive_health.sql`、`20261229044922_bank_email_access.sql` 和 `20261229174609_bound_archive_batches.sql`。部署批次限制前关闭新归档，确认没有进行中的归档任务。全新项目需要完整迁移。两个私有桶均由迁移创建，如有同名桶先核对用途。

```powershell
supabase link --project-ref <测试项目引用>
supabase migration list
supabase db push --dry-run
```

确认项目及待执行迁移后，在同一环境下执行以下命令。

```powershell
supabase db push
supabase functions deploy quiz-bank
supabase functions deploy quiz-archive
```

已有的 `delete-account` 保持原配置。全新站点还需部署该函数。两个新函数在 `supabase/config.toml` 中关闭网关 JWT 校验，函数内部使用 Auth 的 `getUser` 校验用户。只有定时入口接受独立调度令牌。不要将服务角色密钥写入前端或 Worker。

### 注册与上传权限

先应用邮箱权限迁移并部署 `quiz-bank`，确认未验证账号上传返回 403，然后再在对应项目的 Authentication → Sign In / Providers 关闭 Confirm email。已发出并完成注册确认的旧账号会保留上传权限。尚未完成旧版注册的账号可能仍需使用之前的邮件确认一次。

保持手机登录关闭，使用带 `{{ .ConfirmationURL }}` 的 Magic Link 邮件模板。将站点首页和 `/reset-password` 加入对应项目的回跳白名单。面向普通用户发信前需配置 [自定义 SMTP](https://supabase.com/docs/guides/auth/auth-smtp)。内置服务仅供项目团队测试。

关闭注册确认会自动填充 `email_confirmed_at`。上传授权单独记录在私有表中，邮箱变更会清除授权。仅在邮箱与当前账号一致、无手机号且 Supabase 签发的会话包含最近的邮箱登录凭据时授予权限。前端通过 `prepare_account` 取得 `bank_email_verified`，不接受用户自行填写的验证标记。新增手机登录或调整 Auth 令牌时，先复核此判定。验证收信时，请使用未注册过的邮箱检查基本练习、发信、链接回跳、刷新上传及重新登录。

## 2. Cloudflare Worker 与 D1

使用有权创建 D1 和部署 Worker 的 Cloudflare 账号。在仓库根目录进入本目录，首次配置时执行以下命令。

```powershell
Set-Location archive
npx wrangler login
npx wrangler d1 create sizheng-cold
Copy-Item wrangler.example.toml wrangler.toml
```

在本地 `archive/wrangler.toml` 填入返回的 `database_id`，保持首个绑定名为 `COLD`，把 `QUIZ_ARCHIVE_URL` 改为对应项目的 `https://<项目引用>.supabase.co/functions/v1/quiz-archive`。下列命令使用示例库名，修改库名后请同步替换。

```powershell
npx wrangler d1 execute sizheng-cold --remote --file=./schema.sql
npx wrangler deploy
npx wrangler secret put ARCHIVE_TOKEN
npx wrangler secret put CRON_TOKEN
Set-Location ..
```

分别录入两个不同的随机令牌。Worker 部署后至双方密钥配置完成前，定时任务可能报错。记录 Worker 的 HTTPS 地址。

## 3. 服务端密钥

在 Supabase 项目的 Edge Function Secrets 中设置下表各项。也可在仓库根目录用 `supabase secrets set --env-file supabase/.env.archive` 载入本机配置。不要提交配置文件、记录明文密钥或在聊天中发送密钥。

| 名称 | Supabase 端设置 |
| --- | --- |
| `ARCHIVE_TOKEN` | 与 Worker 的同名令牌一致，用于读写 D1 密文 |
| `CRON_TOKEN` | 与 Worker 的同名令牌一致，只用于定时调度 |
| `COLD_URL` | Worker 的 HTTPS 地址，末尾不带斜杠 |
| `ARCHIVE_KEYS` | JSON 对象，例如 `{"v1":"<32 个随机字节的 Base64 编码>"}`，仅放在 Supabase 和受保护的密钥备份中 |
| `ARCHIVE_KEY_VERSION` | 初始填 `v1`，必须对应密钥表中已有的名称 |
| `WRITE_SHARD` | 初始填 `0`，写入首个 D1 数据库 |
| `ARCHIVE_MODE` | 初始填 `off`，测试时切到 `verify`，确认可恢复后再显式启用 `active` |

请独立生成并妥善保管两枚令牌和一把加密密钥。轮换时先向密钥表添加新版本，再切换写入版本。**丢失旧密钥会导致相应 D1 归档和 Storage 备份同时无法恢复。**

## 4. 发布与验证

在 `scripts/site-config.js` 配置两个独立 Supabase 项目的地址和可公开的发布密钥，并在 `config.js` 核对站点域名和预览域名。执行 `npm run build`，仅发布 `dist/`。构建过程中会为首页和重置密码页写入同一个项目地址，并限制浏览器可连接的后端。

- Cloudflare 的 `WORKERS_CI_BRANCH` 或 `CF_PAGES_BRANCH` 明确为 `main` 且没有冲突时，才构建正式版。正式版仅在列出的正式域名启用账号。
- 其他分支和默认本地构建使用测试项目，测试版仅在指定的 Workers 预览域名和本机地址启用账号。访问未经构建的源码或域名不匹配时只能使用访客模式。
- 测试项目的 Auth 站点地址和注册、重置密码回调应指向预览站。只允许受控的预览域名，不要把预览域名加入正式项目的回调列表。测试使用独立的账号与密码，不导入真实用户资料。
- 归档 Worker、D1、令牌和密钥按环境独立设置。设置前核对目标项目引用。没有配置测试归档服务时保持测试项目的归档关闭。

确保登录、粘贴题库、图文题库导入、跨设备续练和删除正常。用第二个账号验证列表、文件和学习记录隔离。

| 模式 | 行为 |
| --- | --- |
| `off` 或未设置 | 暂停新归档。已发出的任务仍可能完成，自动恢复和后台清理继续运行 |
| `verify` | 对达到 90 天条件的账号执行实际复制和双份回读校验，保留原始数据。成功后临时副本排队清理，同一账号一天后才再次参与 |
| `active` | 校验和最后一次活跃检查全部成功后，正式切换到冷数据并清理原记录 |

### 限量运行和异常暂停

新归档需要同时满足环境开关与数据库批次授权。迁移后默认没有开放批次。检查目标项目与模式，等待 `ARCHIVE_MODE=verify` 生效后，由数据库管理员在 SQL 编辑器中执行一次以下示例。最后一个参数为 `true` 时优先选择历史答题上报条数多的账号，默认为按最早活动时间排序。每次领取都重新判断 90 天条件。

```sql
select private_security.start_archive_batch('verify', 10, true);
```

每批允许 1 至 10 次领取，有效期 30 分钟。定时和手动触发共享配额，同一时间最多一个新归档在执行。恢复优先，不占配额。检查进度时单独运行下面的查询，避免再次发起批次。

```sql
select mode, max_jobs, claimed, completed, flight is not null as busy, started_at, stopped
from private_security.archive_batch;
```

- `limit` 表示已达上限，`empty` 表示本次没有可领取账号。不会自动续批。若需要正式迁移，须单独批准后将环境开关与批次模式均设为 `active`。两者不一致会阻止切换。
- 归档或恢复报告失败、归档租约超时、用户回访取消、批次过期或触发下方健康阈值时暂停。每次领取与最终切换前都会检查健康状态。归档进程中断时，下次调度在租约过期后释放该代任务并安排回收。监控日志与操作状态应一起检查，网络中断可能延迟状态更新。
- 需要立即阻止本批继续提交时，执行 `update private_security.archive_batch set stopped='manual' where singleton and stopped is null;`，然后将环境开关调回 `off`。观察到 `busy=false` 后再处理异常。已完成的迁移不会自动回滚，恢复和清理仍然运行。排除问题后只能显式开启新批次。

请在隔离环境用符合条件的测试账号验证完整往返。先用 `verify` 检查定时任务成功且原数据完整，再用 `active` 验证归档、回访、断网重试、D1 故障下的备份恢复及注销清理。不要修改真实用户的活跃时间。测试应包含接近 10 MB 的图文题库和 2,000 题的完整续练记录。关注 Edge Function 的耗时、内存、调用量、文件流量与 D1 的读写量和总容量。

### 监控容量与积压

定时任务在 UTC 分钟数为 5 的倍数时采集一次汇总。可在 Supabase 的 `quiz-archive` 函数日志搜索 `quiz_archive_health`，关注警告级别的记录。监控异常会记录 `unavailable`，归档、恢复和清理仍可继续。日志不包含账号、文件名或密钥。需要外部通知时，另行配置告警接收端。

| 指标 | 触发警告的条件 |
| --- | --- |
| PostgreSQL、Storage | 数据库达到 400 MB 或文件达到 800 MB |
| 冷数据估算 | 按加密副本大小估算的 Base64 载荷合计达到 350 MB |
| 等待恢复 | 同时达到 10 个账号 |
| 任务积压 | 有归档或恢复任务逾期 5 分钟，或清理任务逾期 10 分钟 |
| 备份缺失 | 任一归档中已切换到冷存储的账号缺少备用对象 |

冷数据估算包含等待清理的备份，不含索引、空闲页及部分写入。请在 Cloudflare 控制台逐库核对实际容量。发现缺失备份时先暂停新归档，保留 D1 中的对应版本。日志长时间没有新记录时检查定时任务。运维人员也可在 SQL 编辑器直接查看汇总。

```sql
select public.quiz_archive_health();
select state, count(*) from private_security.lifecycle group by state;
select count(*) as pending_files from private_security.file_cleanup;
select count(*) as pending_archives from private_security.archive_cleanup;
select bucket_id, sum((metadata->>'size')::bigint) as bytes
from storage.objects group by bucket_id;
```

## 5. 暂停与扩容

- 异常时先设置 `ARCHIVE_MODE=off`，检查 Worker 调度、两端令牌、密钥版本和容量。在所有已归档用户恢复以前，保留恢复端点、客户端恢复流程、调度器、旧密钥和历史数据库绑定。不要直接回滚到不识别归档的前端。
- 若需扩容，在新 D1 库执行同一份 `schema.sql`，向现有 Worker 配置追加 `COLD1` 至 `COLD9` 中的下一个绑定，部署并确认可用后再调整 `WRITE_SHARD` 为对应数字。历史归档仍按原位置读取。添加数据库前请先核对当前账号的平台限额。
