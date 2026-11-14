// 选题库种子导入：prisma/topics-seed.json 回放到当前 DATABASE_URL 指向的数据库
// 幂等：按 sourceId 跳过已存在条目，可重复执行
// 用法：node scripts/seed-topics.mjs
import { PrismaClient } from "@prisma/client";
import { readFileSync } from "fs";

const prisma = new PrismaClient();
const data = JSON.parse(readFileSync("prisma/topics-seed.json", "utf8"));
const entries = data.entries;

const existing = await prisma.topic.findMany({ select: { sourceId: true } });
const known = new Set(existing.map((e) => e.sourceId).filter(Boolean));

const rows = entries
  .filter((e) => !known.has(e.id))
  .map((e, i) => ({
    sourceId: e.id,
    type: e.type,
    status: e.status || "todo",
    direction: e.direction || "",
    title: e.title,
    body: e.body || "",
    tags: (e.tags || []).join(","),
    date: e.date || "",
    weekday: e.weekday || "",
    slot: e.slot || "",
    form: e.form || "",
    order: i,
  }));

if (rows.length) await prisma.topic.createMany({ data: rows });

console.log(`topics: ${rows.length} new, ${entries.length - rows.length} skipped, total ${entries.length}`);
await prisma.$disconnect();
