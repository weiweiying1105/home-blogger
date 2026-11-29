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
  title: string;
  direction?: string;
  body?: string;
  tags?: string;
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
  const rows = posts.map((p, i) => {
    const s = scorePost(p);
    return `${i + 1}. 《${p.title || "无标题"}》｜作者 ${p.author || "?"}｜粉丝 ${s.followers}｜赞 ${s.likes}｜赞粉比 ${s.ratio.toFixed(2)}｜收藏 ${p.collects || 0}｜${s.hit ? "命中爆款" : "普通"}`;
  });

  return `你是小红书「家居 / 出租屋 / 独居生活」赛道的内容策划，服务一个 1900 粉的上海独居博主。
她的账号定位：低饱和、古早韩味的出租屋，布艺、旧物、捡来的家具，生活流，不写教程。

下面是近一周采集到的同赛道小号（粉丝 5000 以下）笔记样本，${week}：

${rows.join("\n")}

请据此产出 ${count} 条新选题。硬性要求：
1. 只学「结构」不抄内容：可以学"左滑求助""局部特写""日记体+天数""存图合集""旧物改造"这类能跑的结构，但物件和场景必须换新的。
2. 标题 ≤20 字，必须有一个具体的东西或具体的一天，不要抽象词。
3. 禁止：教程体（"三步教你""保姆级"）、参考体（"抄作业""灵感合集"当主标题，最多 2 条存图类）、任何租金金额、任何"钱都花在…"的说法。
4. 语气像本人发朋友圈，不要营销号腔。
5. 方向（direction）从这几个里选：求助互动、局部特写、日记体、全屋、旧物改造、四季节点、低成本、情绪。${direction ? `本次优先方向：${direction}。` : ""}

只输出 JSON 数组，不要任何解释文字，格式：
[{"title":"标题","direction":"方向","body":"这条怎么写：2-3 句要点","tags":"标签1,标签2,标签3"}]`;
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

    // 小号优先、爆款优先，取前 18 条喂给模型
    const ranked = posts
      .map((p) => ({ p, s: scorePost(p) }))
      .sort((a, b) => Number(b.s.hit) - Number(a.s.hit) || b.s.likes - a.s.likes)
      .slice(0, 18);

    const week = `采集时间 ${new Date().toISOString().slice(0, 10)}，共 ${posts.length} 条，其中 5000 粉以下 ${ranked.filter((r) => r.s.small).length} 条、爆款 ${ranked.filter((r) => r.s.hit).length} 条`;

    const raw = await chat(
      [
        { role: "system", content: "你是严谨的中文内容策划，只输出合法 JSON。" },
        { role: "user", content: buildPrompt(ranked.map((r) => r.p), count, direction, week) },
      ],
      { temperature: 0.9, maxTokens: 2000 }
    );

    const parsed = extractJson<Draft[]>(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return NextResponse.json({ error: "模型输出解析失败，重试一次通常就好", raw: raw.slice(0, 500) }, { status: 502 });
    }

    const drafts = parsed
      .filter((d) => d && String(d.title || "").trim())
      .map((d) => ({
        title: String(d.title).trim().slice(0, 30),
        direction: String(d.direction || "").trim() || "AI",
        body: String(d.body || "").trim(),
        tags: String(d.tags || "").trim(),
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
