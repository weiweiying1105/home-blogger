import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 一次性建表接口：幂等，建完就可以删掉这个路由
// 只建 Topic / XhsSnapshot 两张表，不动其他数据
const DDL = [
  `CREATE TABLE IF NOT EXISTS "Topic" (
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
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "Topic_sourceId_key" ON "Topic"("sourceId")`,
  `CREATE TABLE IF NOT EXISTS "XhsSnapshot" (
    "id" TEXT NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,
    "hits" INTEGER NOT NULL DEFAULT 0,
    "keyword" TEXT NOT NULL DEFAULT '',
    "payload" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "XhsSnapshot_pkey" PRIMARY KEY ("id")
  )`,
];

export async function POST() {
  try {
    for (const sql of DDL) await prisma.$executeRawUnsafe(sql);
    const [topics, snaps] = await Promise.all([
      prisma.topic.count(),
      prisma.xhsSnapshot.count(),
    ]);
    return NextResponse.json({ ok: true, topics, snapshots: snaps });
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 500 });
  }
}
