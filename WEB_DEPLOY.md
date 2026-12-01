# 网页版部署指南（Vercel，免费 + Supabase 云端数据库）

「一笔」是**桌面版 + 网页版**双形态，两者共用同一份 Supabase 云端账本。网页版部署后，任何人有网址就能在浏览器里注册使用，无需安装。

## 网页版的数据存哪？

**存在 Supabase 云端 PostgreSQL 数据库**，按账号隔离。因此：

- 用户用邮箱注册 / 登录后才能记账；数据按 `user_id` 行级隔离（RLS），别人（包括站长）看不到你的账；
- **换电脑 / 换浏览器 / 清浏览器缓存 → 数据不丢**，重新登录即可看到；
- 网页版和桌面版用同一账号登录就是**同一份数据**，多端实时一致；
- 账目读写需要联网；节假日判定用内置数据，断网也能用。

### 部署前必须先建好云端数据库

网页版和桌面版都依赖同一套 Supabase 表结构。新项目首次使用，需在 Supabase 后台 **SQL Editor** 里执行 `supabase/setup.sql`（建表 + 字段注释 + 授权 + RLS，重复执行安全）。具体步骤见该文件头部注释。

连接配置写在 `frontend/data/supabase.ts`（Project URL + publishable key）。这两个值是设计给前端用的公开钥匙，安全靠 RLS 保证；**绝对不要把 service_role key 写进代码或文档**。

> 邮箱验证默认开启（注册后去邮箱点确认链接）。若想让新用户注册即可登录，可执行 `supabase/disable_email_confirm.sql`（含恢复语句）。

## 一次点击部署（最省事，推荐）

Vercel 可以连接你的 GitHub 仓库，以后每次推代码自动重新部署：

1. 先把本项目推送到 GitHub（若还没推送）。
2. 打开 https://vercel.com ，用 GitHub 账号登录。
3. 点 **Add New → Project**，选择本项目仓库。
4. **无需改任何配置**——Vercel 会自动识别 Vite：
   - Build Command：`npm run build`
   - Output Directory：`dist`
5. 点 **Deploy**，约 1~2 分钟后即可通过 `https://你的项目名.vercel.app` 访问。

以后每次 `git push`，Vercel 会自动重新构建上线。

## 命令行上传（没有 GitHub 仓库时）

1. 安装 Vercel 命令行工具：`npm i -g vercel`
2. 在项目根目录运行 `vercel`，按提示登录（浏览器里授权一次）。
3. 首次会问配置，直接回车用默认值（构建 `npm run build`、输出 `dist`）即可。
4. 部署完成后，命令行会打印出你的公网网址（形如 `https://xxx.vercel.app`）。

## 更换/补充：每次部署前要做什么？

1. 代码有改动时：`npm run build` 本地先确认能通过。
2. 推送或 `vercel --prod` 部署即可。构建产物由 Vercel 自己生成，**不要**把 `dist/` 提交到 Git。

## 绑定你自己的域名（可选）

Vercel 项目设置 → **Domains** → 添加你的域名，按提示把域名的 CNAME 指到 `cname.vercel-dns.com` 即可，Vercel 会自动签发 HTTPS 证书。

## 常见问题

- **深层链接 404？** 已内置 `vercel.json` 的 SPA 重写规则，直接打开 `/categories`、`/settings` 也不会 404。
- **打不开 / 一直转圈 / 报网络错误？** 先确认 `supabase/setup.sql` 已在 Supabase 后台执行过、表已建好；再确认 `frontend/data/supabase.ts` 里的 URL 和 key 与你的项目一致。账目读写需要联网。
- **注册后没收到确认邮件？** 检查邮箱垃圾箱；或执行 `supabase/disable_email_confirm.sql` 让注册免确认（验证环境常用）。
- **换设备数据还在吗？** 在。用同一账号登录即可看到同一份账本；旧版本本地库的数据可用 `supabase/migrate_local_data.py` 一次性搬到云端。
- **怎么在本地先试试网页版？** 运行 `npm run dev`，浏览器打开 http://localhost:5173。它连的是同一个 Supabase 项目，与桌面版共享数据。
