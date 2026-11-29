import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RawPost = {
  title?: string;
  likes?: number;
  followers?: number;
  author?: string;
  url?: string;
  collects?: number;
};

function isHit(p: RawPost) {
  const likes = Number(p.likes || 0);
  const followers = Number(p.followers || 0);
  if (!(followers > 0 && followers < 5000)) return false;
  return likes >= 100 || likes / Math.max(followers, 100) >= 0.08;
}

/** GET：最新一次采集的元信息；?full=1 连 payload 一起返回 */
export async function GET(req: Request) {
  const full = new URL(req.url).searchParams.get("full") === "1";
  const snap = await prisma.xhsSnapshot.findFirst({
    orderBy: { createdAt: "desc" },
    select: full
      ? { id: true, count: true, hits: true, keyword: true, createdAt: true, payload: true }
      : { id: true, count: true, hits: true, keyword: true, createdAt: true },
  });
  if (!snap) return NextResponse.json({ empty: true });
  return NextResponse.json(snap);
}

/** POST：采集 worker 抓完写一条快照。设置了 XHS_INGEST_TOKEN 时必须带同一个 token */
export async function POST(req: Request) {
  try {
    const expected = process.env.XHS_INGEST_TOKEN || "";
    if (expected) {
      const got = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") || req.headers.get("x-token") || "";
      if (got !== expected) return NextResponse.json({ error: "token 不对" }, { status: 401 });
    }

    const body = await req.json().catch(() => ({}));
    const posts: RawPost[] = Array.isArray(body.posts) ? body.posts : Array.isArray(body) ? body : [];
    if (posts.length === 0) return NextResponse.json({ error: "posts 为空" }, { status: 400 });

    const cleaned = posts
      .filter((p) => p && String(p.title || "").trim())
      .map((p) => ({
        title: String(p.title).trim().slice(0, 80),
        likes: Number(p.likes || 0),
        collects: Number(p.collects || 0),
        followers: Number(p.followers || 0),
        author: String(p.author || "").trim(),
        url: String(p.url || "").trim(),
        publishedAt: String((p as Record<string, unknown>).publishedAt || ""),
      }));

    const snap = await prisma.xhsSnapshot.create({
      data: {
        count: cleaned.length,
        hits: cleaned.filter((p) => isHit(p)).length,
        keyword: String(body.keyword || "").slice(0, 60),
        payload: cleaned as unknown as object,
      },
    });

    return NextResponse.json({ ok: true, id: snap.id, count: snap.count, hits: snap.hits });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
