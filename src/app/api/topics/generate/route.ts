import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { chat, llmLabel, llmReady } from "@/lib/llm";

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

/** 爆款判定：只算 200–5000 粉的小号，赞数或赞粉比突出 */
function scorePost(p: RawPost) {
  const likes = Number(p.likes || 0);
  const followers = Number(p.followers || 0);
  const ratio = followers > 0 ? likes / followers : 0;
  const small = followers >= 200 && followers < 5000;
  const hit = small && (likes >= 100 || ratio >= 0.15);
  return { likes, followers, ratio, small, hit };
}

function buildPrompt(posts: RawPost[], count: number, direction: string, week: string, avoid: string[] = []) {
  const rows = posts.map((p) => {
    const s = scorePost(p);
    return `《${(p.title || "").slice(0, 18)}》粉${s.followers} 赞${s.likes}${s.hit ? " 爆" : ""}`;
  });

  const avoidLine = avoid.length ? `\n下面这些已经写过了，不要再写：${avoid.slice(0, 10).join("、")}` : "";

  return `小红书家居博主：上海独居出租屋，低饱和古早韩味，布艺/旧物/捡来的家具，生活流不写教程。${week}
同赛道小号爆款样本：
${rows.join("\n")}

照这些结构写 ${count} 条新选题，物件场景全换新，不许照抄样本，不要每条都是旧物改造。${avoidLine}
标题<=18字，带具体物件或具体的一天；禁教程体、禁"抄作业"、禁租金；语气像发朋友圈。
d 只能取：求助互动、局部特写、日记体、全屋、旧物改造、四季节点、低成本、情绪${direction ? `；本次优先 ${direction}` : ""}。
b 一句话拍法<=14字。
输出 ${count} 个 JSON 对象，写完 ${count} 个才停，不要解释。格式：
{"t":"阳台旧台灯换了个罩","d":"局部特写","b":"只拍灯罩下的光"}`;
}

/** 小模型常留尾逗号，先清掉再解析 */
function safeJson<T>(text: string): T | null {
  const cleaned = text.replace(/,\s*([}\]])/g, "$1");
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    return null;
  }
}

/** 模型可能给数组，也可能一行一条，两种都收 */
function parseDrafts(raw: string): Draft[] {
  const cleaned = raw.replace(/```json|```/gi, "");
  const arr = safeJson<unknown>(cleaned.match(/\[[\s\S]*\]/)?.[0] ?? "");
  if (Array.isArray(arr)) return arr as Draft[];

  const out: Draft[] = [];
  // 有些模型会一条对象跨多行打印，这里按 {} 块抓，不按行切
  const blocks = cleaned.match(/\{[^{}]*\}/g) ?? [];
  for (const b of blocks) {
    const o = safeJson<Draft>(b);
    if (o && (o.t || o.title)) out.push(o);
  }
  return out;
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

    // 小号优先、爆款优先，取前 8 条喂给模型（条目越少 prompt 越短，CPU 推理才跑得进 30s 网关）
    const ranked = posts
      .map((p) => ({ p, s: scorePost(p) }))
      .sort((a, b) => Number(b.s.hit) - Number(a.s.hit) || b.s.likes - a.s.likes)
      .slice(0, 8);

    const week = `采集 ${new Date().toISOString().slice(0, 10)}，共 ${posts.length} 条，其中 5000 粉以下 ${ranked.filter((r) => r.s.small).length} 条、爆款 ${ranked.filter((r) => r.s.hit).length} 条。`;

    // 小模型经常只写一两条就停，这里在 24s 预算内多轮补足
    const deadline = Date.now() + 24_000;
    const drafts: { title: string; direction: string; body: string; tags: string }[] = [];
    const seen = new Set<string>();
    let lastRaw = "";

    for (let attempt = 0; attempt < 3 && drafts.length < count; attempt++) {
      const left = deadline - Date.now();
      if (left < 5000) break;
      const need = count - drafts.length;
      let raw = "";
      try {
        raw = await chat(
          [
            { role: "system", content: "只输出 JSON 对象，不要解释。" },
            { role: "user", content: buildPrompt(ranked.map((r) => r.p), need, direction, week, drafts.map((d) => d.title)) },
          ],
          { temperature: attempt === 0 ? 0.85 : 0.7, maxTokens: 480, timeoutMs: left }
        );
      } catch (err) {
        lastRaw = (err as Error).message;
        continue;
      }
      lastRaw = raw;

      for (const d of parseDrafts(raw)) {
        const title = String(d.title || d.t || "").trim().slice(0, 30);
        if (!title || seen.has(title)) continue;
        seen.add(title);
        const dir = String(d.direction || d.d || "").trim() || "情绪";
        drafts.push({
          title,
          direction: dir,
          body: String(d.body || d.b || "").trim(),
          tags: String(d.tags || d.g || "").trim() || dir,
        });
        if (drafts.length >= count) break;
      }
    }

    // 兜底：前面几轮都被超时打断时，用极短 prompt 抢最后 6 秒，能出三条就先存三条
    if (drafts.length === 0) {
      try {
        const raw = await chat(
          [{ role: "user", content: `写 3 条小红书家居选题，标题<=16字，像"藤椅搬到窗边了"，只输出 3 行 JSON：{"t":"标题","d":"方向","b":"一句话"}` }],
          { temperature: 0.8, maxTokens: 200, timeoutMs: 6000 }
        );
        for (const d of parseDrafts(raw)) {
          const title = String(d.title || d.t || "").trim().slice(0, 30);
          if (!title || seen.has(title)) continue;
          seen.add(title);
          const dir = String(d.direction || d.d || "").trim() || "情绪";
          drafts.push({ title, direction: dir, body: String(d.body || d.b || "").trim(), tags: String(d.tags || d.g || "").trim() || dir });
        }
      } catch {}
    }

    if (drafts.length === 0) {
      return NextResponse.json({ error: "这次没抢到模型输出，过一会儿再点一次", raw: lastRaw.slice(0, 300) }, { status: 502 });
    }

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
