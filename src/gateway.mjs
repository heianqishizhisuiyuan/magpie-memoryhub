import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PROVIDER = "magpie-memoryhub";

export const MEMORYHUB_CLIENTS = [
  { id: "codebuddy", label: "CodeBuddy", path: (id) => `/codebuddy/${id}` },
  { id: "claude-code", label: "Claude Code", path: (id) => `/claude-code/${id}` },
  { id: "workbuddy", label: "WorkBuddy", path: (id) => `/workbuddy/${id}` },
  { id: "codex", label: "Codex", path: (id) => `/codex/${id}` },
  { id: "dsh", label: "DeepSeek Harness (dsh)", path: (id) => `/dsh/${id}` },
  { id: "opencode", label: "OpenCode", path: (id) => `/opencode/${id}` },
  { id: "openclaw", label: "OpenClaw", path: (id) => `/openclaw/${id}` },
  { id: "hermes", label: "Hermes", path: (id) => `/hermes/${id}` },
  { id: "pi", label: "Pi", path: (id) => `/pi/${id}/v1` },
];

export function memoryHubPanelUrl() {
  const raw = String(process.env.MEMORYHUB_PANEL_URL || "").trim();
  if (!raw) return "";
  const panel = normalizePanelUrl(raw);
  return panel.error ? raw.replace(/\/+$/, "") : panel.url;
}

// 登录时用户下拉选择的接入地址；没有保存时回退环境变量。
export function memoryHubBase(auth) {
  const metadata = auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {};
  let raw = "";
  if (metadata.anthropicBase === "manual") raw = metadata.manualBase || "";
  else if (typeof metadata.anthropicBase === "string" && metadata.anthropicBase.trim()) {
    raw = metadata.anthropicBase;
  }
  if (!String(raw).trim()) raw = process.env.MEMORYHUB_ANTHROPIC_BASE || "";
  raw = String(raw).trim().replace(/\/+$/, "");
  if (!raw) return "";
  // @ai-sdk/anthropic 在 base 后拼 /messages，而入口实际路径是 .../v1/messages。
  return /\/v1$/i.test(raw) ? raw : `${raw}/v1`;
}

export function normalizeMemoryHubBase(value) {
  const s = String(value ?? "").trim();
  if (!s) return { error: "请填写 MemoryHub 接入地址（MemoryHub 面板里可复制）" };
  if (/\s/.test(s)) return { error: "MemoryHub 接入地址不能包含空格" };
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    return { error: "地址格式不正确，请填写 http:// 或 https:// 开头的地址" };
  }
  if (!/^https?:$/.test(parsed.protocol)) {
    return { error: "地址必须以 http:// 或 https:// 开头" };
  }
  return { base: s.replace(/\/+$/, "") };
}

export function normalizePanelUrl(value) {
  const s = String(value ?? "").trim();
  if (!s) return { error: "请填写 MemoryHub 面板地址，例如 http://<memoryhub-host>:8125" };
  if (/\s/.test(s)) return { error: "MemoryHub 面板地址不能包含空格" };
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    return { error: "MemoryHub 面板地址格式不正确，请填写 http:// 或 https:// 开头的地址" };
  }
  if (!/^https?:$/.test(parsed.protocol)) {
    return { error: "MemoryHub 面板地址必须以 http:// 或 https:// 开头" };
  }
  let pathname = parsed.pathname.replace(/\/+$/, "");
  pathname = pathname.replace(/\/api\/v1\/meta\/instances$/i, "");
  const url = `${parsed.origin}${pathname}`.replace(/\/+$/, "");
  return { url };
}

// 从 MemoryHub 面板读取实例。面板地址由用户配置，不写死具体部署 IP。
export async function fetchMemoryHubInstances(panelUrl, fetchFn = globalThis.fetch) {
  const panel = normalizePanelUrl(panelUrl);
  if (panel.error) throw new Error(panel.error);
  const signal = typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(6000) : undefined;
  const res = await fetchFn(`${panel.url}/api/v1/meta/instances`, {
    headers: { accept: "application/json" },
    signal,
  });
  if (!res.ok) throw new Error(`MemoryHub 面板返回 HTTP ${res.status}`);
  const body = await res.json();
  return Array.isArray(body?.instances) ? body.instances : [];
}

