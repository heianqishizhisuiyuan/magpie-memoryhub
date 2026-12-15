import { readFileSync } from "node:fs";
import http from "node:http";
import crypto from "node:crypto";
import path from "node:path";

import {
  memoryHubPanelUrl,
  fetchMemoryHubInstances,
  memoryHubAddressOptions,
  normalizeMemoryHubBase,
  normalizePanelUrl,
  gatewayOptions,
  defaultGatewayMode,
  resolveGateway,
  gatewayRoot,
  normalizeUrl,
  configDir,
  readJson,
} from "./gateway.mjs";
import { PROVIDER, listGatewayModels, usableModels, modelError } from "./models.mjs";

let loginHtml;
function loginPage() {
  const asset = (name) => readFileSync(new URL("./web/login." + name, import.meta.url), "utf8");
  // 页面与提交校验共用同一组纯函数，避免密钥复用提示与实际网关不一致。
  return loginHtml ??= asset("html").replace("{{CSS}}", () => asset("css"))
    .replace("{{JS}}", () => [asset("js"), gatewayRoot, normalizeUrl].join("\n"));
}

const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_BODY = 64 * 1024;

export function normalizeUserKey(value) {
  const s = typeof value === "string" ? value.trim() : "";
  if (!s) return { error: "请填写 MemoryHub 用户 Key（MemoryHub 面板 API Keys 页面获取）" };
  if (/\s/.test(s)) return { error: "MemoryHub 用户 Key 不能包含空格" };
  if (s.length < 8) return { error: "MemoryHub 用户 Key 长度至少 8 位" };
  return { key: s };
}

function readExistingAuth() {
  const all = readJson(path.join(configDir(), "plugin-auth.json"), {});
  if (!all || typeof all !== "object") return null;
  const keys = Object.keys(all)
    .filter((k) => k === PROVIDER || k.startsWith(`${PROVIDER}#`))
    .sort((a, b) => (a === PROVIDER ? -1 : b === PROVIDER ? 1 : a < b ? -1 : a > b ? 1 : 0));
  for (const account of keys) {
    const auth = all[account];
    if (!auth || auth.type !== "api" || typeof auth.key !== "string" || !auth.key) continue;
    return {
      account,
      key: auth.key,
      metadata: auth.metadata && typeof auth.metadata === "object" ? auth.metadata : {},
    };
  }
  return null;
}

function prefillOf(existing) {
  const meta = existing?.metadata ?? {};
  const savedBase = meta.anthropicBase;
  return {
    panelUrl: normalizePanelUrl(meta.panelUrl).url || memoryHubPanelUrl(),
    userKeyPresent: Boolean(existing?.key),
    anthropicBase: normalizeMemoryHubBase(savedBase).base || "",
    baseIsManual: savedBase === "manual" || Boolean(meta.manualBase),
    manualBase: normalizeMemoryHubBase(meta.manualBase).base || "",
    clientType: typeof meta.clientType === "string" ? meta.clientType : "",
    instanceId: typeof meta.instanceId === "string" ? meta.instanceId : "",
    gateway: typeof meta.gateway === "string" ? meta.gateway : "",
    manualUrl: normalizeUrl(meta.manualUrl).root || "",
    manualKeyPresent: Boolean(meta.manualKey),
    enabledModels: Array.isArray(meta.enabledModels)
      ? meta.enabledModels.filter((id) => typeof id === "string" && id)
      : [],
  };
}

function sameGateway(inputs, saved) {
  if (inputs.gateway !== saved?.gateway) return false;
  if (inputs.gateway !== "manual") return true;
  const root = normalizeUrl(inputs.manualUrl).root;
  return Boolean(root && root === normalizeUrl(saved.manualUrl).root);
}

