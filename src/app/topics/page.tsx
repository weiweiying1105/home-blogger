"use client";

import { useEffect, useMemo, useState } from "react";

type Topic = {
  id: string;
  sourceId: string | null;
  type: "schedule" | "topic";
  status: "todo" | "writing" | "done";
  direction: string;
  title: string;
  body: string;
  tags: string;
  date: string;
  weekday: string;
  slot: string;
  form: string;
  order: number;
};

const TABS = [
  { key: "schedule", label: "两周排期" },
  { key: "topic", label: "选题标题库" },
] as const;

const STATUS_FLOW: Record<Topic["status"], { label: string; next: Topic["status"]; cls: string }> = {
  todo: { label: "待写", next: "writing", cls: "bg-stone-100 text-stone-600" },
  writing: { label: "撰写中", next: "done", cls: "bg-amber-100 text-amber-700" },
  done: { label: "已发", next: "todo", cls: "bg-emerald-100 text-emerald-700" },
};

function splitTags(tags: string): string[] {
  return tags.split(",").map((t) => t.trim()).filter(Boolean);
}

export default function TopicsPage() {
  const [items, setItems] = useState<Topic[]>([]);
  const [tab, setTab] = useState<(typeof TABS)[number]["key"]>("schedule");
  const [dir, setDir] = useState("");
  const [query, setQuery] = useState("");

  async function load() {
    const r = await fetch("/api/topics");
    if (!r.ok) {
      setItems([]);
      return;
    }
    setItems(await r.json());
  }
  useEffect(() => { load(); }, []);

  async function cycleStatus(t: Topic) {
    const next = STATUS_FLOW[t.status].next;
    // 乐观更新，失败回滚
    setItems((list) => list.map((x) => (x.id === t.id ? { ...x, status: next } : x)));
    const r = await fetch(`/api/topics/${t.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: next }),
    });
    if (!r.ok) setItems((list) => list.map((x) => (x.id === t.id ? { ...x, status: t.status } : x)));
  }

  async function remove(id: string) {
    await fetch(`/api/topics/${id}`, { method: "DELETE" });
    load();
  }

  const directions = useMemo(() => {
    const set = new Set(items.filter((t) => t.type === "topic").map((t) => t.direction).filter(Boolean));
    return [...set].sort();
  }, [items]);

  const q = query.trim().toLowerCase();
  const filtered = items
    .filter((t) => t.type === tab)
    .filter((t) => (tab === "topic" && dir ? t.direction === dir : true))
    .filter((t) => {
      if (!q) return true;
      return `${t.title} ${t.body} ${t.tags}`.toLowerCase().includes(q);
    });

  function switchTab(key: (typeof TABS)[number]["key"]) {
    setTab(key);
    setDir("");
  }

  return (
    <div>
      <div className="flex items-center justify-between mb-6">
        <h1 className="text-xl font-semibold text-stone-900">选题 · 标题库</h1>
      </div>

      {/* 双 Tab */}
      <div className="flex gap-2 mb-4">
        {TABS.map((t) => (
          <button
            key={t.key}
            onClick={() => switchTab(t.key)}
            className={`px-4 py-2 rounded-lg text-sm ${
              tab === t.key
                ? "bg-stone-800 text-white"
                : "bg-white border border-stone-200 text-stone-600 hover:bg-stone-50"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* 搜索 */}
      <input
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="搜索标题、要点或标签"
        className="w-full max-w-md border border-stone-200 rounded-lg px-3 py-2 text-sm mb-4 bg-white"
      />

      {/* 方向筛选（仅选题 Tab） */}
      {tab === "topic" && directions.length > 0 && (
        <div className="flex flex-wrap gap-2 mb-4">
          <button
            onClick={() => setDir("")}
            className={`px-3 py-1 rounded-full text-sm ${
              !dir ? "bg-stone-800 text-white" : "bg-white border border-stone-200 text-stone-600 hover:bg-stone-50"
            }`}
          >
            全部
          </button>
          {directions.map((d) => (
            <button
              key={d}
              onClick={() => setDir(d)}
              className={`px-3 py-1 rounded-full text-sm ${
                dir === d ? "bg-stone-800 text-white" : "bg-white border border-stone-200 text-stone-600 hover:bg-stone-50"
              }`}
            >
              {d}
            </button>
          ))}
        </div>
      )}

      {filtered.length === 0 ? (
        <p className="text-stone-400 text-sm mt-10 text-center">没有匹配的选题</p>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {filtered.map((t) => {
            const tags = splitTags(t.tags);
            const status = STATUS_FLOW[t.status];
            return (
              <div
                key={t.id}
                className="bg-white rounded-xl border border-stone-200 p-4 hover:shadow-md hover:border-stone-300 transition group"
              >
                <div className="flex items-start justify-between gap-2 mb-2">
                  <div className="flex flex-wrap items-center gap-2">
                    {t.type === "schedule" ? (
                      <>
                        {(t.date || t.weekday) && (
                          <span className="text-xs bg-stone-100 text-stone-600 px-2 py-0.5 rounded-full">
                            {[t.date, t.weekday].filter(Boolean).join(" · ")}
                          </span>
                        )}
                        {t.form && (
                          <span className="text-xs bg-stone-100 text-stone-600 px-2 py-0.5 rounded-full">
                            {t.form}
                          </span>
                        )}
                      </>
                    ) : (
                      t.direction && (
                        <span className="text-xs bg-stone-100 text-stone-600 px-2 py-0.5 rounded-full">
                          {t.direction}
                        </span>
                      )
                    )}
                  </div>
                  <button
                    onClick={() => cycleStatus(t)}
                    className={`shrink-0 text-xs px-2 py-0.5 rounded-full ${status.cls}`}
                    title={`当前「${status.label}」，点击切换`}
                  >
                    {status.label}
                  </button>
                </div>

                <h3 className="font-semibold text-stone-900 leading-snug line-clamp-2 mb-1.5">{t.title}</h3>
                {t.body && <p className="text-xs text-stone-500 leading-relaxed mb-2">{t.body}</p>}

                {t.type === "schedule" && t.slot && (
                  <p className="text-xs text-stone-400 mb-2">建议时段：{t.slot}</p>
                )}

                {tags.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 mb-2">
                    {tags.map((tag) => (
                      <span key={tag} className="text-xs text-stone-400">#{tag}</span>
                    ))}
                  </div>
                )}

                <button
                  onClick={() => remove(t.id)}
                  className="opacity-0 group-hover:opacity-50 text-xs text-red-400"
                >
                  × 删除
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
