import http from "node:http";
import crypto from "node:crypto";
import path from "node:path";

import {
  PROVIDER,
  memoryHubPanelUrl,
  fetchMemoryHubInstances,
  memoryHubAddressOptions,
  normalizeMemoryHubBase,
  normalizePanelUrl,
  gatewayOptions,
  defaultGatewayMode,
  resolveGateway,
  normalizeUrl,
  normalizeKey,
  listGatewayModels,
  mapModel,
  isOwnOrRoutingGroup,
  configDir,
  readJson,
} from "./gateway.mjs";

const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_BODY = 64 * 1024;

export function normalizeUserKey(value) {
  const s = String(value ?? "").trim();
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
  const savedBase = typeof meta.anthropicBase === "string" ? meta.anthropicBase : "";
  return {
    panelUrl:
      typeof meta.panelUrl === "string" && meta.panelUrl
        ? meta.panelUrl
        : memoryHubPanelUrl(),
    userKeyPresent: Boolean(existing?.key),
    anthropicBase: savedBase === "manual" ? "" : savedBase,
    baseIsManual: savedBase === "manual" || Boolean(meta.manualBase),
    manualBase: typeof meta.manualBase === "string" ? meta.manualBase : "",
    clientType: typeof meta.clientType === "string" ? meta.clientType : "",
    instanceId: typeof meta.instanceId === "string" ? meta.instanceId : "",
    gateway: typeof meta.gateway === "string" ? meta.gateway : "",
    manualUrl: typeof meta.manualUrl === "string" ? meta.manualUrl : "",
    manualKeyPresent: Boolean(meta.manualKey),
    enabledModels: Array.isArray(meta.enabledModels)
      ? meta.enabledModels.filter((id) => typeof id === "string" && id)
      : [],
  };
}