// 按面板同样规则，为每个实例生成全部客户端接入地址。
export function memoryHubAddressOptions(instances = []) {
  const options = [];
  const seen = new Set();
  for (const item of instances) {
    const proxy = String(item?.proxy_endpoint ?? item?.gateway_endpoint ?? "")
      .trim()
      .replace(/\/+$/, "");
    const instanceId = String(item?.instance_id ?? item?.id ?? "").trim();
    if (!proxy || !instanceId) continue;
    const instanceName = String(item?.instance_name ?? item?.name ?? instanceId);
    for (const client of MEMORYHUB_CLIENTS) {
      const base = `${proxy}${client.path(instanceId)}`;
      if (seen.has(base)) continue;
      seen.add(base);
      options.push({
        label: `${client.label} · ${instanceName} · ${base}`,
        value: base,
        clientType: client.id,
        clientLabel: client.label,
        instanceId,
        instanceName,
      });
    }
  }
  return options;
}

export function configDir() {
  return (
    process.env.MAGPIE_CONFIG_DIR ||
    path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "magpie")
  );
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

// 把用户填的各种网关写法归一成根地址：补 http://、去掉尾部 API 路径。
export function gatewayRoot(raw) {
  let s = String(raw ?? "").trim();
  if (!s) return "";
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  s = s.replace(/\/+$/, "");
  const suffixes = [
    "/v1/messages/count_tokens",
    "/v1/chat/completions",
    "/v1/messages",
    "/v1/responses",
    "/v1/models",
    "/chat/completions",
    "/messages",
    "/models",
    "/v1",
  ];
  for (const suffix of suffixes) {
    if (s.toLowerCase().endsWith(suffix)) {
      s = s.slice(0, -suffix.length);
      break;
    }
  }
  return s.replace(/\/+$/, "");
}

export function normalizeUrl(value) {
  const s = String(value ?? "").trim();
  if (!s) return { error: "请填写模型服务地址，如 http://192.168.1.10:3425" };
  if (/\s/.test(s)) return { error: "模型服务地址不能包含空格" };
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    return { error: "模型服务地址格式不正确，请填写 http:// 或 https:// 开头的地址" };
  }
  if (!/^https?:$/.test(parsed.protocol)) {
    return { error: "模型服务地址必须以 http:// 或 https:// 开头" };
  }
  const root = gatewayRoot(s);
  if (!root) return { error: "模型服务地址格式不正确" };
  return { root };
}

export function normalizeKey(value) {
  const s = String(value ?? "").trim();
  if (!s) return { error: "请填写模型服务密钥" };
  if (/\s/.test(s)) return { error: "模型服务密钥不能包含空格" };
  if (s.length < 8) return { error: "模型服务密钥长度至少 8 位" };
  return { key: s };
}

export function gatewayPort() {
  const gateway = readJson(path.join(configDir(), "gateway.json"), {});
  const addr = String(gateway?.addr ?? "");
  const match = addr.match(/:(\d+)\s*$/);
  const port = match ? Number(match[1]) : 3425;
  const hostPart = addr.replace(/:(\d+)\s*$/, "").replace(/^\[|\]$/g, "");
  const wildcard =
    !hostPart ||
    hostPart === "::" ||
    hostPart === "0.0.0.0";
  const loopback =
    hostPart === "127.0.0.1" || hostPart === "::1" || hostPart === "localhost";
  return { port, host: wildcard || loopback ? "" : hostPart, loopbackOnly: loopback };
}

function privateRank(ip) {
  if (ip.startsWith("192.168.")) return 0;
  if (ip.startsWith("10.")) return 1;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return 2;
  return 3;
}

function lanAddressEntries() {
  const out = [];
  const seen = new Set();
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const addr of addrs || []) {
      if (addr.family !== "IPv4" || addr.internal) continue;
      if (addr.address.startsWith("169.254.")) continue;
      if (seen.has(addr.address)) continue;
      seen.add(addr.address);
      out.push({ address: addr.address, name: String(name || "") });
    }
  }
  return out.sort((a, b) => privateRank(a.address) - privateRank(b.address));
}

