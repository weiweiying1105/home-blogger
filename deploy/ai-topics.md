# AI 选题：采集 → 模型 → 10 条选题

功能闭环：

```
本机/服务器 worker (scripts/collect-xhs.mjs)
  └─ 抓「家居/独居」一周内笔记 → 读作者粉丝数 → POST /api/xhs/snapshot
                                         │
博客 /topics 页点「AI 生成 10 条」 ──→ /api/topics/generate
                                         └─ 取最新快照 → 调模型 → 写 Topic 表
```

## 1. 建表（只需一次）

Topic / XhsSnapshot 两张表还没进线上库。在 Supabase SQL Editor 里执行：

```sql
CREATE TABLE "Topic" (
    "id" TEXT NOT NULL,
    "sourceId" TEXT,
    "type" TEXT NOT NULL DEFAULT 'topic',
    "status" TEXT NOT NULL DEFAULT 'todo',
    "direction" TEXT NOT NULL DEFAULT '',
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL DEFAULT '',
    "tags" TEXT NOT NULL DEFAULT '',
    "date" TEXT NOT NULL DEFAULT '',
    "weekday" TEXT NOT NULL DEFAULT '',
    "slot" TEXT NOT NULL DEFAULT '',
    "form" TEXT NOT NULL DEFAULT '',
    "order" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Topic_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Topic_sourceId_key" ON "Topic"("sourceId");

CREATE TABLE "XhsSnapshot" (
    "id" TEXT NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,
    "hits" INTEGER NOT NULL DEFAULT 0,
    "keyword" TEXT NOT NULL DEFAULT '',
    "payload" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "XhsSnapshot_pkey" PRIMARY KEY ("id")
);
```

有 `DATABASE_URL` 的机器上也可以直接 `npx prisma db push`。

## 2. 环境变量

| 变量 | 说明 |
|---|---|
| `LLM_BASE_URL` | 自建模型地址（OpenAI 兼容）。当前线上填的是 Cloudflare 临时隧道 + `/v1`，例如 `https://xxx.trycloudflare.com/v1` |
| `LLM_MODEL` | 模型名。当前线上是 `qwen2.5:1.5b`（VMware 里的 ai-node 跑 Ollama，纯 CPU） |
| `LLM_API_KEY` | 自建模型一般随便填，默认 `ollama` |
| `ARK_API_KEY` | 已有；没配 `LLM_BASE_URL` 时自动回落到火山方舟 |
| `ARK_CHAT_MODEL` | 方舟对话模型名，默认 `doubao-pro-32k` |
| `XHS_INGEST_TOKEN` | 可选，采集端与服务器要一致，防止别人乱写快照 |

只配一种模型即可。`GET /api/topics/generate` 会返回当前用的是哪个模型。

## 3. 跑采集

在**有浏览器、且能登录小红书**的机器上（这台机器可以是服务器，也可以是你的电脑）：

```bash
npm i -D playwright && npx playwright install chromium   # 首次
node scripts/collect-xhs.mjs                             # 会弹出窗口，扫码登录一次
```

登录态存在 `.xhs-profile/`，之后每天跑一次即可（别高频，容易风控）。
上传目标默认 `http://localhost:3000`，指到线上用：

```bash
BLOG_API=https://weiyingwillsucceed.xyz XHS_INGEST_TOKEN=xxx node scripts/collect-xhs.mjs
```

只采不上传：`node scripts/collect-xhs.mjs --dry`，结果在 `scripts/out/xhs-YYYY-MM-DD.json`。

## 4. 生成

打开 `/topics`，右上角「AI 生成 10 条」。生成逻辑在 `src/app/api/topics/generate/route.ts`：

- 只看粉丝 < 5000 的样本，`赞 ≥ 100` 或 `赞/粉 ≥ 0.08` 记为爆款，爆款优先取前 8 条喂给模型
- 提示词锁死账号风格约束：生活化、标题 ≤18 字、不写教程体、不出现租金金额
- 小模型经常只写两三条就停，接口在 20 秒预算内最多分 3 轮补足，凑不齐也先把已有的存下来
- 生成结果写进「选题标题库」，同名自动跳过

> EdgeOne 网关对单个请求有约 30 秒超时，实测超过就返回 504 页面。所以这里不能用「一次大调用」，只能小 prompt + 多轮补齐；换机器（有 GPU 或更快的模型）后可以把轮数压到 1 轮、样本加到 12 条。

## 5. 定时

在 worker 机器上加一条 cron（每天 9:00）：

```bash
0 9 * * * cd /opt/home-blogger && BLOG_API=https://weiyingwillsucceed.xyz XHS_INGEST_TOKEN=xxx /usr/bin/node scripts/collect-xhs.mjs >> /var/log/xhs-collect.log 2>&1
```

## 已知限制

- 小红书页面结构会变，选择器失效时改 `scripts/collect-xhs.mjs` 里的 `grabCards()` / `fillFollowers()`
- 读粉丝数是逐页打开作者主页，慢；只对赞数前 24 条做
- 模型生成 10 条约 15–20 秒（1.5B 纯 CPU 推理）。**质量上限很低**：会重复「旧X换了新」「X成了Y」这类句式，只能当草稿，需要人手改
- 临时隧道（`cloudflared tunnel --url http://<虚拟机IP>:11434`）随 Mac 关机/进程退出就失效，URL 每次都会变；换 URL 后要改 EdgeOne 的 `LLM_BASE_URL` 并重新部署
- 长期方案：named tunnel 绑自己的域名，或换一台能常开的服务器跑 Ollama
