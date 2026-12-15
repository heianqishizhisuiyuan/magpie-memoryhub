"use strict";

const $ = (id) => document.getElementById(id);
const value = (id) => $(id).value.trim();
const base = location.pathname;
let saved = {}, runtime = {}, addresses = [], models = [];
let panelRequest, modelRequest, panelTimer, modelTimer;
let selected, lastRefresh, lastError, previewRoot;
let modelState = "idle", busy = false, done = false;

async function request(route, data, signal) {
  const options = data ? {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data),
  } : {};
  const res = await fetch(base + route, { ...options, signal }).catch(() => {
    throw new Error("无法连接本机登录服务，请回到 Magpie 重新登录。");
  });
  const body = await res.json();
  if (!res.ok) throw Object.assign(new Error(body.error || "HTTP " + res.status), { refresh: body.refresh });
  return body;
}

function el(tag, text, className = "") {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function error(message) {
  $("formError").hidden = !message;
  $("formError").textContent = message;
  if (message) {
    lastError = message;
    $("formError").focus();
  }
}

function origin(url) {
  try { return new URL(url).origin; } catch { return ""; }
}

const currentBase = () => value("clientBase") === "manual" ? value("manualBase") : value("clientBase");
const currentAddress = () => addresses.find((a) => a.value === value("clientBase"));
const keyValid = (key) => /^\S{8,}$/.test(key);
const time = (ts) => ts ? new Date(ts).toLocaleTimeString() : "暂无";

function keyLabel(id, reuse) {
  const input = $(id);
  input.required = !reuse;
  input.labels[0].querySelector("span").hidden = input.required;
}

function update() {
  const url = currentBase();
  const reuse = saved.userKeyPresent && origin(url) && origin(url) === origin(saved.manualBase || saved.anthropicBase);
  keyLabel("userKey", reuse);
  $("userKey").placeholder = reuse ? "输入新 Key 可替换原值" : "sk-mem-…";
  const key = value("userKey");
  const invalid = Boolean(key && !keyValid(key));
  $("userKey").setAttribute("aria-invalid", String(invalid));
  $("userKeyHint").textContent = invalid ? "用户 Key 至少 8 位，不能包含空格。"
    : reuse ? ""
    : saved.userKeyPresent ? "更换服务地址后，请重新填写用户 Key。" : "来自 MemoryHub 面板的 API Keys 页面。";
  const count = selected?.size || 0;
  const ready = modelState === "ready";
  const total = "已启用 " + (ready ? count : 0) + " / " + models.length;
  if (ready) {
    $("modelSelected").textContent = total;
    $("modelSummary").textContent = total + (count ? " 个模型" : "，请至少启用一个模型");
  }
  const validKey = key ? !invalid : reuse;
  $("submit").disabled = busy || !ready || !count || !validKey || !/^https?:\/\//i.test(url) || !origin(url);
  const address = currentAddress();
  const info = {
    面板: $("panelMsg").textContent || "未获取",
    实例: address?.instanceId || (url ? "手动填写" : "未选择"),
    网关: previewRoot || $("gateway").selectedOptions[0]?.text || "未选择",
    模型: $("modelSummary").textContent,
    刷新时间: time(lastRefresh),
    最近错误: lastError || "无",
    插件模型来源: runtime.source || "尚未加载",
    上次实时获取: time(runtime.lastSuccess),
    插件最近错误: runtime.lastError || "无",
  };
  $("diagnostics").replaceChildren(...Object.entries(info).flatMap(([k, v]) => [el("dt", k), el("dd", v)]));
}

function syncBase() {
  $("manualBaseField").hidden = value("clientBase") !== "manual";
  $("manualBase").required = !$("manualBaseField").hidden;
  $("basePreview").hidden = !currentBase();
  $("basePreviewText").textContent = currentBase();
  update();
}

function fillAddresses(list, desired) {
  addresses = list;
  const select = $("clientBase");
  select.replaceChildren(new Option("请选择客户端接入地址", ""),
    ...list.map((a) => new Option(a.label, a.value)), new Option("手动填写接入地址", "manual"));
  select.value = desired;
  if (!select.value) select.value = "";
  select.disabled = false;
  syncBase();
}

async function loadAddresses() {
  clearTimeout(panelTimer);
  panelRequest?.abort();
  const { signal } = panelRequest = new AbortController();
  const panel = value("panelUrl");
  const msg = $("panelMsg");
  msg.className = "msg";
  msg.textContent = panel ? "正在获取实例…" : "请填写面板地址，或手动填写客户端地址。";
  update();
  if (!panel) return;
  try {
    const data = await request("/addresses?panelUrl=" + encodeURIComponent(panel), null, signal);
    if (signal.aborted) return;
    $("panelUrl").value = data.panelUrl;
    const count = data.addresses.length;
    msg.className = count ? "msg ok" : "msg warn";
    msg.textContent = count ? "已发现 " + count + " 个客户端地址" : "没有可用的客户端地址，可手动填写。";
    fillAddresses(data.addresses, value("clientBase"));
  } catch (err) {
    if (signal.aborted) return;
    msg.className = "msg err";
    msg.textContent = lastError = err.message;
    update();
  }
}

$("panelUrl").oninput = () => {
  clearTimeout(panelTimer);
  panelRequest?.abort();
  $("panelMsg").textContent = "";
  $("manualBase").value = "";
  fillAddresses([], "");
  if (value("panelUrl")) panelTimer = setTimeout(loadAddresses, 450);
};
$("loadAddresses").onclick = loadAddresses;
$("clientBase").onchange = $("manualBase").oninput = syncBase;
$("userKey").oninput = update;

const actions = ["全选", "清空", "反选"];
const collapsed = new Set();
function setSelection(items, action) {
  for (const { id } of items) {
    if (action === "清空" || (action === "反选" && selected.has(id))) selected.delete(id);
    else selected.add(id);
  }
  renderModels();
}

function renderModels() {
  const list = $("modelList");
  const search = value("modelSearch").toLowerCase();
  const visible = models.filter((m) => [m.id, m.name, m.group].some((v) => v.toLowerCase().includes(search)));
  const enabled = (item) => selected.has(item.id);
  visible.sort((a, b) => Number(enabled(b)) - Number(enabled(a)));
  const groups = Map.groupBy(visible, (m) => m.group);
  const content = document.createDocumentFragment();
  if (!visible.length) content.append(el("div", "没有匹配的模型", "models-summary"));
  for (const [group, items] of groups) {
    const section = el("details", "", "group");
    section.open = Boolean(search) || !collapsed.has(group);
    section.ontoggle = () => {
      if (!search) section.open ? collapsed.delete(group) : collapsed.add(group);
    };
    const title = el("summary", "");
    const count = () => { title.textContent = group + " · " + items.filter(enabled).length + " / " + items.length; };
    count();
    const tools = el("div", "", "group-actions");
    for (const action of actions) {
      const button = el("button", action, "btn btn-small");
      button.type = "button";
      button.setAttribute("aria-label", group + " " + action);
      button.onclick = () => setSelection(items, action);
      tools.append(button);
    }
    section.append(title, tools);
    for (const item of items) {
      const label = el("label", "", "model-row");
      const check = document.createElement("input");
      check.type = "checkbox";
      check.checked = enabled(item);
      check.onchange = () => {
        check.checked ? selected.add(item.id) : selected.delete(item.id);
        count();
        update();
      };
      label.append(check, el("span", item.name, "name"));
      if (item.name !== item.id) label.append(el("span", item.id, "id"));
      section.append(label);
    }
    content.append(section);
  }
  list.replaceChildren(content);
  update();
}

function gatewayInput() {
  const gateway = value("gateway");
  return gateway === "manual" ? { gateway, manualUrl: value("manualUrl"), manualKey: value("manualKey") } : { gateway };
}

function clearModels(state, message) {
  modelRequest?.abort();
  clearTimeout(modelTimer);
  modelState = state;
  models = [];
  lastRefresh = previewRoot = null;
  $("modelList").replaceChildren();
  $("modelDetails").hidden = true;
  $("modelSummary").textContent = message;
  $("modelSummary").className = state === "failed" ? "msg err" : "models-summary";
  update();
}

async function loadModels() {
  error("");
  clearModels("loading", "正在获取模型列表…");
  const { signal } = modelRequest = new AbortController();
  try {
    const data = await request("/models", gatewayInput(), signal);
    if (signal.aborted) return;
    runtime = data.status || {};
    models = data.models;
    lastRefresh = Date.now();
    previewRoot = data.root;
    if (!models.length) {
      modelState = "empty";
      $("modelSummary").textContent = "网关没有返回可用模型，请检查配置后刷新。";
      return update();
    }
    const previous = selected ?? (data.sameGateway && saved.enabledModels.length ? new Set(saved.enabledModels) : null);
    selected = new Set(models.map((m) => m.id).filter((id) => !previous || previous.has(id)));
    modelState = "ready";
    $("modelDetails").hidden = false;
    if (!selected.size) $("modelDetails").open = true;
    renderModels();
  } catch (err) {
    if (signal.aborted) return;
    lastError = err.message;
    clearModels("failed", lastError);
  }
}

function gatewayChanged() {
  selected = null;
  collapsed.clear();
  $("modelSearch").value = "";
  const { manualUrl, manualKey } = gatewayInput();
  const manual = value("gateway") === "manual";
  $("manualGatewayFields").hidden = !manual;
  $("gatewaySummary").hidden = manual;
  $("gatewaySummary").textContent = $("gateway").selectedOptions[0]?.title || "";
  $("manualUrl").required = manual;
  const root = manual && normalizeUrl(manualUrl).root;
  const reuse = saved.gateway === "manual" && saved.manualKeyPresent && root && root === saved.manualUrl;
  if (manual) {
    keyLabel("manualKey", reuse);
    $("manualKey").placeholder = reuse ? "同一网关留空保持不变" : "请填写模型服务密钥";
  } else $("manualKey").required = false;
  const wait = manual && (!root || !(manualKey ? keyValid(manualKey) : reuse));
  clearModels("idle", wait ? "请填写模型服务地址和密钥（至少 8 位，不含空格）。" : "等待加载模型…");
  if (!wait) modelTimer = setTimeout(loadModels, manual ? 450 : 0);
}

$("gateway").onchange = $("manualKey").oninput = gatewayChanged;
$("manualUrl").oninput = () => {
  $("manualKey").value = "";
  gatewayChanged();
};
$("refreshModels").onclick = loadModels;
$("modelSearch").oninput = renderModels;
for (const [i, id] of ["selectAllModels", "clearModels", "invertModels"].entries()) {
  $(id).onclick = () => setSelection(models, actions[i]);
}

function cancelRequest() {
  return fetch(base + "/cancel", {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}", keepalive: true,
  }).catch(() => {});
}

