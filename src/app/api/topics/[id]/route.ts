import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";

export const runtime = "nodejs";

const STATUSES = ["todo", "writing", "done"];

export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const body = await req.json();

    if (body.status !== undefined && !STATUSES.includes(body.status)) {
      return NextResponse.json({ error: "状态不合法" }, { status: 400 });
    }
    if (body.title !== undefined && !String(body.title).trim()) {
      return NextResponse.json({ error: "标题不能为空" }, { status: 400 });
    }

    const data: Record<string, unknown> = {};
    if (body.status !== undefined) data.status = body.status;
    if (body.title !== undefined) data.title = String(body.title).trim();
    if (body.body !== undefined) data.body = String(body.body);
    if (body.direction !== undefined) data.direction = String(body.direction).trim();
    if (body.tags !== undefined) data.tags = String(body.tags);
    if (body.date !== undefined) data.date = String(body.date);
    if (body.weekday !== undefined) data.weekday = String(body.weekday);
    if (body.slot !== undefined) data.slot = String(body.slot);
    if (body.form !== undefined) data.form = String(body.form);
    if (body.order !== undefined) data.order = Number(body.order);

    const topic = await prisma.topic.update({ where: { id }, data });
    return NextResponse.json(topic);
  } catch (e) {
    const msg = (e as Error).message || String(e);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    await prisma.topic.delete({ where: { id } });
    return NextResponse.json({ ok: true });
  } catch (e) {
    const msg = (e as Error).message || String(e);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