function withExistingSecrets(inputs, existing) {
  const out = { ...inputs };
  const saved = existing?.metadata;
  if (!out.userKey?.trim() && existing?.key && saved) {
    const base = (v) => v.anthropicBase === "manual" ? v.manualBase : v.anthropicBase;
    const next = normalizeMemoryHubBase(base(out)).base;
    const old = normalizeMemoryHubBase(base(saved)).base;
    if (next && old && new URL(next).origin === new URL(old).origin) out.userKey = existing.key;
  }
  if (saved && sameGateway(out, saved)) {
    if (out.gateway === "manual" && !out.manualKey?.trim()) out.manualKey = saved.manualKey;
    if (out.enabledModels === undefined) out.enabledModels = saved.enabledModels;
  }
  return out;
}

export function validateLoginInputs(inputs = {}) {
  const userKey = normalizeUserKey(inputs.userKey);
  if (userKey.error) return { ok: false, error: userKey.error };

  const manualBase = inputs.anthropicBase === "manual";
  const base = normalizeMemoryHubBase(manualBase ? inputs.manualBase : inputs.anthropicBase);
  if (base.error) return { ok: false, error: base.error };

  const metadata = {
    anthropicBase: manualBase ? "manual" : base.base,
    ...(manualBase ? { manualBase: base.base } : {}),
  };

  if (typeof inputs.panelUrl === "string" && inputs.panelUrl.trim()) {
    const panel = normalizePanelUrl(inputs.panelUrl);
    if (panel.error) return { ok: false, error: panel.error };
    metadata.panelUrl = panel.url;
  }
  if (typeof inputs.clientType === "string" && inputs.clientType.trim()) {
    metadata.clientType = inputs.clientType.trim().slice(0, 64);
  }
  if (typeof inputs.instanceId === "string" && inputs.instanceId.trim()) {
    metadata.instanceId = inputs.instanceId.trim().slice(0, 128);
  }
  if (!Array.isArray(inputs.enabledModels) || !inputs.enabledModels.length ||
      inputs.enabledModels.some((id) => typeof id !== "string" || !id.trim())) {
    return { ok: false, error: "请至少启用一个有效模型" };
  }
  metadata.enabledModels = [...new Set(inputs.enabledModels.map((id) => id.trim()))];
  metadata.gateway = inputs.gateway || defaultGatewayMode();
  try {
    const gateway = resolveGateway({ metadata: {
      gateway: metadata.gateway, manualUrl: inputs.manualUrl, manualKey: inputs.manualKey,
    } });
    if (gateway.mode === "manual") {
      metadata.manualUrl = gateway.root;
      metadata.manualKey = gateway.key;
    }
    return { ok: true, key: userKey.key, metadata, gateway };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function respond(res, status, data) {
  const html = typeof data === "string";
  const body = html ? data : JSON.stringify(data);
  res.writeHead(status, {
    "content-type": (html ? "text/html" : "application/json") + "; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function fail(res, status, error, refresh = false) {
  respond(res, status, { ok: false, error, refresh });
}

async function readInputs(req, res) {
  if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return fail(res, 415, "Content-Type 必须为 application/json");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY) {
      req.resume();
      return fail(res, 413, "请求内容超过 64 KB，请减少模型数量");
    }
    chunks.push(chunk);
  }
  let data;
  try {
    data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return fail(res, 400, "请求格式不正确");
  }
  if (!data || typeof data !== "object" || Array.isArray(data) ||
      Object.entries(data).some(([k, v]) => k !== "enabledModels" && typeof v !== "string")) {
    return fail(res, 400, "登录参数格式不正确");
  }
  return data;
}

export async function createLoginSession({ panelFetch, modelFetch, existingAuth, signal, status, onValidated, timeoutMs = LOGIN_TIMEOUT_MS } = {}) {
  const route = "/" + crypto.randomBytes(18).toString("hex");
  const existing = existingAuth === undefined ? readExistingAuth() : existingAuth;
  const prefill = prefillOf(existing);
  const choices = gatewayOptions();
  const defaultMode = defaultGatewayMode(choices);
  const result = Promise.withResolvers();
  const lifetime = new AbortController();
  let timer;

  function finish(value, gateway, models) {
    if (lifetime.signal.aborted) return;
    clearTimeout(timer);
    lifetime.abort();
    server.close();
    server.closeAllConnections();
    result.resolve(value);
    if (value.type === "success") onValidated?.(value.key, gateway, models);
  }
  const close = () => finish({ type: "failed", error: "登录已取消" });
  function wait(cancel) {
    if (cancel?.aborted) close();
    else cancel?.addEventListener("abort", close, { once: true, signal: lifetime.signal });
    return result.promise;
  }

  const server = http.createServer(async (req, res) => {
    const request = new AbortController();
    res.once("close", () => request.abort());
    try {
      const { pathname, searchParams } = new URL(req.url, "http://127.0.0.1");
      if (req.method === "GET" && pathname === route) return respond(res, 200, loginPage());
      if (req.method === "GET" && pathname === route + "/options") {
        return respond(res, 200, { prefill, gatewayOptions: choices, defaultGateway: defaultMode, status });
      }
      if (req.method === "GET" && pathname === route + "/addresses") {
        const panel = normalizePanelUrl(searchParams.get("panelUrl"));
        if (panel.error) return fail(res, 400, panel.error);
        try {
          const instances = await fetchMemoryHubInstances(panel.url, panelFetch, request.signal);
          const addresses = memoryHubAddressOptions(instances);
          return respond(res, 200, { ok: true, panelUrl: panel.url, addresses });
        } catch (err) {
          const why = err.name === "TimeoutError" ? "响应超时（6 秒）"
            : err instanceof SyntaxError ? "返回内容不是有效的 JSON" : err.message;
          return fail(res, 502, "无法从 MemoryHub 面板获取接入地址：" + why);
        }
      }
      const submit = pathname === route + "/submit";
      if (req.method !== "POST" || ![route + "/models", route + "/cancel", route + "/submit"].includes(pathname)) {
        return fail(res, 404, "not found");
      }
      const inputs = await readInputs(req, res);
      if (!inputs) return;
      if (pathname === route + "/cancel") {
        res.once("finish", close);
        return respond(res, 200, { ok: true });
      }
      inputs.gateway ||= defaultMode;
      const merged = withExistingSecrets(inputs, existing);
      const checked = submit ? validateLoginInputs(merged) : null;
      if (submit && !checked.ok) return fail(res, 400, checked.error);
      let gateway, models;
      try {
        gateway = checked?.gateway ?? resolveGateway({ metadata: merged });
        models = usableModels(await listGatewayModels(gateway, { signal: request.signal, fetchFn: modelFetch }));
      } catch (err) {
        return fail(res, 502, "无法从网关获取模型列表：" + modelError(err), true);
      }
      if (request.signal.aborted || lifetime.signal.aborted) return;
      if (!submit) {
        const preview = models.map(({ id, name, display_name, owned_by }) => ({
          id, name: String(display_name || name || id),
          group: String(owned_by || (id.includes("/") && id.split("/")[0]) || "其他"),
        }));
        return respond(res, 200, { ok: true, total: preview.length, models: preview,
          sameGateway: sameGateway(merged, existing?.metadata), root: gateway.root, status });
      }
      const available = new Set(models.map((item) => item.id));
      if (!available.size || checked.metadata.enabledModels.some((id) => !available.has(id))) {
        return fail(res, 409, "所选模型已不可用，请刷新模型列表后重新选择", true);
      }
      // 等成功响应写完再关闭连接，避免浏览器把已保存的配置报成网络错误。
      res.once("finish", () => finish({ type: "success", key: checked.key, metadata: checked.metadata }, gateway, models));
      respond(res, 200, { ok: true });
    } catch {
      if (!res.headersSent && !res.destroyed) fail(res, 500, "本机登录服务处理失败，请重新登录");
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const url = "http://127.0.0.1:" + server.address().port + route;
  timer = setTimeout(() => finish({ type: "failed", error: "登录超时（5 分钟），请重新登录" }), timeoutMs);
  timer.unref();
  wait(signal);
  return { url, close, wait };
}
