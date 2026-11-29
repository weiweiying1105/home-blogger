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
| `LLM_BASE_URL` | 自建模型地址，OpenAI 兼容，例如 `http://127.0.0.1:11434/v1`（Ollama） |
| `LLM_MODEL` | 模型名，例如 `qwen2.5:3b` |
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

- 只看粉丝 < 5000 的样本，`赞 ≥ 100` 或 `赞/粉 ≥ 0.08` 记为爆款，爆款优先喂给模型
- 提示词锁死了你账号的风格约束：生活化、标题 ≤20 字、不写教程体、不出现租金金额
- 生成结果写进「选题标题库」，同名自动跳过

## 5. 定时

在 worker 机器上加一条 cron（每天 9:00）：

```bash
0 9 * * * cd /opt/home-blogger && BLOG_API=https://weiyingwillsucceed.xyz XHS_INGEST_TOKEN=xxx /usr/bin/node scripts/collect-xhs.mjs >> /var/log/xhs-collect.log 2>&1
```

## 已知限制

- 小红书页面结构会变，选择器失效时改 `scripts/collect-xhs.mjs` 里的 `grabCards()` / `fillFollowers()`
- 读粉丝数是逐页打开作者主页，慢；只对赞数前 24 条做
- 模型生成 10 条约 10–60 秒（3B CPU 推理偏慢，7B 以上建议有 GPU）
