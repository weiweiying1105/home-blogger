#!/usr/bin/env node
/**
 * 小红书「小号爆款」采集器
 *
 * 用途：搜索家居/独居相关关键词，只要「最新 + 一周内」，抓标题、赞数、作者，
 *      再进作者主页读粉丝数，最后 POST 给博客的 /api/xhs/snapshot 存快照。
 *
 * 第一次运行会打开窗口让你扫码登录，登录态保存在 .xhs-profile/（别提交到 git）。
 * 之后可以无人值守跑（建议每天一次，不要高频，容易被风控）。
 *
 * 用法：
 *   npm i -D playwright && npx playwright install chromium   # 首次
 *   node scripts/collect-xhs.mjs                             # 采集 + 上传
 *   node scripts/collect-xhs.mjs --dry                       # 只采不上传，打印结果
 *   BLOG_API=https://weiyingwillsucceed.xyz node scripts/collect-xhs.mjs
 *
 * 环境变量：
 *   BLOG_API             默认 http://localhost:3000
 *   XHS_INGEST_TOKEN     与服务器上同名变量一致（没配就不用带）
 *   XHS_KEYWORDS         逗号分隔，默认 "家居,独居生活,出租屋改造"
 *   XHS_MAX_PER_KEYWORD  每个词最多抓多少条，默认 20
 */

import fs from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";

const DRY = process.argv.includes("--dry");
const KEYWORDS = (process.env.XHS_KEYWORDS || "出租屋改造,出租屋布置,独居女生的房间,小户型改造,租房布置").split(",").map((s) => s.trim()).filter(Boolean);
const MAX_PER_KW = Number(process.env.XHS_MAX_PER_KEYWORD || 30);
const PROFILE_DIR = path.resolve(".xhs-profile");
const OUT_DIR = path.resolve("scripts/out");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => Math.floor(a + Math.random() * (b - a));

/** 把 "1.2万" / "4213" / "赞" 这类文本转成数字 */
function parseCount(text) {
  if (!text) return 0;
  const t = String(text).replace(/\s+/g, "");
  const m = t.match(/([\d.]+)\s*(万|w|k|千)?/i);
  if (!m) return 0;
  const n = parseFloat(m[1]);
  const unit = (m[2] || "").toLowerCase();
  if (unit === "万" || unit === "w") return Math.round(n * 10000);
  if (unit === "千" || unit === "k") return Math.round(n * 1000);
  return Math.round(n);
}

async function needLogin(page) {
  const url = page.url();
  if (url.includes("/login") || url.includes("website-login")) return true;
  const modal = await page.$(".login-container, .login-modal");
  return Boolean(modal);
}

async function clickByText(page, texts, timeout = 6000) {
  const r = await page.evaluate((list) => {
    const all = [...document.querySelectorAll("button, span, div, li")];
    for (const t of list) {
      const hit = all.find((el) => el.textContent?.trim() === t && el.offsetParent !== null);
      if (hit) {
        hit.click();
        return t;
      }
    }
    return null;
  }, texts);
  if (!r) await sleep(timeout);
  return r;
}

/** 筛选：最新 + 一周内 */
async function applyFilter(page) {
  await clickByText(page, ["筛选"]);
  await sleep(600);
  const picked = await clickByText(page, ["最新"]);
  await sleep(400);
  await clickByText(page, ["一周内"], 400);
  await sleep(600);
  return picked;
}

/** 抓当前搜索结果里的卡片 */
async function grabCards(page, keyword) {
  const cards = await page.evaluate(() => {
    const nodes = [...document.querySelectorAll("section.note-item, .note-item")];
    return nodes.slice(0, 60).map((n) => {
      const title =
        n.querySelector(".title span, .title")?.textContent?.trim() ||
        n.querySelector("img")?.getAttribute("alt")?.trim() ||
        "";
      const likeTxt = n.querySelector(".like-wrapper .count, .count")?.textContent?.trim() || "";
      const authorEl = n.querySelector('a[href*="/user/profile/"]');
      const href = authorEl?.getAttribute("href") || "";
      const noteHref = n.querySelector('a[href*="/explore/"], a[href*="/discovery/item/"]')?.getAttribute("href") || "";
      return { title, likeTxt, authorHref: href, noteHref };
    });
  });

  const HOME = /家|屋|房|间|室|床|桌|灯|柜|沙|柜|收纳|租|装修|软装|独居|改造|布置|墙|窗|阳台/;
  return cards
    .filter((c) => c.title && HOME.test(c.title))
    .slice(0, MAX_PER_KW)
    .map((c) => ({
      title: c.title,
      likes: parseCount(c.likeTxt),
      authorHref: c.authorHref.split("?")[0],
      url: c.noteHref.startsWith("http") ? c.noteHref : `https://www.xiaohongshu.com${c.noteHref}`,
      keyword,
    }));
}