function withExistingSecrets(inputs, existing) {
  const out = { ...(inputs || {}) };
  if (!String(out.userKey ?? "").trim() && existing?.key) out.userKey = existing.key;
  if (out.gateway === "manual" && !String(out.manualKey ?? "").trim() && existing?.metadata?.manualKey) {
    const nextRoot = normalizeUrl(out.manualUrl).root;
    const oldRoot = normalizeUrl(existing.metadata.manualUrl || "").root;
    if (nextRoot && nextRoot === oldRoot) out.manualKey = existing.metadata.manualKey;
  }
  if (!Array.isArray(out.enabledModels) && Array.isArray(existing?.metadata?.enabledModels)) {
    out.enabledModels = existing.metadata.enabledModels;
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
  if (Array.isArray(inputs.enabledModels) && inputs.enabledModels.length) {
    const enabledModels = [...new Set(inputs.enabledModels
      .filter((id) => typeof id === "string")
      .map((id) => id.trim())
      .filter(Boolean))].slice(0, 500);
    if (enabledModels.length) metadata.enabledModels = enabledModels;
  }

  const gatewayMode =
    typeof inputs.gateway === "string" && inputs.gateway ? inputs.gateway : defaultGatewayMode();
  metadata.gateway = gatewayMode;

  if (gatewayMode === "manual") {
    const url = normalizeUrl(inputs.manualUrl);
    if (url.error) return { ok: false, error: url.error };
    const key = normalizeKey(inputs.manualKey);
    if (key.error) return { ok: false, error: key.error };
    metadata.manualUrl = url.root;
    metadata.manualKey = key.key;
  }

  try {
    resolveGateway({ metadata });
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
  return { ok: true, key: userKey.key, metadata };
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      if (size > limit) return;
      size += chunk.length;
      if (size > limit) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const LOGIN_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>登录 MemoryHub</title>
<style>
:root{color-scheme:light dark;--bg:#eef3fb;--bg-glow:#dbeafe;--card:#ffffff;--text:#0f172a;--muted:#64748b;--line:#e2e8f0;--soft:#f8fafc;--soft-2:#f1f5f9;--primary:#2563eb;--primary-hover:#1d4ed8;--primary-soft:#eff6ff;--accent:#0891b2;--err:#dc2626;--ok:#059669;--warn:#b45309;--warn-bg:#fffbeb;--err-bg:#fef2f2;--ok-bg:#ecfdf5;--shadow:0 24px 70px rgba(15,23,42,.10),0 2px 8px rgba(15,23,42,.04)}
@media (prefers-color-scheme:dark){:root{--bg:#060b16;--bg-glow:#172554;--card:#0f172a;--text:#e2e8f0;--muted:#94a3b8;--line:#1e293b;--soft:#0b1220;--soft-2:#111c31;--primary:#60a5fa;--primary-hover:#93c5fd;--primary-soft:#172554;--accent:#22d3ee;--err:#f87171;--ok:#34d399;--warn:#fbbf24;--warn-bg:#2b2108;--err-bg:#2b1214;--ok-bg:#08251b;--shadow:0 24px 70px rgba(0,0,0,.45)}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:32px 16px;background:radial-gradient(1100px 480px at 50% -12%,var(--bg-glow),transparent 62%),radial-gradient(720px 360px at 100% 100%,color-mix(in srgb,var(--accent) 12%,transparent),transparent 70%),var(--bg);color:var(--text);font-family:system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;line-height:1.55;font-size:14px}
.card{width:min(720px,100%);background:var(--card);border:1px solid color-mix(in srgb,var(--line) 80%,transparent);border-radius:22px;padding:30px;box-shadow:var(--shadow)}
.head{display:flex;gap:14px;align-items:center;margin-bottom:20px}
.badge{width:46px;height:46px;flex:0 0 46px;border-radius:14px;display:flex;align-items:center;justify-content:center;background:linear-gradient(135deg,var(--primary),var(--accent));color:#fff;font-weight:800;font-size:14px;letter-spacing:.6px;box-shadow:0 8px 18px color-mix(in srgb,var(--primary) 28%,transparent)}
h1{font-size:23px;margin:0 0 2px;line-height:1.25;letter-spacing:-.2px}
.sub{margin:0;color:var(--muted);font-size:13px}
.section{padding:18px;margin-top:12px;border:1px solid var(--line);border-radius:16px;background:var(--soft)}
.section:first-of-type{margin-top:0}
.sec-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:14px}
.sec-title{display:flex;align-items:center;gap:9px;font-weight:700;font-size:14px;letter-spacing:.1px}
.sec-no{width:24px;height:24px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;background:var(--primary-soft);border:1px solid color-mix(in srgb,var(--primary) 22%,transparent);color:var(--primary);font-size:11px;font-weight:700}
.field+.field{margin-top:15px}
#manualGatewayFields{margin-top:14px}
.preview+.field{margin-top:12px}
label{display:block;font-size:12px;font-weight:600;color:var(--muted);margin-bottom:6px;letter-spacing:.1px}
.input-wrap{display:flex;gap:8px;align-items:stretch}
.input-wrap input{flex:1;min-width:0}
.input-wrap .btn{flex:0 0 auto}
input,select{width:100%;padding:10px 13px;border:1px solid var(--line);border-radius:10px;background:var(--card);color:var(--text);font-size:13.5px;min-height:42px;transition:border-color .15s,box-shadow .15s,background .15s}
select{appearance:none;-webkit-appearance:none;cursor:pointer;padding-right:38px;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='%2364748b' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 12px center;background-size:16px}
select:hover{background-color:var(--soft)}
select option{background:var(--card);color:var(--text)}
input:hover,select:hover{border-color:color-mix(in srgb,var(--muted) 38%,var(--line))}
input:focus,select:focus{outline:none;border-color:var(--primary);box-shadow:0 0 0 3px color-mix(in srgb,var(--primary) 16%,transparent)}
input::placeholder{color:var(--muted);opacity:.7}
input[disabled],select[disabled]{opacity:.6;cursor:not-allowed}
[hidden]{display:none!important}
.help{font-size:11.5px;line-height:1.6;color:var(--muted);margin-top:6px}
.help a{color:var(--primary);text-decoration:none}
.help a:hover{text-decoration:underline}
.row-split{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:7px;border:1px solid var(--line);border-radius:10px;background:var(--card);color:var(--text);padding:9px 14px;font-size:13px;font-weight:600;cursor:pointer;white-space:nowrap;min-height:42px;transition:border-color .15s,color .15s,background .15s,box-shadow .15s}
.btn:hover{border-color:var(--primary);color:var(--primary);background:var(--primary-soft)}
.btn:disabled{opacity:.55;cursor:not-allowed}
.btn-primary{width:100%;border:0;border-radius:12px;background:linear-gradient(135deg,var(--primary),color-mix(in srgb,var(--primary) 68%,#4f46e5));color:#fff;font-size:14.5px;font-weight:700;padding:12px 16px;margin-top:18px;min-height:48px;box-shadow:0 10px 22px color-mix(in srgb,var(--primary) 25%,transparent)}
.btn-primary:hover{filter:brightness(1.04);color:#fff;background:linear-gradient(135deg,var(--primary),color-mix(in srgb,var(--primary) 68%,#4f46e5))}
.btn-primary:disabled{background:var(--primary);color:#fff}
.btn-small{min-height:34px;padding:5px 10px;font-size:12px;border-radius:9px}
.preview{margin-top:9px;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:var(--card);display:flex;gap:10px;align-items:center}
.preview code{flex:1;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;word-break:break-all;color:var(--text)}
.summary-card{margin-top:10px;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:var(--card);font-size:12px}
.summary-row{display:flex;align-items:baseline;gap:10px;padding:3px 0}
.summary-row span:first-child{color:var(--muted);flex:0 0 88px}
.summary-row code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;word-break:break-all}
.models-toolbar{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px}
.models-summary{font-size:12px;color:var(--muted)}
details.models{border:1px solid var(--line);border-radius:12px;background:var(--card);overflow:hidden}
details.models summary{padding:12px 14px;cursor:pointer;font-size:13px;font-weight:600;user-select:none}
.models-body{padding:12px;border-top:1px solid var(--line)}
.models-body>input{margin:0 0 10px}
.models-actions{display:flex;align-items:center;gap:8px;margin:0 0 10px}
.models-actions .models-summary{margin-right:auto}
.model-list{display:flex;flex-direction:column;gap:6px;max-height:260px;overflow:auto;overflow-x:hidden;padding:8px;border:1px solid var(--line);border-radius:12px;background:var(--soft)}
.model-row{display:flex;align-items:center;gap:10px;padding:9px 11px;border:1px solid var(--line);border-radius:10px;background:var(--card);font-size:12px;font-weight:400;margin:0;cursor:pointer;transition:border-color .15s,background .15s}
.model-row:hover{border-color:color-mix(in srgb,var(--primary) 45%,var(--line))}
.model-row input[type=checkbox]{margin:0;padding:0;width:16px;height:16px;min-height:0;flex:0 0 16px;border:0;border-radius:0;background:transparent;accent-color:var(--primary)}
.model-row .name{font-weight:600;flex:1;min-width:0}
.model-row .id{flex:0 1 52%;min-width:0;text-align:right;color:var(--muted);font-family:ui-monospace,SFMono-Regular,Consolas,monospace;word-break:break-all}
.msg{font-size:11.5px;line-height:1.5;margin-top:7px;color:var(--muted);min-height:18px}
.msg.err{color:var(--err)}
.msg.ok{color:var(--ok)}
.msg.warn{color:var(--warn)}
.alert{padding:10px 12px;border-radius:10px;font-size:12.5px;margin-bottom:12px;border:1px solid transparent}
.alert.err{background:var(--err-bg);color:var(--err);border-color:color-mix(in srgb,var(--err) 30%,transparent)}
.alert.warn{background:var(--warn-bg);color:var(--warn);border-color:color-mix(in srgb,var(--warn) 30%,transparent)}
.footer-note{margin:14px 0 0;font-size:11.5px;color:var(--muted);text-align:center}
.success{padding:28px 8px 12px;text-align:center}
.success .tick{width:58px;height:58px;border-radius:50%;background:var(--ok-bg);color:var(--ok);display:flex;align-items:center;justify-content:center;margin:0 auto 14px;font-size:29px;font-weight:700}
.success h2{margin:0 0 6px;font-size:20px}
.success p{margin:0 auto 18px;color:var(--muted);font-size:13px;max-width:420px}
.spinner{width:14px;height:14px;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;display:inline-block;animation:spin .8s linear infinite;vertical-align:-2px}
@keyframes spin{to{transform:rotate(360deg)}}
@media (max-width:560px){body{padding:16px 10px}.card{padding:20px 16px;border-radius:18px}.section{padding:15px}.row-split{grid-template-columns:1fr}.sec-head{align-items:center}.head{gap:11px}.badge{width:42px;height:42px;flex-basis:42px}h1{font-size:20px}}
</style>
</head>
<body>
<main class="card">
  <div class="head">
    <div class="badge">MH</div>
    <div>
      <h1 id="pageTitle">登录 MemoryHub</h1>
      <p class="sub">一次填写 MemoryHub 接入地址、客户端接入地址、用户 Key 和模型服务，提交后自动完成 Magpie 插件登录。</p>
    </div>
  </div>

  <div id="formError" class="alert err" hidden role="alert"></div>

  <form id="form" novalidate>
    <section class="section">
      <div class="sec-head"><div class="sec-title"><span class="sec-no">1</span>MemoryHub 接入地址</div></div>
      <div class="field">
        <label for="panelUrl">MemoryHub 面板地址</label>
        <div class="input-wrap">
          <input id="panelUrl" type="text" autocomplete="off" placeholder="http://&lt;memoryhub-host&gt;:8125/#/team/api-keys">
          <button class="btn btn-small" type="button" id="loadAddresses">获取地址列表</button>
        </div>
        <div class="help">可直接粘贴面板页面地址，插件会自动去掉 # 路由并请求 /api/v1/meta/instances 获取实例。</div>
        <div id="panelMsg" class="msg"></div>
      </div>
    </section>

    <section class="section">
      <div class="sec-head"><div class="sec-title"><span class="sec-no">2</span>客户端接入地址</div></div>
      <div class="field">
        <label for="clientBase">选择客户端接入地址</label>
        <select id="clientBase" disabled>
          <option value="">请先填写面板地址并获取接入地址</option>
        </select>
        <div class="preview" id="basePreview" hidden>
          <code id="basePreviewText"></code>
          <button class="btn btn-small" type="button" id="copyBase">复制</button>
        </div>
        <div class="field" id="manualBaseField" hidden>
          <label for="manualBase">手动填写客户端接入地址</label>
          <input id="manualBase" type="text" autocomplete="off" placeholder="http://&lt;memoryhub-host&gt;:8096/claude-code/default">
          <div class="help">可粘贴完整客户端接入地址；请求时会自动补全 /v1，已包含 /v1 不会重复拼接。</div>
        </div>
      </div>
    </section>

    <section class="section">
      <div class="sec-head"><div class="sec-title"><span class="sec-no">3</span>MemoryHub 用户 Key</div></div>
      <div class="field">
        <label for="userKey">MemoryHub 用户 Key</label>
        <div class="input-wrap">
          <input id="userKey" type="password" autocomplete="off" placeholder="sk-mem-…（MemoryHub 面板 API Keys 页面获取）">
          <button class="btn btn-small" type="button" id="toggleUserKey">显示</button>
        </div>
        <div class="help">这是 MemoryHub 的用户 Key，不是模型服务密钥。</div>
      </div>
    </section>

    <section class="section">
      <div class="sec-head"><div class="sec-title"><span class="sec-no">4</span>模型服务</div></div>
      <div class="field">
        <label for="gateway">模型服务来源</label>
        <select id="gateway"></select>
        <div class="help">用于获取可用模型列表，并作为模型调用入口。</div>
        <div class="summary-card" id="gatewaySummary" hidden></div>
      </div>
      <div id="manualGatewayFields" hidden>
        <div class="field">
          <label for="manualUrl">模型服务地址</label>
          <input id="manualUrl" type="text" autocomplete="off" placeholder="https://api.deepseek.com">
          <div class="help">填写模型服务 API 地址或网关地址，例如 https://api.deepseek.com 或 http://&lt;gateway-host&gt;:3425。</div>
        </div>
        <div class="field">
          <label for="manualKey">模型服务密钥（API Key）</label>
          <div class="input-wrap">
            <input id="manualKey" type="password" autocomplete="off" placeholder="模型服务 API Key（不是 MemoryHub 用户 Key）">
            <button class="btn btn-small" type="button" id="toggleManualKey">显示</button>
          </div>
          <div class="help">访问模型服务或网关所需的 API Key，用于获取模型列表和调用模型，不是 MemoryHub 用户 Key。</div>
        </div>
      </div>
    </section>

    <section class="section">
      <div class="sec-head">
        <div class="sec-title"><span class="sec-no">5</span>可用模型</div>
        <button class="btn btn-small" type="button" id="refreshModels">刷新模型列表</button>
      </div>
      <div class="models-toolbar">
        <div class="models-summary" id="modelSummary">选择模型服务后自动加载可用模型</div>
      </div>
      <details class="models" id="modelDetails" hidden>
        <summary>展开查看并启用模型</summary>
        <div class="models-body">
          <input id="modelSearch" type="text" placeholder="搜索模型名称或 ID">
          <div class="models-actions">
            <span class="models-summary" id="modelSelected"></span>
            <button class="btn btn-small" type="button" id="selectAllModels">全选</button>
            <button class="btn btn-small" type="button" id="clearModels">清空</button>
          </div>
          <div class="model-list" id="modelList"></div>
        </div>
      </details>
    </section>

    <button class="btn btn-primary" type="submit" id="submit">登录并返回 Magpie</button>
    <p class="footer-note">此页面由本机 Magpie 临时启动，提交内容仅写入本机配置；页面 5 分钟内有效。</p>
  </form>

  <div class="success" id="success" hidden>
    <div class="tick">✓</div>
    <h2>登录成功</h2>
    <p id="successText">配置已提交，正在返回 Magpie。如果浏览器没有自动关闭，可以手动关闭此窗口。</p>
    <button class="btn" type="button" id="closeWindow">关闭此窗口</button>
  </div>
</main>
<script>
(function () {
  var base = location.pathname.replace(/\\/+$/, "");
  var byId = function (id) { return document.getElementById(id); };
  var prefill = {};
  var gatewayOptions = [];
  var defaultGateway = "";
  var addresses = [];
  var models = [];
  var selectedModels = {};
  var selectionInitialized = false;
  var modelsTimer = null;
  var addressesTimer = null;

  function say(el, text, kind) {
    el.textContent = text || "";
    el.className = "msg" + (kind ? " " + kind : "");
  }
  function showError(text) {
    var box = byId("formError");
    box.textContent = text || "";
    box.hidden = !text;
  }
  function fillSelect(select, items, placeholder) {
    select.textContent = "";
    if (placeholder) {
      var p = document.createElement("option");
      p.value = "";
      p.textContent = placeholder;
      select.appendChild(p);
    }
    (items || []).forEach(function (item) {
      var opt = document.createElement("option");
      opt.value = item.value;
      opt.textContent = item.label;
      if (item.hint) opt.title = item.hint;
      select.appendChild(opt);
    });
  }
  function findAddress(value) {
    for (var i = 0; i < byId("clientBase").options.length; i++) {
      if (byId("clientBase").options[i].value === value) return true;
    }
    return false;
  }
  function syncBase() {
    var manual = byId("clientBase").value === "manual";
    byId("manualBaseField").hidden = !manual;
    var value = byId("clientBase").value;
    if (manual) {
      byId("basePreview").hidden = Boolean(!byId("manualBase").value.trim());
      byId("basePreviewText").textContent = byId("manualBase").value.trim();
    } else {
      byId("basePreview").hidden = !value;
      byId("basePreviewText").textContent = value || "";
    }
  }
  function syncGateway() {
    var mode = byId("gateway").value;
    var manual = mode === "manual";
    byId("manualGatewayFields").hidden = !manual;
    var box = byId("gatewaySummary");
    var item = null;
    for (var i = 0; i < gatewayOptions.length; i++) {
      if (gatewayOptions[i].value === mode) { item = gatewayOptions[i]; break; }
    }
    if (!manual && item) {
      box.hidden = false;
      box.textContent = "";
      var row1 = document.createElement("div");
      row1.className = "summary-row";
      var k1 = document.createElement("span"); k1.textContent = "服务地址";
      var v1 = document.createElement("code"); v1.textContent = item.label.split(" · ").pop();
      row1.appendChild(k1); row1.appendChild(v1);
      var row2 = document.createElement("div");
      row2.className = "summary-row";
      var k2 = document.createElement("span"); k2.textContent = "API Key";
      var v2 = document.createElement("span"); v2.textContent = item.hint || "自动读取";
      row2.appendChild(k2); row2.appendChild(v2);
      box.appendChild(row1); box.appendChild(row2);
    } else {
      box.hidden = true;
    }
  }
  function fillAddresses(list) {
    var select = byId("clientBase");
    var items = (list || []).slice();
    var savedBase = prefill.anthropicBase || "";
    if (savedBase && !items.some(function (x) { return x.value === savedBase; })) {
      items.unshift({ label: "当前配置 · " + savedBase, value: savedBase, clientType: prefill.clientType || "", instanceId: prefill.instanceId || "", instanceName: "" });
    }
    addresses = items;
    var manual = { label: "手动填写接入地址", value: "manual", hint: "可粘贴完整客户端接入地址" };
    fillSelect(select, items.concat([manual]), items.length ? "请选择客户端接入地址" : "未自动发现接入地址，可手动填写");
    select.disabled = false;

    if (prefill.baseIsManual || (!savedBase && prefill.manualBase)) {
      select.value = "manual";
      byId("manualBase").value = prefill.manualBase || "";
    } else if (savedBase && findAddress(savedBase)) {
      select.value = savedBase;
    } else {
      var preferred = null;
      if (prefill.clientType) {
        preferred = (items.filter(function (x) { return x.clientType === prefill.clientType; })[0] || {}).value || null;
      }
      if (!preferred) preferred = (items.filter(function (x) { return x.clientType === "claude-code"; })[0] || {}).value || null;
      if (!preferred) preferred = (items[0] || {}).value || "manual";
      select.value = preferred;
    }
    if (select.value !== "manual" && byId("manualBase").value === "" && prefill.manualBase) {
      byId("manualBase").value = prefill.manualBase;
    }
    syncBase();
  }
  function scheduleAddresses() {
    if (addressesTimer) clearTimeout(addressesTimer);
    var raw = byId("panelUrl").value.trim();
    if (!raw) return;
    try {
      var u = new URL(raw);
      if (u.protocol !== "http:" && u.protocol !== "https:") return;
    } catch (e) { return; }
    addressesTimer = setTimeout(loadAddresses, 150);
  }
  function loadAddresses() {
    var raw = byId("panelUrl").value.trim();
    if (!raw) {
      say(byId("panelMsg"), "请先填写 MemoryHub 面板地址", "err");
      return Promise.resolve();
    }
    say(byId("panelMsg"), "正在从 MemoryHub 面板获取接入地址…");
    var url = base + "/addresses?panelUrl=" + encodeURIComponent(raw);
    return fetch(url).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok || !data.ok) throw new Error(data.error || ("HTTP " + res.status));
        say(byId("panelMsg"), "已获取 " + data.addresses.length + " 个客户端接入地址", "ok");
        byId("panelUrl").value = data.panelUrl || raw;
        fillAddresses(data.addresses);
      });
    }).catch(function (err) {
      fillAddresses([]);
      say(byId("panelMsg"), "自动获取失败：" + ((err && err.message) ? err.message : String(err)), "err");
    });
  }
  function selectedModelIds() {
    return (models || []).filter(function (m) { return selectedModels[m.id]; }).map(function (m) { return m.id; });
  }
  function updateSelectedSummary() {
    var el = byId("modelSelected");
    if (el) el.textContent = "已启用 " + selectedModelIds().length + " / " + (models || []).length + " 个模型";
  }
  function resetModelSelection() {
    selectedModels = {};
    selectionInitialized = false;
  }
  function initModelSelection() {
    if (selectionInitialized) return;
    var saved = prefill.enabledModels || [];
    (models || []).forEach(function (m) {
      if ((saved.length && saved.indexOf(m.id) >= 0) || !saved.length) selectedModels[m.id] = true;
    });
    selectionInitialized = true;
  }
  function renderModels() {
    var q = byId("modelSearch").value.trim().toLowerCase();
    var list = byId("modelList");
    list.textContent = "";
    var shown = 0;
    (models || []).forEach(function (m) {
      if (q && (String(m.name || "").toLowerCase().indexOf(q) < 0 && String(m.id || "").toLowerCase().indexOf(q) < 0)) return;
      shown++;
      var row = document.createElement("label");
      row.className = "model-row";
      var checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = !!selectedModels[m.id];
      checkbox.addEventListener("change", function () {
        if (checkbox.checked) selectedModels[m.id] = true;
        else delete selectedModels[m.id];
        updateSelectedSummary();
      });
      var left = document.createElement("span");
      left.className = "name";
      left.textContent = m.name || m.id;
      var right = document.createElement("span");
      right.className = "id";
      right.textContent = m.id;
      row.appendChild(checkbox); row.appendChild(left); row.appendChild(right);
      list.appendChild(row);
    });
    if (!shown) {
      var empty = document.createElement("div");
      empty.className = "model-row";
      empty.textContent = "没有匹配的模型";
      list.appendChild(empty);
    }
    updateSelectedSummary();
  }
  function modelsPayload() {
    return {
      gateway: byId("gateway").value,
      manualUrl: byId("manualUrl").value,
      manualKey: byId("manualKey").value
    };
  }
  function loadModels() {
    var payload = modelsPayload();
    var mode = payload.gateway;
    if (mode === "manual" && (!payload.manualUrl.trim() || (!payload.manualKey.trim() && !prefill.manualKeyPresent))) {
      say(byId("modelSummary"), "手动填写模型服务地址和 API Key 后可获取模型列表");
      byId("modelDetails").hidden = true;
      return Promise.resolve();
    }
    say(byId("modelSummary"), "正在获取模型列表…");
    byId("refreshModels").disabled = true;
    return fetch(base + "/models", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok || !data.ok) throw new Error(data.error || ("HTTP " + res.status));
        models = data.models || [];
        initModelSelection();
        say(byId("modelSummary"), "已从网关获取 " + data.total + " 个可用模型，勾选后启用");
        byId("modelDetails").hidden = models.length === 0;
        renderModels();
      });
    }).catch(function (err) {
      models = [];
      say(byId("modelSummary"), "无法获取模型列表：" + ((err && err.message) ? err.message : String(err)), "err");
      byId("modelDetails").hidden = true;
    }).then(function () {
      byId("refreshModels").disabled = false;
    });
  }
  function scheduleModels() {
    if (modelsTimer) clearTimeout(modelsTimer);
    modelsTimer = setTimeout(function () { loadModels(); }, 350);
  }
  function validateLocal() {
    var userKey = byId("userKey").value.trim();
    if (!userKey && !prefill.userKeyPresent) return "请填写 MemoryHub 用户 Key";
    var baseValue = byId("clientBase").value;
    if (!baseValue) return "请选择客户端接入地址";
    if (baseValue === "manual" && !byId("manualBase").value.trim()) return "请填写客户端接入地址";
    var gateway = byId("gateway").value;
    if (!gateway) return "请选择模型服务来源";
    if (gateway === "manual") {
      if (!byId("manualUrl").value.trim()) return "请填写模型服务地址";
      if (!byId("manualKey").value.trim() && !prefill.manualKeyPresent) return "请填写模型服务密钥";
    }
    if (models.length > 0 && selectedModelIds().length === 0) return "请至少启用一个模型";
    return "";
  }
  function submitForm(e) {
    e.preventDefault();
    showError("");
    var localError = validateLocal();
    if (localError) { showError(localError); return; }
    var button = byId("submit");
    button.disabled = true;
    button.textContent = "正在登录…";
    var manual = byId("clientBase").value === "manual";
    var selectedValue = manual ? "" : byId("clientBase").value;
    var current = selectedValue ? addresses.filter(function (x) { return x.value === selectedValue; })[0] : null;
    var payload = {
      userKey: byId("userKey").value,
      panelUrl: byId("panelUrl").value,
      anthropicBase: manual ? "manual" : selectedValue,
      manualBase: byId("manualBase").value,
      clientType: current ? current.clientType : "",
      instanceId: current ? current.instanceId : "",
      gateway: byId("gateway").value,
      manualUrl: byId("manualUrl").value,
      manualKey: byId("manualKey").value
    };
    if (models.length > 0) payload.enabledModels = selectedModelIds();
    fetch(base + "/submit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok || !data.ok) throw new Error(data.error || ("HTTP " + res.status));
        byId("form").hidden = true;
        byId("success").hidden = false;
        byId("formError").hidden = true;
        setTimeout(function () { try { window.close(); } catch (e) {} }, 500);
      });
    }).catch(function (err) {
      var message = (err && err.message) ? err.message : String(err);
      if (err && err.name === "TypeError") message = "无法连接本机 Magpie 登录服务，请回到 Magpie 重新点击登录。";
      showError(message);
      button.disabled = false;
      button.textContent = "登录并返回 Magpie";
    });
  }
  function togglePassword(inputId, buttonId) {
    byId(buttonId).addEventListener("click", function () {
      var input = byId(inputId);
      var show = input.type === "password";
      input.type = show ? "text" : "password";
      byId(buttonId).textContent = show ? "隐藏" : "显示";
    });
  }
  function init() {
    togglePassword("userKey", "toggleUserKey");
    togglePassword("manualKey", "toggleManualKey");
    byId("panelUrl").addEventListener("blur", scheduleAddresses);
    byId("loadAddresses").addEventListener("click", function () {
      if (addressesTimer) { clearTimeout(addressesTimer); addressesTimer = null; }
      loadAddresses();
    });
    byId("clientBase").addEventListener("change", syncBase);
    byId("manualBase").addEventListener("input", syncBase);
    byId("copyBase").addEventListener("click", function () {
      var text = byId("basePreviewText").textContent || "";
      if (navigator.clipboard && text) navigator.clipboard.writeText(text).then(function () {
        var b = byId("copyBase"); var old = b.textContent; b.textContent = "已复制"; setTimeout(function () { b.textContent = old; }, 1200);
      }).catch(function () {});
    });
    byId("gateway").addEventListener("change", function () { syncGateway(); resetModelSelection(); scheduleModels(); });
    byId("manualUrl").addEventListener("input", function () { resetModelSelection(); scheduleModels(); });
    byId("manualKey").addEventListener("input", function () { resetModelSelection(); scheduleModels(); });
    byId("refreshModels").addEventListener("click", loadModels);
    byId("selectAllModels").addEventListener("click", function () {
      (models || []).forEach(function (m) { selectedModels[m.id] = true; });
      renderModels();
    });
    byId("clearModels").addEventListener("click", function () {
      selectedModels = {};
      renderModels();
    });
    byId("modelSearch").addEventListener("input", renderModels);
    byId("form").addEventListener("submit", submitForm);
    byId("closeWindow").addEventListener("click", function () { try { window.close(); } catch (e) {} });

    fetch(base + "/options").then(function (res) {
      return res.json().then(function (data) {
        if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
        prefill = data.prefill || {};
        gatewayOptions = data.gatewayOptions || [];
        defaultGateway = data.defaultGateway || "";
        if (prefill.userKeyPresent) {
          byId("userKey").placeholder = "已保存，留空保持不变";
          byId("pageTitle").textContent = "修改 MemoryHub 配置";
          byId("submit").textContent = "保存修改并返回 Magpie";
        }
        fillSelect(byId("gateway"), gatewayOptions, gatewayOptions.length ? "" : "没有可用网关");
        var desiredGateway = prefill.gateway || defaultGateway || (gatewayOptions[0] && gatewayOptions[0].value) || "";
        var hasDesired = gatewayOptions.some(function (x) { return x.value === desiredGateway; });
        byId("gateway").value = hasDesired ? desiredGateway : ((gatewayOptions[0] && gatewayOptions[0].value) || "");
        if (prefill.manualUrl) byId("manualUrl").value = prefill.manualUrl;
        if (prefill.manualKeyPresent) byId("manualKey").placeholder = "已保存，留空保持不变";
        syncGateway();

        if (prefill.panelUrl) {
          byId("panelUrl").value = prefill.panelUrl;
          loadAddresses().then(function () { scheduleModels(); });
        } else {
          fillAddresses([]);
          scheduleModels();
        }
        if (prefill.baseIsManual) {
          byId("clientBase").value = "manual";
          byId("manualBase").value = prefill.manualBase || "";
          syncBase();
        }
      });
    }).catch(function (err) {
      showError("加载登录页面配置失败：" + ((err && err.message) ? err.message : String(err)));
    });
  }
  init();
})();
</script>
</body>
</html>`;

export async function createLoginSession({ panelFetch = globalThis.fetch, existingAuth } = {}) {
  const token = crypto.randomBytes(18).toString("hex");
  const existing = existingAuth === undefined ? readExistingAuth() : existingAuth;
  const prefill = prefillOf(existing);
  const gatewayChoices = gatewayOptions();
  const defaultMode = defaultGatewayMode();

  const sockets = new Set();
  let server;
  let timer = null;
  let settled = false;
  let resolveResult;
  const result = new Promise((resolve) => {
    resolveResult = resolve;
  });

  const close = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!server) return;
    try {
      server.close();
    } catch {}
    if (typeof server.closeAllConnections === "function") {
      try {
        server.closeAllConnections();
      } catch {}
    }
    for (const socket of sockets) {
      try {
        socket.destroy();
      } catch {}
    }
    sockets.clear();
    server = null;
  };

  const finish = (value, closeAfter = false) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    timer = null;
    resolveResult(value);
    if (closeAfter) setTimeout(close, 400);
  };

  const respond = (res, status, body, type) => {
    const buf = Buffer.from(body);
    res.writeHead(status, {
      "content-type": type,
      "cache-control": "no-store",
      "content-length": buf.length,
    });
    res.end(buf);
  };
  const json = (res, status, body) =>
    respond(res, status, JSON.stringify(body), "application/json; charset=utf-8");

  server = http.createServer(async (req, res) => {
    try {
      const requestUrl = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = requestUrl.pathname;
      if (req.method === "GET" && pathname === `/${token}`) {
        return respond(res, 200, LOGIN_HTML, "text/html; charset=utf-8");
      }
      if (req.method === "GET" && pathname === `/${token}/options`) {
        return json(res, 200, {
          prefill,
          gatewayOptions: gatewayChoices,
          defaultGateway: defaultMode,
        });
      }
      if (req.method === "GET" && pathname === `/${token}/addresses`) {
        const panelUrl = requestUrl.searchParams.get("panelUrl") || "";
        const panel = normalizePanelUrl(panelUrl);
        if (panel.error) return json(res, 400, { ok: false, error: panel.error });
        try {
          const instances = await fetchMemoryHubInstances(panel.url, panelFetch);
          const addresses = memoryHubAddressOptions(instances);
          return json(res, 200, { ok: true, panelUrl: panel.url, addresses, instances });
        } catch (err) {
          return json(res, 502, {
            ok: false,
            error: `无法从 MemoryHub 面板获取接入地址：${err?.message || err}`,
          });
        }
      }
      if (req.method === "POST" && pathname === `/${token}/models`) {
        const raw = await readBody(req, MAX_BODY);
        if (raw === null) return json(res, 413, { ok: false, error: "请求内容过大" });
        let inputs;
        try {
          inputs = JSON.parse(raw || "{}");
        } catch {
          return json(res, 400, { ok: false, error: "请求格式不正确" });
        }
        const mode = typeof inputs.gateway === "string" && inputs.gateway ? inputs.gateway : defaultMode;
        const metadata = {
          gateway: mode,
          ...(mode === "manual" ? { manualUrl: inputs.manualUrl, manualKey: inputs.manualKey } : {}),
        };
        const merged = withExistingSecrets({ ...inputs, gateway: mode }, existing);
        if (mode === "manual") {
          metadata.manualUrl = merged.manualUrl;
          metadata.manualKey = merged.manualKey;
        }
        try {
          const gateway = resolveGateway({ metadata });
          const rawModels = await listGatewayModels(gateway);
          const usable = rawModels.filter((item) => item?.id && !isOwnOrRoutingGroup(item));
          const models = usable.map((item) => {
            const mapped = mapModel(item);
            return { id: mapped.id, name: mapped.name };
          });
          return json(res, 200, { ok: true, total: models.length, models });
        } catch (err) {
          return json(res, 400, {
            ok: false,
            error: `无法从网关获取模型列表：${err?.message || err}`,
          });
        }
      }
      if (req.method === "POST" && pathname === `/${token}/submit`) {
        const contentType = String(req.headers["content-type"] || "").toLowerCase();
        if (!contentType.startsWith("application/json")) {
          return json(res, 415, { ok: false, error: "Content-Type 必须为 application/json" });
        }
        const raw = await readBody(req, MAX_BODY);
        if (raw === null) return json(res, 413, { ok: false, error: "请求内容过大" });
        let inputs;
        try {
          inputs = JSON.parse(raw || "{}");
        } catch {
          return json(res, 400, { ok: false, error: "请求格式不正确" });
        }
        const merged = withExistingSecrets(inputs, existing);
        const checked = validateLoginInputs(merged);
        if (!checked.ok) return json(res, 400, { ok: false, error: checked.error });
        json(res, 200, { ok: true });
        finish({ type: "success", key: checked.key, metadata: checked.metadata }, true);
        return;
      }
      json(res, 404, { ok: false, error: "not found" });
    } catch (err) {
      if (!res.headersSent) json(res, 500, { ok: false, error: err?.message || String(err) });
    }
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  timer = setTimeout(() => {
    finish({ type: "failed", error: "登录超时（5 分钟），请重新登录" });
    close();
  }, LOGIN_TIMEOUT_MS);
  timer.unref?.();

  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/${token}`;

  return {
    url,
    close,
    async wait(signal) {
      if (signal?.aborted) {
        close();
        return { type: "failed", error: "登录已取消" };
      }
      return new Promise((resolve) => {
        const onAbort = () => {
          close();
          resolve({ type: "failed", error: "登录已取消" });
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        result.then((value) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(value);
        });
      });
    },
  };
}