export function lanAddresses() {
  return lanAddressEntries().map((item) => item.address);
}

function localKeys() {
  const dir = configDir();
  const settings = readJson(path.join(dir, "settings.json"), {});
  const callerKeys = readJson(path.join(dir, "caller-keys.json"), []);
  const keys = [];
  const seen = new Set();
  if (Array.isArray(callerKeys)) {
    for (const item of callerKeys) {
      if (!item || typeof item.secret !== "string" || !item.secret) continue;
      if (seen.has(item.secret)) continue;
      seen.add(item.secret);
      keys.push({
        id: String(item.id ?? item.name ?? keys.length),
        name: String(item.name ?? "Magpie"),
        lan: item.lan === true,
        secret: item.secret,
      });
    }
  }
  if (typeof settings?.lanKey === "string" && settings.lanKey && !seen.has(settings.lanKey)) {
    keys.push({ id: "lan", name: "Magpie (LAN)", lan: true, secret: settings.lanKey });
  }
  keys.sort((a, b) => Number(b.lan) - Number(a.lan));
  return { keys, lanOn: settings?.lan !== false };
}

function buildLocalGateways() {
  const { keys, lanOn } = localKeys();
  const { port, host, loopbackOnly } = gatewayPort();
  const loopback = `http://127.0.0.1:${port}`;
  if (!lanOn) {
    return { available: false, reason: "未开启局域网共享", port, loopback, items: [] };
  }
  if (!keys.length) {
    return { available: false, reason: "未找到本机网关 key（请开启局域网共享）", port, loopback, items: [] };
  }
  if (loopbackOnly) {
    return { available: false, reason: "本机网关仅监听回环地址，远端无法回连", port, loopback, items: [] };
  }
  const entries = host
    ? [{ root: `http://${host}:${port}`, name: "" }]
    : lanAddressEntries().map((item) => ({ root: `http://${item.address}:${port}`, name: item.name }));
  if (!entries.length) {
    return { available: false, reason: "未检测到可用的局域网 IP", port, loopback, items: [] };
  }
  const items = entries.map((entry) => ({
    available: true,
    root: entry.root,
    interfaceName: entry.name,
    port,
    key: keys[0].secret,
    keyName: keys[0].name,
    keys,
    loopback,
  }));
  return { available: true, port, loopback, items };
}

export function localGatewayInfos() {
  return buildLocalGateways().items;
}

export function localGatewayInfo() {
  const state = buildLocalGateways();
  if (!state.available) {
    return { available: false, reason: state.reason, port: state.port, loopback: state.loopback };
  }
  const first = state.items[0];
  return {
    available: true,
    root: first.root,
    port: first.port,
    key: first.key,
    keyName: first.keyName,
    keys: first.keys,
    loopback: first.loopback,
  };
}

export function remoteGateways() {
  const providers = readJson(path.join(configDir(), "providers.json"), {});
  const list = Array.isArray(providers?.providers) ? providers.providers : [];
  const out = [];
  for (const item of list) {
    if (!item || item.preset !== "remote-magpie") continue;
    const root = gatewayRoot(item.anthropic || item.chat || item.responses || item.url || "");
    const key = typeof item.key === "string" ? item.key.trim() : "";
    if (!root || !key) continue;
    out.push({
      id: String(item.id ?? item.name ?? out.length),
      name: String(item.name || item.id || "Remote Magpie"),
      root,
      key,
    });
  }
  return out;
}

export function gatewayOptions() {
  const options = [];
  const locals = localGatewayInfos();
  locals.forEach((local, index) => {
    const label = local.interfaceName
      ? `本机 Magpie 模型服务 · ${local.interfaceName} · ${local.root}`
      : `本机 Magpie 模型服务（自动）· ${local.root}`;
    options.push({
      label,
      value: index === 0 ? "local" : `local:${local.root}`,
      hint: `使用本机局域网密钥：${local.keyName}`,
    });
  });
  for (const remote of remoteGateways()) {
    options.push({
      label: `远程 Magpie · ${remote.name} · ${remote.root}`,
      value: `remote:${remote.id}`,
      hint: "使用本机已配置的 Remote magpie",
    });
  }
  options.push({
    label: "手动填写（任意模型服务地址和 API Key）",
    value: "manual",
    hint: "适用于任意模型服务或自定义网关",
  });
  return options;
}

