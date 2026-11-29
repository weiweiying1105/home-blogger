import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { chat, extractJson, llmLabel, llmReady } from "@/lib/llm";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 采集端（本机 / 服务器 worker）抓到的笔记，一条一个对象
type RawPost = {
  title?: string;
  likes?: number;
  collects?: number;
  comments?: number;
  author?: string;
  followers?: number;
  url?: string;
  publishedAt?: string;
};

type Draft = {
  title?: string;
  direction?: string;
  body?: string;
  tags?: string;
  // 模型为了省 token 会输出短字段名，这里一并兼容
  t?: string;
  d?: string;
  b?: string;
  g?: string;
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** 爆款判定：只算 5000 粉以下，赞数或赞粉比突出 */
function scorePost(p: RawPost) {
  const likes = Number(p.likes || 0);
  const followers = Number(p.followers || 0);
  const ratio = followers > 0 ? likes / Math.max(followers, 100) : 0;
  const small = followers > 0 && followers < 5000;
  const hit = small && (likes >= 100 || ratio >= 0.08);
  return { likes, followers, ratio, small, hit };
}

function buildPrompt(posts: RawPost[], count: number, direction: string, week: string) {
  const rows = posts.map((p) => {
    const s = scorePost(p);
    return `《${(p.title || "").slice(0, 18)}》粉${s.followers} 赞${s.likes} 藏${p.collects || 0}${s.hit ? " 爆" : ""}`;
  });

  return `你在替一个小红书家居博主做选题。她：上海独居、出租屋、低饱和古早韩味，布艺/旧物/捡来的家具，生活流不写教程，1900 粉。
近一周同赛道小号（粉丝<5000）样本，${week}：
${rows.join("\n")}

出 ${count} 条新选题。只学结构（左滑求助、局部特写、日记体+天数、存图合集、旧物改造），物件和场景必须全新，不许照抄。
标题≤18字，必须有一个具体的东西或具体的一天；禁教程体（"三步教你/保姆级"）、禁"抄作业/灵感合集"这类标题、禁任何租金金额；语气像发朋友圈。
方向 d 只能取：求助互动、局部特写、日记体、全屋、旧物改造、四季节点、低成本、情绪${direction ? `；本次优先 ${direction}` : ""}。
b 一句话写怎么拍/怎么写，≤22字。g 给 2 个标签。
只输出 JSON 数组，不要解释：
[{"t":"标题","d":"方向","b":"一句话","g":"标签,标签"}]`;
}

export async function POST(req: Request) {
  try {
    if (!llmReady()) {
      return NextResponse.json(
        { error: "还没有可用的模型：在环境变量里配 LLM_BASE_URL（自建 Ollama），或复用已有的 ARK_API_KEY" },
        { status: 503 }
      );
    }

    const body = await req.json().catch(() => ({}));
    let posts: RawPost[] = Array.isArray(body.posts) ? body.posts : [];

    // 没传样本时，用最近一次采集快照
    if (posts.length === 0) {
      const snap = await prisma.xhsSnapshot.findFirst({
        orderBy: { createdAt: "desc" },
        select: { payload: true },
      });
      if (snap?.payload) posts = snap.payload as unknown as RawPost[];
    }

    if (posts.length < 5) {
      return NextResponse.json({ error: `样本太少（${posts.length} 条），先跑一次采集（scripts/collect-xhs.mjs）` }, { status: 400 });
    }

    const count = Math.min(Math.max(Number(body.count) || 10, 5), 15);
    const direction = String(body.direction || "").trim();
    const save = body.save !== false;

    // 小号优先、爆款优先，取前 12 条喂给模型（条目越少 prompt 越短，CPU 推理才跑得进 30s）
    const ranked = posts
      .map((p) => ({ p, s: scorePost(p) }))
      .sort((a, b) => Number(b.s.hit) - Number(a.s.hit) || b.s.likes - a.s.likes)
      .slice(0, 12);

    const week = `采集 ${new Date().toISOString().slice(0, 10)}，共 ${posts.length} 条，其中 5000 粉以下 ${ranked.filter((r) => r.s.small).length} 条、爆款 ${ranked.filter((r) => r.s.hit).length} 条`;

    const raw = await chat(
      [
        { role: "system", content: "只输出合法 JSON 数组，不要解释。" },
        { role: "user", content: buildPrompt(ranked.map((r) => r.p), count, direction, week) },
      ],
      { temperature: 0.9, maxTokens: 800 }
    );

    const parsed = extractJson<Draft[]>(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return NextResponse.json({ error: "模型输出解析失败，重试一次通常就好", raw: raw.slice(0, 500) }, { status: 502 });
    }

    const drafts = parsed
      .filter((d) => d && String(d.title || d.t || "").trim())
      .map((d) => ({
        title: String(d.title || d.t || "").trim().slice(0, 30),
        direction: String(d.direction || d.d || "").trim() || "AI",
        body: String(d.body || d.b || "").trim(),
        tags: String(d.tags || d.g || "").trim(),
      }))
      .slice(0, count);

    // 已经有同名选题就跳过，避免重复堆库
    const existing = await prisma.topic.findMany({ where: { type: "topic" }, select: { title: true } });
    const known = new Set(existing.map((t) => t.title));
    const fresh = drafts.filter((d) => !known.has(d.title));

    if (!save) {
      return NextResponse.json({ model: llmLabel(), sampleCount: posts.length, topics: fresh, saved: 0 });
    }

    const last = await prisma.topic.findFirst({ where: { type: "topic" }, orderBy: { order: "desc" }, select: { order: true } });
    const base = (last?.order ?? 0) + 1;

    const created = [];
    for (const [i, d] of fresh.entries()) {
      created.push(
        await prisma.topic.create({
          data: {
            type: "topic",
            status: "todo",
            direction: d.direction,
            title: d.title,
            body: d.body,
            tags: d.tags,
            order: base + i,
          },
        })
      );
    }

    return NextResponse.json({
      model: llmLabel(),
      sampleCount: posts.length,
      hitCount: ranked.filter((r) => r.s.hit).length,
      generated: drafts.length,
      duplicated: drafts.length - fresh.length,
      topics: created,
    });
  } catch (e) {
    const msg = (e as Error).message || String(e);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

/** GET：返回模型是否就绪，前端据此决定按钮是否可点 */
export async function GET() {
  return NextResponse.json({
    ready: llmReady(),
    model: llmLabel(),
    fallbackHint: "LLM_BASE_URL 未配置时会回落到火山方舟（ARK_API_KEY）",
  });
}
