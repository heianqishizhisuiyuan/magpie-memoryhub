export const PROVIDER = "magpie-memoryhub";

// 自身模型和路由组都可能把请求转回 MemoryHub，形成回环。
export function isOwnOrRoutingGroup(model) {
  const id = String(model?.id ?? "").trim();
  const owner = String(model?.owned_by ?? "").trim();
  if (owner === PROVIDER || id.split("/")[0] === PROVIDER) return true;
  if (/routing group/i.test(String(model?.magpie_label ?? ""))) return true;
  if (/^auto\//i.test(id)) return true;
  return false;
}

export function mapModel(raw) {
  const id = String(raw?.id ?? "");
  const context = Number(raw.context_window ?? raw.context_length ?? raw.limit?.context ?? 0) || undefined;
  const output = Number(raw.max_output_tokens ?? raw.limit?.output ?? 0) || undefined;
  const inputModalities = Array.isArray(raw.modalities?.input)
    ? raw.modalities.input
    : Array.isArray(raw.modalities)
      ? raw.modalities
      : ["text"];
  const reasoning = raw.reasoning === true;
  const attachment = inputModalities.some((m) => m === "image" || m === "pdf" || m === "file");
  const toolCall = raw.tool_call !== false;

  const model = {
    id,
    name: String(raw.display_name || raw.name || id),
    tool_call: toolCall,
    reasoning,
    attachment,
    modalities: { input: inputModalities, output: ["text"] },
    capabilities: {
      reasoning,
      toolcall: toolCall,
      attachment,
      input: Object.fromEntries(inputModalities.map((m) => [m, true])),
    },
  };

  if (context || output) {
    model.limit = {
      ...(context ? { context } : {}),
      ...(output ? { output } : {}),
    };
  }

  const levels = Array.isArray(raw.reasoning_levels)
    ? raw.reasoning_levels
    : Array.isArray(raw.supported_reasoning_levels)
      ? raw.supported_reasoning_levels.map((item) => item?.effort).filter(Boolean)
      : [];
  if (levels.length) {
    model.variants = Object.fromEntries(levels.map((level) => [String(level), {}]));
  }

  if (context && context >= 1000000) model.tag = "1M context";

  if (raw.pricing && typeof raw.pricing === "object") {
    const num = (v) => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? n : undefined;
    };
    const input = num(raw.pricing.prompt);
    const out = num(raw.pricing.completion);
    if (input !== undefined && out !== undefined) {
      model.cost = { input: input * 1e6, output: out * 1e6 };
      const read = num(raw.pricing.input_cache_read);
      const write = num(raw.pricing.input_cache_write);
      if (read !== undefined || write !== undefined) {
        model.cost.cache = {
          ...(read !== undefined ? { read: read * 1e6 } : {}),
          ...(write !== undefined ? { write: write * 1e6 } : {}),
        };
      }
    }
  }

  return model;
}

export async function listGatewayModels(gateway, { signal, fetchFn = globalThis.fetch } = {}) {
  // 两次本机请求共用一个截止时间，不影响实际推理。
  const timeout = AbortSignal.timeout(8000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  async function getModels(base, headers) {
    const res = await fetchFn(`${base}/v1/models`, { headers, signal: deadline });
    if (!res.ok) {
      const err = new Error(`网关模型列表请求失败：HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const body = await res.json();
    if (Array.isArray(body?.data)) return body.data;
    if (Array.isArray(body?.models)) return body.models;
    return [];
  }

  if (/^local(?::|$)/.test(gateway.mode)) {
    try {
      return await getModels(gateway.loopback, {});
    } catch (err) {
      if ((err?.status === 401 || err?.status === 403) && gateway.key) {
        return getModels(gateway.loopback, { authorization: `Bearer ${gateway.key}` });
      }
      throw err;
    }
  }
  return getModels(gateway.root, { authorization: `Bearer ${gateway.key}` });
}

export function usableModels(raw, enabled) {
  const allowed = Array.isArray(enabled) ? new Set(enabled) : null;
  const models = new Map();
  if (!Array.isArray(raw)) return [];
  for (const item of raw) {
    if (typeof item?.id !== "string" || !item.id.trim() || isOwnOrRoutingGroup(item)) continue;
    const id = item.id.trim();
    if (!allowed || allowed.has(id)) models.set(id, { ...item, id });
  }
  return [...models.values()];
}

export function modelError(err) {
  if (err instanceof SyntaxError) return "网关返回的模型列表不是有效的 JSON";
  return err?.name === "TimeoutError" ? "模型网关响应超时（8 秒）" : err?.message || String(err);
}

export function fallbackModels(models, why, enabled) {
  const cached = Object.entries(models ?? {})
    .filter(([id, model]) => model && typeof model === "object" && (!model.id || model.id === id))
    .map(([id, model]) => ({ ...model, id }));
  const out = Object.fromEntries(usableModels(cached, enabled).map((model) => [model.id, model]));
  out[Symbol.for("magpie.fellBack")] = true;
  out[Symbol.for("magpie.fellBackWhy")] = why;
  return out;
}
