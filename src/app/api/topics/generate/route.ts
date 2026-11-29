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

  const avoidLine = avoid.length ? `\n已经写过的不要再写：${avoid.slice(0, 10).join("、")}` : "";

  return `小红书家居博主：上海独居出租屋，低饱和古早韩味，布艺/旧物/捡来的家具，生活流不写教程。${week}
最近一周同赛道小号爆款：
${rows.join("\n")}

写 ${count} 条新选题标题，照下面句式填，每个句式最多 2 条，把 {} 换成具体物件：
1 {物件}搬到{位置}了
2 晚上十点只开{灯}
3 {物件}上落了灰，擦了半天
4 {房间}第{N}天：{动作}
5 左滑帮我看{物件}该放哪
物件：藤椅、木箱、毛毯、陶罐、竹篮、旧台灯、搪瓷盆、挂历、蒲团、布帘、旧床单、玻璃罐
位置：窗边、床尾、阳台、门口、墙角
灯：落地灯、小夜灯、台灯
房间：出租屋、卧室、厨房、阳台
N：3、7、15、30
动作：换了块布、收了两箱书、擦了一面墙、挪了张桌子
禁止出现：如何、怎样、分享、必备、大法、秘籍、攻略、满满、指南、技巧、推荐、教程、感${direction ? `\n本次倾向：${direction}` : ""}${avoidLine}
标题只写发生的事，18 字以内，不加口号。
只输出 ${count} 行标题，不带序号和解释。`;
}

/** 从模型输出里抠标题：去序号、去引号、去解释行 */
function parseTitles(raw: string, count: number): string[] {
  const lines = raw
    .replace(/```/g, "")
    .split("\n")
    .map((l) => l.trim())
    .map((l) => l.replace(/^[\d]+[.、)）]?\s+/, "").replace(/^["“]/, "").replace(/["”]$/, "").trim())
    .filter((l) => l.length >= 4 && l.length <= 26)
    .filter((l) => !l.includes("|"))
    .filter((l) => !/^(标题|方向|拍法|以下是|要求)/.test(l));

  return [...new Set(lines)].slice(0, count);
}

/** 小号标题没写方向，按词面推一个，只用于列表展示 */
function guessDirection(title: string): string {
  if (/求助|帮我|怎么办|选哪|吗|？|\?/.test(title)) return "求助互动";
  if (/第\s*\d+\s*天|日记|一周|月底/.test(title)) return "日记体";
  if (/全屋|整屋|㎡|平米|一居|单间/.test(title)) return "全屋";
  if (/旧|捡|二手|翻新|改|修/.test(title)) return "旧物改造";
  if (/冬|春|夏|秋|圣诞|下雪|季节|入冬/.test(title)) return "四季节点";
  if (/块|元|省钱|便宜|低成本|不花钱/.test(title)) return "低成本";
  if (/角|墙|窗|桌|灯|柜|床|台|沙发|局部|特写/.test(title)) return "局部特写";
  return "情绪";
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
            { role: "system", content: "只输出标题行，不要解释。" },
            { role: "user", content: buildPrompt(ranked.map((r) => r.p), need, direction, week, drafts.map((d) => d.title)) },
          ],
          { temperature: attempt === 0 ? 0.75 : 0.6, maxTokens: 320, timeoutMs: left }
        );
      } catch (err) {
        lastRaw = (err as Error).message;
        continue;
      }
      lastRaw = raw;

      for (const title of parseTitles(raw, need)) {
        if (seen.has(title)) continue;
        seen.add(title);
        const dir = guessDirection(title);
        drafts.push({ title, direction: dir, body: "", tags: dir });
        if (drafts.length >= count) break;
      }
    }

    // 兜底：前面几轮都被超时打断时，用极短 prompt 抢最后 6 秒，能出三条就先存三条
    if (drafts.length === 0) {
      try {
        const raw = await chat(
          [{ role: "user", content: "写 3 条小红书家居选题标题，18 字以内，要具体物件，只输出 3 行，不要序号和解释" }],
          { temperature: 0.8, maxTokens: 160, timeoutMs: 6000 }
        );
        for (const title of parseTitles(raw, 3)) {
          if (seen.has(title)) continue;
          seen.add(title);
          const dir = guessDirection(title);
          drafts.push({ title, direction: dir, body: "", tags: dir });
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
