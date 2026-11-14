import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";

export const runtime = "nodejs";

const STATUSES = ["todo", "writing", "done"];
const TYPES = ["schedule", "topic"];

export async function GET(req: Request) {
  const type = new URL(req.url).searchParams.get("type");
  const where = type && TYPES.includes(type) ? { type } : {};
  const topics = await prisma.topic.findMany({
    where,
    orderBy: [{ type: "asc" }, { order: "asc" }, { createdAt: "asc" }],
  });
  return NextResponse.json(topics);
}

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const title = String(body.title || "").trim();
    if (!title) return NextResponse.json({ error: "标题不能为空" }, { status: 400 });

    const type = TYPES.includes(body.type) ? body.type : "topic";
    const status = STATUSES.includes(body.status) ? body.status : "todo";

    const topic = await prisma.topic.create({
      data: {
        sourceId: body.sourceId ? String(body.sourceId) : null,
        type,
        status,
        direction: String(body.direction || "").trim(),
        title,
        body: String(body.body || ""),
        tags: String(body.tags || ""),
        date: String(body.date || ""),
        weekday: String(body.weekday || ""),
        slot: String(body.slot || ""),
        form: String(body.form || ""),
        order: Number(body.order || 0),
      },
    });
    return NextResponse.json(topic);
  } catch (e) {
    const msg = (e as Error).message || String(e);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