function complete(cancelled) {
  done = true;
  clearTimeout(panelTimer);
  clearTimeout(modelTimer);
  panelRequest?.abort();
  modelRequest?.abort();
  $("form").reset();
  $("form").hidden = true;
  $("success").hidden = false;
  if (cancelled) {
    document.querySelector(".tick").hidden = true;
    document.querySelector(".success h2").textContent = "已取消登录";
    $("successText").textContent = "没有保存修改，可以关闭此页。";
  }
  $("success").focus();
  window.close();
}

$("form").onsubmit = async (event) => {
  event.preventDefault();
  if ($("submit").disabled) return;
  error("");
  const label = $("submit").textContent;
  clearTimeout(panelTimer);
  panelRequest?.abort();
  if ($("panelMsg").textContent === "正在获取实例…") $("panelMsg").textContent = "已停止获取实例";
  busy = $("fields").disabled = $("submit").disabled = $("cancel").disabled = true;
  $("submit").textContent = "正在核对模型…";
  try {
    const address = currentAddress();
    await request("/submit", {
      ...gatewayInput(), userKey: value("userKey"), panelUrl: value("panelUrl"),
      anthropicBase: value("clientBase"), manualBase: value("manualBase"),
      clientType: address?.clientType || "", instanceId: address?.instanceId || "",
      enabledModels: [...selected],
    });
    complete(false);
  } catch (err) {
    busy = $("fields").disabled = $("cancel").disabled = false;
    $("submit").textContent = label;
    if (err.refresh) clearModels("failed", "请刷新模型列表后再保存。");
    error(err.message);
    update();
  }
};
$("cancel").onclick = () => {
  cancelRequest();
  complete(true);
};
window.addEventListener("pagehide", () => {
  if (!done) cancelRequest();
});
$("closeWindow").onclick = () => window.close();
$("copyBase").onclick = async () => {
  try {
    await navigator.clipboard.writeText(currentBase());
    $("copyBase").textContent = "已复制";
  } catch {
    $("copyBase").textContent = "请手动复制";
  }
  setTimeout(() => { $("copyBase").textContent = "复制"; }, 1500);
};
for (const [id, toggle] of [["userKey", "toggleUserKey"], ["manualKey", "toggleManualKey"]]) {
  $(toggle).onclick = () => {
    const show = $(id).type === "password";
    $(id).type = show ? "text" : "password";
    $(toggle).textContent = show ? "隐藏" : "显示";
  };
}

async function init() {
  const data = await request("/options");
  saved = data.prefill;
  runtime = data.status || {};
  if (saved.userKeyPresent) {
    $("pageTitle").textContent = "修改 MemoryHub 配置";
    $("submit").textContent = "保存修改并返回 Magpie";
  }
  for (const item of data.gatewayOptions) {
    const option = new Option(item.label, item.value);
    option.title = item.hint;
    $("gateway").add(option);
  }
  $("gateway").value = saved.gateway || data.defaultGateway;
  if (!value("gateway")) $("gateway").value = data.defaultGateway;
  for (const id of ["panelUrl", "manualBase", "manualUrl"]) $(id).value = saved[id];
  const previous = saved.anthropicBase;
  fillAddresses(previous ? [{ ...saved, label: "当前配置 · " + previous, value: previous }] : [],
    saved.baseIsManual ? "manual" : previous);
  $("fields").disabled = false;
  if (saved.panelUrl) loadAddresses();
  gatewayChanged();
}
init().catch((err) => error("加载配置失败：" + err.message));
