// 通用「OpenAI 兼容」聊天客户端
// 优先走自建模型（Ollama / vLLM / LM Studio 都兼容 /v1/chat/completions）
// 没配 LLM_BASE_URL 时回落到火山方舟，保证功能在没有自建模型时也能跑

export type LlmMessage = { role: "system" | "user" | "assistant"; content: string };

type ChatOptions = {
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
};

const ARK_BASE = "https://ark.cn-beijing.volces.com/api/v3";

function resolveEndpoint(): { url: string; key: string; model: string; label: string } | null {
  const base = (process.env.LLM_BASE_URL || "").trim().replace(/\/+$/, "");
  if (base) {
    return {
      url: base.endsWith("/chat/completions") ? base : `${base}/chat/completions`,
      key: process.env.LLM_API_KEY || "ollama",
      model: process.env.LLM_MODEL || "qwen2.5:3b",
      label: `self:${process.env.LLM_MODEL || "qwen2.5:3b"}`,
    };
  }
  const arkKey = process.env.ARK_API_KEY || "";
  if (arkKey) {
    // 没单独配对话模型时，复用视觉那套模型（方舟的 doubao-seed / 视觉模型大多也支持纯文本对话）
    const arkModel = process.env.ARK_CHAT_MODEL || process.env.ARK_MODEL || "doubao-pro-32k";
    return {
      url: `${ARK_BASE}/chat/completions`,
      key: arkKey,
      model: arkModel,
      label: `ark:${arkModel}`,
    };
  }
  return null;
}

export function llmReady(): boolean {
  return resolveEndpoint() !== null;
}

export function llmLabel(): string {
  return resolveEndpoint()?.label ?? "未配置";
}

export async function chat(messages: LlmMessage[], opts: ChatOptions = {}): Promise<string> {
  const target = resolveEndpoint();
  if (!target) throw new Error("没有可用的模型：请配置 LLM_BASE_URL（自建）或 ARK_API_KEY（方舟）");

  const res = await fetch(target.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${target.key}`,
    },
    signal: AbortSignal.timeout(opts.timeoutMs ?? 90_000),
    body: JSON.stringify({
      model: target.model,
      messages,
      temperature: opts.temperature ?? 0.85, // 选题要发散，温度偏高
      max_tokens: opts.maxTokens ?? 2000,
      stream: false,
    }),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`模型返回 ${res.status}：${detail.slice(0, 200)}`);
  }

  const data = await res.json();
  const text = data?.choices?.[0]?.message?.content;
  if (typeof text === "string" && text.trim()) return text.trim();
  throw new Error("模型没有返回内容");
}

/** 从模型输出里抠出 JSON 数组/对象，兼容 ```json 包裹、前后废话 */
export function extractJson<T>(raw: string): T | null {
  const cleaned = raw.replace(/```json/gi, "```");
  const candidates: string[] = [];
  const fence = cleaned.match(/```([\s\S]*?)```/);
  if (fence) candidates.push(fence[1]);
  candidates.push(cleaned);

  for (const c of candidates) {
    const arr = c.match(/\[[\s\S]*\]/);
    if (arr) {
      try {
        return JSON.parse(arr[0]) as T;
      } catch {}
    }
    const obj = c.match(/\{[\s\S]*\}/);
    if (obj) {
      try {
        return JSON.parse(obj[0]) as T;
      } catch {}
    }
  }
  return null;
}