/** 进作者主页读粉丝数（慢，限制读多少个作者） */
async function fillFollowers(page, posts) {
  const authors = [...new Set(posts.map((p) => p.authorHref).filter(Boolean))].slice(0, 40);
  const map = {};
  for (const href of authors) {
    try {
      await page.goto(href.startsWith("http") ? href : `https://www.xiaohongshu.com${href}`, { waitUntil: "domcontentloaded", timeout: 20000 });
      await sleep(rand(800, 1600));
      const info = await page.evaluate(() => {
        const body = document.body.innerText || "";
        const m = body.match(/粉丝\s*([\d.]+\s*[万w千k]?)/i);
        const name = document.querySelector(".user-name, .username")?.textContent?.trim() || "";
        return { fans: m ? m[1] : "", name };
      });
      map[href] = { followers: parseCount(info.fans), author: info.name };
      console.log(`  · ${info.name || href} 粉丝 ${parseCount(info.fans)}`);
    } catch (e) {
      console.warn(`  ! 读粉丝失败 ${href}: ${e.message}`);
    }
  }
  return posts.map((p) => ({ ...p, followers: map[p.authorHref]?.followers ?? 0, author: map[p.authorHref]?.author || "" }));
}

function isHit(p) {
  // 粉丝太少（<200）的号赞数没参考价值，直接不算小号样本
  if (!(p.followers >= 200 && p.followers < 5000)) return false;
  return p.likes >= 100 || p.likes / p.followers >= 0.15;
}

async function main() {
  await fs.mkdir(PROFILE_DIR, { recursive: true });
  const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: false,
    viewport: { width: 1280, height: 900 },
    locale: "zh-CN",
    args: ["--disable-blink-features=AutomationControlled"],
  });
  const page = ctx.pages()[0] || (await ctx.newPage());

  await page.goto("https://www.xiaohongshu.com/explore", { waitUntil: "domcontentloaded" });
  await sleep(1500);

  if (await needLogin(page)) {
    console.log("\n⚠️  需要登录：请在弹出的窗口里扫码登录小红书，登录完成后脚本会自动继续（最多等 5 分钟）…");
    const deadline = Date.now() + 5 * 60 * 1000;
    while (Date.now() < deadline) {
      await sleep(3000);
      if (!(await needLogin(page))) break;
    }
  }

  const all = [];
  for (const kw of KEYWORDS) {
    console.log(`\n🔍 搜索「${kw}」`);
    await page.goto(`https://www.xiaohongshu.com/search_result?keyword=${encodeURIComponent(kw)}&type=51`, {
      waitUntil: "domcontentloaded",
    });
    await sleep(rand(1500, 2500));
    const f = await applyFilter(page);
    console.log(`  筛选：${f || "（没点到，可能按钮文案变了）"}`);

    for (let i = 0; i < 5; i++) {
      await page.evaluate(() => window.scrollBy(0, 700));
      await sleep(rand(600, 1200));
    }
    const cards = await grabCards(page, kw);
    console.log(`  抓到 ${cards.length} 条`);
    all.push(...cards);
  }

  // 同一个笔记会在多个关键词里重复出现，先按 url 去重
  const all2 = [...new Map(all.map((p) => [p.url, p])).values()];

  // 按赞数排序，只给前排的读粉丝（主播页访问量别太高，40 个封顶）
  const top = [...all2].sort((a, b) => b.likes - a.likes);
  console.log(`\n👤 读 ${Math.min(new Set(top.map((p) => p.authorHref).filter(Boolean)).size, 40)} 个作者的粉丝数`);
  const withFans = await fillFollowers(page, top);

  const merged = [...withFans, ...all.filter((p) => !withFans.some((w) => w.url === p.url))];
  const hits = merged.filter(isHit);
  console.log(`\n📊 共 ${merged.length} 条，5000 粉以下爆款 ${hits.length} 条`);
  for (const h of hits.slice(0, 10)) console.log(`  ★ ${h.title}｜${h.author} ${h.followers} 粉｜${h.likes} 赞`);

  await fs.mkdir(OUT_DIR, { recursive: true });
  const file = path.join(OUT_DIR, `xhs-${new Date().toISOString().slice(0, 10)}.json`);
  await fs.writeFile(file, JSON.stringify({ keyword: KEYWORDS.join("/"), posts: merged }, null, 2));
  console.log(`\n💾 本地快照：${file}`);

  if (DRY) {
    await ctx.close();
    return;
  }

  const api = (process.env.BLOG_API || "http://localhost:3000").replace(/\/+$/, "");
  const headers = { "Content-Type": "application/json" };
  if (process.env.XHS_INGEST_TOKEN) headers.Authorization = `Bearer ${process.env.XHS_INGEST_TOKEN}`;

  const res = await fetch(`${api}/api/xhs/snapshot`, {
    method: "POST",
    headers,
    body: JSON.stringify({ keyword: KEYWORDS.join("/"), posts: merged }),
  });
  console.log(`\n📮 上传 ${api}/api/xhs/snapshot -> ${res.status} ${await res.text()}`);

  await ctx.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