export function defaultGatewayMode() {
  const options = gatewayOptions();
  const local = options.find((o) => o.value === "local" || o.value.startsWith("local:"));
  return local ? local.value : options[0]?.value ?? "manual";
}

export function resolveGateway(auth) {
  const metadata = auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {};
  const mode =
    typeof metadata.gateway === "string" && metadata.gateway
      ? metadata.gateway
      : defaultGatewayMode();
  const loopback = `http://127.0.0.1:${gatewayPort().port}`;

  if (mode === "manual") {
    const url = normalizeUrl(metadata.manualUrl);
    if (url.error) throw new Error(`模型服务配置无效：${url.error}。请重新登录 MemoryHub 插件并填写模型服务地址和密钥。`);
    const key = normalizeKey(metadata.manualKey);
    if (key.error) throw new Error(`模型服务配置无效：${key.error}。请重新登录 MemoryHub 插件并填写模型服务地址和密钥。`);
    return { mode, root: url.root, key: key.key, loopback };
  }

  if (mode.startsWith("remote:")) {
    const id = mode.slice("remote:".length);
    const live = remoteGateways().find((item) => item.id === id);
    if (live) return { mode, root: live.root, key: live.key, loopback };
    if (typeof metadata.pUrl === "string" && typeof metadata.pApiKey === "string") {
      const url = normalizeUrl(metadata.pUrl);
      const key = normalizeKey(metadata.pApiKey);
      if (!url.error && !key.error) return { mode, root: url.root, key: key.key, loopback };
    }
    throw new Error(`未找到远程 Magpie 模型服务「${id}」，请重新登录 MemoryHub 插件并重新选择模型服务来源。`);
  }

  if (mode.startsWith("local:")) {
    const wanted = mode.slice("local:".length);
    const local = localGatewayInfos().find((item) => item.root === wanted);
    if (local) return { mode, root: local.root, key: local.key, loopback: local.loopback };
    throw new Error(`未找到本机 Magpie 模型服务地址「${wanted}」，请重新登录 MemoryHub 插件并重新选择模型服务来源。`);
  }

  const local = localGatewayInfo();
  if (!local.available) {
    throw new Error(
      `无法使用本机 Magpie 模型服务：${local.reason}。请开启局域网共享并保持 Magpie 运行，或重新登录 MemoryHub 插件选择手动填写模型服务地址和密钥。`,
    );
  }
  return { mode: "local", root: local.root, key: local.key, loopback: local.loopback };
}

function isOwnProviderName(name) {
  const s = String(name ?? "");
  // 过滤新 provider id 以及旧版本插件/手动 provider 重名时产生的名字。
  return s === PROVIDER || /^(?:memoryhub|memoryhub-plugin(?:-\d+)?)$/i.test(s);
}

// 自身 provider 模型和路由组都可能把请求导回 memoryhub，形成回环，全部过滤。
export function isOwnOrRoutingGroup(model) {
  const id = String(model?.id ?? "");
  const owner = String(model?.owned_by ?? "");
  if (isOwnProviderName(owner)) return true;
  if (isOwnProviderName(id.split("/")[0])) return true;
  if (/routing group/i.test(String(model?.magpie_label ?? ""))) return true;
  if (/^auto\//.test(id)) return true;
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

export async function listGatewayModels(gateway) {
  const fetchFn = globalThis.fetch;
  async function getModels(base, headers) {
    const res = await fetchFn(`${base}/v1/models`, { headers });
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

  if (gateway.mode === "local") {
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

export function fallbackModels(models, why) {
  const out = { ...(models || {}) };
  out[Symbol.for("magpie.fellBack")] = true;
  out[Symbol.for("magpie.fellBackWhy")] = why;
  return out;
}
