import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

import {
  PROVIDER,
  MEMORYHUB_CLIENTS,
  gatewayRoot,
  memoryHubBase,
  memoryHubPanelUrl,
  normalizeMemoryHubBase,
  normalizePanelUrl,
  fetchMemoryHubInstances,
  memoryHubAddressOptions,
  normalizeUrl,
  normalizeKey,
  gatewayOptions,
  localGatewayInfo,
  localGatewayInfos,
  remoteGateways,
  resolveGateway,
  mapModel,
  isOwnOrRoutingGroup,
  listGatewayModels,
  fallbackModels,
} from "../src/gateway.mjs";
import { validateLoginInputs, normalizeUserKey, createLoginSession } from "../src/login.mjs";
import { MemoryHubAuthPlugin, _internal } from "../index.mjs";

const LAN_KEY = "unit-test-lan-key-0001";
const REMOTE_KEY = "unit-test-remote-key-0002";
const USER_KEY = "unit-test-user-key-0003";
const MANUAL_KEY = "unit-test-manual-key-0004";

const sampleModels = {
  data: [
    {
      id: "workbuddy/deepseek-v4.1-flash",
      display_name: "DeepSeek V4.1 Flash",
      owned_by: "workbuddy",
      context_window: 1000000,
      max_output_tokens: 384000,
      reasoning: true,
      reasoning_levels: ["low", "high", "max"],
      modalities: { input: ["text", "image"] },
      tool_call: true,
      pricing: { prompt: "0.000001", completion: "0.000004", input_cache_read: "0.0000002", input_cache_write: "0.000001" },
    },
    { id: "memoryhub/auto/deepseek-v4.1-flash", owned_by: "memoryhub" },
    { id: "auto/deepseek-v4.1-flash", display_name: "DeepSeek V4.1 Flash", magpie_label: "DeepSeek V4.1 Flash · routing group" },
    { id: "codearts/glm-5.3", display_name: "GLM-5.3", owned_by: "codearts", context_window: 200000, max_output_tokens: 64000 },
  ],
};

function setupConfig(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-memoryhub-"));
  const write = (name, value) =>
    fs.writeFileSync(path.join(dir, name), JSON.stringify(value, null, 2), "utf8");
  write("gateway.json", { addr: "10.9.8.7:3425", pid: 123, serves: "app" });
  write("settings.json", { lan: true, lanKey: LAN_KEY });
  write("caller-keys.json", [{ id: "k1", name: "Magpie", lan: true, secret: LAN_KEY }]);
  write("providers.json", {
    providers: [
      {
        id: "office",
        name: "Office",
        preset: "remote-magpie",
        key: REMOTE_KEY,
        anthropic: "http://192.168.1.20:3425/v1",
      },
    ],
  });
  for (const [name, value] of Object.entries(overrides)) write(name, value);
  process.env.MAGPIE_CONFIG_DIR = dir;
  return dir;
}

function cleanupEnv() {
  delete process.env.MAGPIE_CONFIG_DIR;
  delete process.env.MEMORYHUB_ANTHROPIC_BASE;
  delete process.env.MEMORYHUB_PANEL_URL;
}

function mockFetch(handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init, calls.length);
  };
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

test("gatewayRoot 归一化各种网关写法", () => {
  assert.equal(gatewayRoot("http://10.0.0.5:3425"), "http://10.0.0.5:3425");
  assert.equal(gatewayRoot("http://10.0.0.5:3425/v1"), "http://10.0.0.5:3425");
  assert.equal(gatewayRoot("http://10.0.0.5:3425/v1/messages"), "http://10.0.0.5:3425");
  assert.equal(gatewayRoot("https://gw.example.com/v1/chat/completions"), "https://gw.example.com");
  assert.equal(gatewayRoot("10.0.0.5:3425/"), "http://10.0.0.5:3425");
  assert.equal(gatewayRoot("  "), "");
});

test("normalizeUrl / normalizeKey 校验", () => {
  assert.equal(normalizeUrl("").error, "请填写模型服务地址，如 http://192.168.1.10:3425");
  assert.ok(normalizeUrl("ftp://host").error);
  assert.equal(normalizeUrl("http://192.168.1.10:3425/v1").root, "http://192.168.1.10:3425");
  assert.ok(normalizeKey("short").error);
  assert.ok(normalizeKey("has space key").error);
  assert.equal(normalizeKey("  sk-magpie-abcdef  ").key, "sk-magpie-abcdef");
});

test("本机网关探测与多网关候选", () => {
  setupConfig();
  try {
    const local = localGatewayInfo();
    assert.equal(local.available, true);
    assert.equal(local.root, "http://10.9.8.7:3425");
    assert.equal(local.key, LAN_KEY);
    assert.equal(local.loopback, "http://127.0.0.1:3425");

    const remotes = remoteGateways();
    assert.equal(remotes.length, 1);
    assert.equal(remotes[0].id, "office");
    assert.equal(remotes[0].root, "http://192.168.1.20:3425");

    const options = gatewayOptions();
    assert.deepEqual(options.map((o) => o.value), ["local", "remote:office", "manual"]);
  } finally {
    cleanupEnv();
  }
});

test("本机多个局域网地址分别出现在模型服务来源", () => {
  setupConfig({ "gateway.json": { addr: "[::]:3425" } });
  const original = os.networkInterfaces;
  os.networkInterfaces = () => ({
    WLAN: [{ family: "IPv4", internal: false, address: "10.0.0.8" }],
    Ethernet: [{ family: "IPv4", internal: false, address: "192.168.1.10" }],
    duplicate: [{ family: "IPv4", internal: false, address: "10.0.0.8" }],
    loopback: [{ family: "IPv4", internal: true, address: "127.0.0.1" }],
  });
  try {
    const infos = localGatewayInfos();
    assert.deepEqual(
      infos.map((i) => i.root),
      ["http://192.168.1.10:3425", "http://10.0.0.8:3425"],
    );
    const options = gatewayOptions();
    assert.deepEqual(options.map((o) => o.value), [
      "local",
      "local:http://10.0.0.8:3425",
      "remote:office",
      "manual",
    ]);
    const picked = resolveGateway({ metadata: { gateway: "local:http://10.0.0.8:3425" } });
    assert.equal(picked.root, "http://10.0.0.8:3425");
    assert.equal(picked.key, LAN_KEY);
    assert.throws(
      () => resolveGateway({ metadata: { gateway: "local:http://10.9.9.9:3425" } }),
      /未找到本机 Magpie 模型服务地址/,
    );
  } finally {
    os.networkInterfaces = original;
    cleanupEnv();
  }
});

test("未开启局域网共享时不出现在本机候选", () => {  setupConfig({ "settings.json": { lan: false } });
  try {
    const local = localGatewayInfo();
    assert.equal(local.available, false);
    assert.equal(local.reason, "未开启局域网共享");
    const options = gatewayOptions();
    assert.equal(options.some((o) => o.value === "local"), false);
  } finally {
    cleanupEnv();
  }
});

test("resolveGateway 支持 local / remote / manual", () => {
  setupConfig();
  try {
    const local = resolveGateway({ metadata: { gateway: "local" } });
    assert.equal(local.root, "http://10.9.8.7:3425");
    assert.equal(local.key, LAN_KEY);

    const remote = resolveGateway({ metadata: { gateway: "remote:office" } });
    assert.equal(remote.root, "http://192.168.1.20:3425");
    assert.equal(remote.key, REMOTE_KEY);

    const manual = resolveGateway({
      metadata: { gateway: "manual", manualUrl: "http://10.0.0.5:3425/v1", manualKey: MANUAL_KEY },
    });
    assert.equal(manual.root, "http://10.0.0.5:3425");
    assert.equal(manual.key, MANUAL_KEY);

    assert.throws(
      () => resolveGateway({ metadata: { gateway: "manual", manualUrl: "", manualKey: "x" } }),
      /模型服务配置无效/,
    );
  } finally {
    cleanupEnv();
  }
});

test("memoryHubBase 自动补全 /v1、不写死默认地址", () => {
  try {
    assert.equal(memoryHubBase(), "");
    assert.equal(memoryHubBase({ metadata: {} }), "");
    process.env.MEMORYHUB_ANTHROPIC_BASE = "http://10.0.0.9:8096/claude-code/default";
    assert.equal(memoryHubBase(), "http://10.0.0.9:8096/claude-code/default/v1");
    process.env.MEMORYHUB_ANTHROPIC_BASE = "http://10.0.0.9:8096/claude-code/default/v1/";
    assert.equal(memoryHubBase(), "http://10.0.0.9:8096/claude-code/default/v1");
    assert.equal(
      memoryHubBase({ metadata: { anthropicBase: "http://10.0.0.9:8096/claude-code/team-a" } }),
      "http://10.0.0.9:8096/claude-code/team-a/v1",
    );
    assert.equal(
      memoryHubBase({ metadata: { anthropicBase: "manual", manualBase: "http://10.0.0.9:9999/claude-code/team-b/v1/" } }),
      "http://10.0.0.9:9999/claude-code/team-b/v1",
    );
    assert.ok(normalizeMemoryHubBase("").error);
    assert.ok(normalizeMemoryHubBase("ftp://host").error);
    assert.equal(normalizeMemoryHubBase("http://10.0.0.9:8096/claude-code/team-a/").base, "http://10.0.0.9:8096/claude-code/team-a");
  } finally {
    cleanupEnv();
  }
});

test("normalizePanelUrl 支持粘贴面板页面地址，可读环境变量", () => {
  assert.equal(normalizePanelUrl("http://10.0.0.9:8125/#/team/api-keys").url, "http://10.0.0.9:8125");
  assert.equal(normalizePanelUrl("http://10.0.0.9:8125/api/v1/meta/instances/").url, "http://10.0.0.9:8125");
  assert.equal(normalizePanelUrl("https://panel.example.com/base/").url, "https://panel.example.com/base");
  assert.ok(normalizePanelUrl("").error);
  assert.ok(normalizePanelUrl("ftp://host").error);
  assert.ok(normalizePanelUrl("http://bad host").error);
  try {
    assert.equal(memoryHubPanelUrl(), "");
    process.env.MEMORYHUB_PANEL_URL = "http://10.0.0.9:8125/#/team/api-keys";
    assert.equal(memoryHubPanelUrl(), "http://10.0.0.9:8125");
  } finally {
    cleanupEnv();
  }
});

test("fetchMemoryHubInstances 从面板读取实例并处理错误", async () => {
  const mock = mockFetch(async (url) => {
    if (url === "http://10.0.0.9:8125/api/v1/meta/instances") {
      return new Response(
        JSON.stringify({ instances: [{ instance_id: "team-a", name: "团队 A", proxy_endpoint: "http://10.0.0.9:8096" }] }),
        { status: 200 },
      );
    }
    throw new Error(`unexpected url: ${url}`);
  });
  try {
    const instances = await fetchMemoryHubInstances("http://10.0.0.9:8125/#/team/api-keys", globalThis.fetch);
    assert.equal(instances.length, 1);
    assert.equal(mock.calls.length, 1);
    assert.equal(mock.calls[0].url, "http://10.0.0.9:8125/api/v1/meta/instances");
  } finally {
    mock.restore();
  }
  try {
    await fetchMemoryHubInstances("http://10.0.0.9:8125", async () => new Response("down", { status: 503 }));
    assert.fail("应当抛出错误");
  } catch (err) {
    assert.match(err.message, /HTTP 503/);
  }
});

test("memoryHubAddressOptions 为全部客户端生成接入地址", () => {
  const options = memoryHubAddressOptions([
    { instance_id: "default", name: "default", proxy_endpoint: "http://10.0.0.9:8096" },
    { instance_id: "team-a", name: "团队 A", proxy_endpoint: "http://10.0.0.9:8096/" },
    { instance_id: "default", name: "default", proxy_endpoint: "http://10.0.0.9:8096" },
  ]);
  assert.equal(options.length, MEMORYHUB_CLIENTS.length * 2);
  assert.equal(options[0].value, "http://10.0.0.9:8096/codebuddy/default");
  const claude = options.find((o) => o.clientType === "claude-code" && o.instanceId === "default");
  assert.equal(claude.value, "http://10.0.0.9:8096/claude-code/default");
  const teamPi = options.find((o) => o.clientType === "pi" && o.instanceId === "team-a");
  assert.equal(teamPi.value, "http://10.0.0.9:8096/pi/team-a/v1");
  assert.match(teamPi.label, /团队 A/);
});

test("插件 config hook 注册 magpie-memoryhub 且不覆盖已有配置", async () => {
  setupConfig();
  try {
    const hooks = await MemoryHubAuthPlugin({});
    const cfg = { provider: { [PROVIDER]: { name: "已配置" } } };
    await hooks.config(cfg);
    assert.equal(cfg.provider[PROVIDER].name, "已配置");

    const fresh = {};
    await hooks.config(fresh);
    assert.equal(fresh.provider[PROVIDER].name, "magpie-memoryhub");
    assert.equal(fresh.provider[PROVIDER].npm, "@ai-sdk/anthropic");
    assert.equal(fresh.provider[PROVIDER].api, "http://memoryhub.invalid");
    assert.deepEqual(fresh.provider[PROVIDER].models, {});
  } finally {
    cleanupEnv();
  }
});

test("登录方式是 OAuth 浏览器表单，可取消等待", async () => {
  setupConfig();
  try {
    const method = _internal.buildMethod();
    assert.equal(method.type, "oauth");
    assert.equal(method.label, "登录 MemoryHub");
    const controller = new AbortController();
    const started = await method.authorize({}, { signal: controller.signal });
    assert.match(started.url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]+$/);
    assert.equal(started.method, "auto");
    assert.equal(typeof started.callback, "function");
    const waiting = started.callback("", { signal: controller.signal });
    controller.abort();
    const result = await waiting;
    assert.equal(result.type, "failed");
  } finally {
    cleanupEnv();
  }
});

test("登录输入校验：密码留空复用、手动地址和手动网关", (t) => {
  setupConfig();
  t.after(cleanupEnv);
  const userKey = "sk-mem-test-1234";
  assert.match(normalizeUserKey("").error, /用户 Key/);
  assert.match(normalizeUserKey("short").error, /至少 8 位/);
  assert.ok(normalizeUserKey("has space key").error);
  assert.equal(normalizeUserKey(` ${userKey} `).key, userKey);

  const base = "http://10.0.0.9:8096/claude-code/team-a";
  const ok = validateLoginInputs({
    userKey,
    anthropicBase: `${base}/`,
    panelUrl: "http://10.0.0.9:8125/#/team/api-keys",
    clientType: "claude-code",
    instanceId: "team-a",
    gateway: "local",
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.key, userKey);
  assert.deepEqual(ok.metadata, {
    anthropicBase: base,
    panelUrl: "http://10.0.0.9:8125",
    clientType: "claude-code",
    instanceId: "team-a",
    gateway: "local",
  });

  const manual = validateLoginInputs({
    userKey,
    anthropicBase: "manual",
    manualBase: `${base}/v1/`,
    gateway: "manual",
    manualUrl: "http://10.0.0.5:3425/v1",
    manualKey: MANUAL_KEY,
  });
  assert.equal(manual.ok, true);
  assert.deepEqual(manual.metadata, {
    anthropicBase: "manual",
    manualBase: `${base}/v1`,
    gateway: "manual",
    manualUrl: "http://10.0.0.5:3425",
    manualKey: MANUAL_KEY,
  });

  assert.match(validateLoginInputs({ userKey: "x", anthropicBase: base }).error, /用户 Key/);
  assert.ok(validateLoginInputs({ userKey, anthropicBase: "ftp://bad" }).error);
  assert.ok(validateLoginInputs({ userKey, anthropicBase: base, gateway: "manual", manualUrl: "", manualKey: MANUAL_KEY }).error);
  assert.ok(validateLoginInputs({ userKey, anthropicBase: base, gateway: "manual", manualUrl: "http://10.0.0.5:3425" }).error);
});

test("浏览器登录服务：页面、地址发现、模型预览与提交", async () => {
  setupConfig();
  const realFetch = globalThis.fetch;
  const session = await createLoginSession({
    existingAuth: null,
    panelFetch: async (url) => {
      assert.equal(url, "http://10.0.0.9:8125/api/v1/meta/instances");
      return new Response(
        JSON.stringify({
          instances: [{ instance_id: "team-a", name: "团队 A", proxy_endpoint: "http://10.0.0.9:8096" }],
        }),
        { status: 200 },
      );
    },
  });
  const mock = mockFetch(async (url) => {
    if (url === "http://127.0.0.1:3425/v1/models") {
      return new Response(JSON.stringify(sampleModels), { status: 200 });
    }
    throw new Error(`unexpected url: ${url}`);
  });
  try {
    const page = await realFetch(session.url);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /登录 MemoryHub/);
    assert.match(html, /id="modelSelected"/);
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    assert.ok(script);
    new vm.Script(script);

    const options = await (await realFetch(`${session.url}/options`)).json();
    assert.equal(options.prefill.userKeyPresent, false);
    assert.equal(options.prefill.panelUrl, "");
    assert.deepEqual(options.gatewayOptions.map((o) => o.value), ["local", "remote:office", "manual"]);
    assert.equal(options.defaultGateway, "local");

    const addressesRes = await realFetch(
      `${session.url}/addresses?panelUrl=${encodeURIComponent("http://10.0.0.9:8125/#/team/api-keys")}`,
    );
    const addresses = await addressesRes.json();
    assert.equal(addressesRes.status, 200);
    assert.equal(addresses.ok, true);
    assert.equal(addresses.panelUrl, "http://10.0.0.9:8125");
    assert.equal(addresses.addresses.length, MEMORYHUB_CLIENTS.length);
    const base = addresses.addresses.find((a) => a.clientType === "claude-code").value;
    assert.equal(base, "http://10.0.0.9:8096/claude-code/team-a");

    const modelsRes = await realFetch(`${session.url}/models`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ gateway: "local" }),
    });
    const models = await modelsRes.json();
    assert.equal(modelsRes.status, 200);
    assert.equal(models.ok, true);
    assert.equal(models.total, 2);
    assert.deepEqual(models.models.map((m) => m.id), ["workbuddy/deepseek-v4.1-flash", "codearts/glm-5.3"]);
    assert.equal(mock.calls[0].url, "http://127.0.0.1:3425/v1/models");

    const waiting = session.wait();
    const submitRes = await realFetch(`${session.url}/submit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        userKey: USER_KEY,
        anthropicBase: base,
        panelUrl: "http://10.0.0.9:8125/#/team/api-keys",
        clientType: "claude-code",
        instanceId: "team-a",
        gateway: "local",
        enabledModels: ["workbuddy/deepseek-v4.1-flash", "workbuddy/deepseek-v4.1-flash"],
      }),
    });
    assert.equal(submitRes.status, 200);
    assert.equal((await submitRes.json()).ok, true);
    const result = await waiting;
    assert.equal(result.type, "success");
    assert.equal(result.key, USER_KEY);
    assert.deepEqual(result.metadata, {
      anthropicBase: base,
      panelUrl: "http://10.0.0.9:8125",
      clientType: "claude-code",
      instanceId: "team-a",
      gateway: "local",
      enabledModels: ["workbuddy/deepseek-v4.1-flash"],
    });
  } finally {
    mock.restore();
    session.close();
    cleanupEnv();
  }
});

test("浏览器登录服务：重新登录预填但不返回密钥，留空复用旧密钥", async () => {
  setupConfig({
    "plugin-auth.json": {
      [PROVIDER]: {
        type: "api",
        key: USER_KEY,
        metadata: {
          anthropicBase: "http://10.0.0.9:8096/claude-code/team-a",
          clientType: "claude-code",
          instanceId: "team-a",
          panelUrl: "http://10.0.0.9:8125",
          gateway: "manual",
          manualUrl: "http://10.0.0.5:3425",
          manualKey: MANUAL_KEY,
          enabledModels: ["workbuddy/deepseek-v4.1-flash"],
        },
      },
    },
  });
  const realFetch = globalThis.fetch;
  const session = await createLoginSession();
  try {
    const options = await (await realFetch(`${session.url}/options`)).json();
    assert.equal(options.prefill.userKeyPresent, true);
    assert.equal(options.prefill.manualKeyPresent, true);
    assert.equal(options.prefill.panelUrl, "http://10.0.0.9:8125");
    assert.equal(options.prefill.anthropicBase, "http://10.0.0.9:8096/claude-code/team-a");
    assert.equal(options.prefill.gateway, "manual");
    assert.equal(options.prefill.manualUrl, "http://10.0.0.5:3425");
    assert.deepEqual(options.prefill.enabledModels, ["workbuddy/deepseek-v4.1-flash"]);
    assert.equal("key" in options.prefill, false);
    assert.equal("manualKey" in options.prefill, false);

    const waiting = session.wait();
    const res = await realFetch(`${session.url}/submit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        userKey: "",
        anthropicBase: "http://10.0.0.9:8096/claude-code/team-a",
        panelUrl: "http://10.0.0.9:8125",
        gateway: "manual",
        manualUrl: "http://10.0.0.5:3425/v1",
        manualKey: "",
      }),
    });
    assert.equal(res.status, 200);
    const result = await waiting;
    assert.equal(result.type, "success");
    assert.equal(result.key, USER_KEY);
    assert.equal(result.metadata.manualKey, MANUAL_KEY);
    assert.equal(result.metadata.manualUrl, "http://10.0.0.5:3425");
    assert.deepEqual(result.metadata.enabledModels, ["workbuddy/deepseek-v4.1-flash"]);
  } finally {
    session.close();
    cleanupEnv();
  }
});

test("浏览器登录服务：提交校验失败返回错误，取消等待返回 failed", async () => {
  setupConfig();
  const realFetch = globalThis.fetch;
  const session = await createLoginSession({ existingAuth: null });
  try {
    const bad = await realFetch(`${session.url}/submit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userKey: "short", anthropicBase: "http://10.0.0.9:8096/claude-code/team-a" }),
    });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /用户 Key/);

    const wrongType = await realFetch(`${session.url}/submit`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{}",
    });
    assert.equal(wrongType.status, 415);

    const controller = new AbortController();
    const waiting = session.wait(controller.signal);
    controller.abort();
    const result = await waiting;
    assert.equal(result.type, "failed");
    assert.match(result.error, /登录已取消/);
  } finally {
    session.close();
    cleanupEnv();
  }
});

test("mapModel 转换 Magpie /v1/models 元数据", () => {
  const model = mapModel(sampleModels.data[0]);
  assert.equal(model.id, "workbuddy/deepseek-v4.1-flash");
  assert.equal(model.name, "DeepSeek V4.1 Flash");
  assert.equal(model.limit.context, 1000000);
  assert.equal(model.limit.output, 384000);
  assert.equal(model.reasoning, true);
  assert.deepEqual(Object.keys(model.variants), ["low", "high", "max"]);
  assert.equal(model.capabilities.attachment, true);
  assert.equal(model.capabilities.input.image, true);
  assert.equal(model.tag, "1M context");
  assert.equal(model.cost.input, 1);
  assert.equal(model.cost.output, 4);
  assert.ok(Math.abs(model.cost.cache.read - 0.2) < 1e-9);
});

test("isOwnOrRoutingGroup 过滤自身模型和路由组", () => {
  assert.equal(isOwnOrRoutingGroup({ id: "memoryhub/codearts/glm-5.3", owned_by: "memoryhub" }), true);
  assert.equal(isOwnOrRoutingGroup({ id: "magpie-memoryhub/codearts/glm-5.3", owned_by: "magpie-memoryhub" }), true);
  assert.equal(isOwnOrRoutingGroup({ id: "magpie-memoryhub/workbuddy/deepseek-v4.1-flash" }), true);
  assert.equal(
    isOwnOrRoutingGroup({ id: "memoryhub-plugin/workbuddy/deepseek-v4.1-flash", owned_by: "memoryhub-plugin" }),
    true,
  );
  assert.equal(isOwnOrRoutingGroup({ id: "memoryhub-plugin/workbuddy/deepseek-v4.1-flash" }), true);
  assert.equal(isOwnOrRoutingGroup({ id: "auto/deepseek-v4.1-flash" }), true);
  assert.equal(isOwnOrRoutingGroup({ id: "foo/bar", magpie_label: "Foo · routing group" }), true);
  assert.equal(isOwnOrRoutingGroup(sampleModels.data[3]), false);
});

test("chat.headers 为自身 provider 补回 Claude Code 会话头", async () => {
  const hooks = await MemoryHubAuthPlugin({});
  for (const id of ["magpie-memoryhub", PROVIDER, "memoryhub", "memoryhub-plugin"]) {
    const out = { headers: {} };
    await hooks["chat.headers"](
      { sessionID: "sess-1", provider: { info: { id } } },
      out,
    );
    assert.equal(out.headers["x-claude-code-session-id"], "sess-1");
  }
  const other = { headers: {} };
  await hooks["chat.headers"](
    { sessionID: "sess-1", provider: { info: { id: "workbuddy" } } },
    other,
  );
  assert.deepEqual(other.headers, {});
  const empty = { headers: {} };
  await hooks["chat.headers"]({ provider: { info: { id: "magpie-memoryhub" } } }, empty);
  assert.deepEqual(empty.headers, {});
});

test("provider.models 从本机网关拉取并过滤/转换", async () => {
  setupConfig();
  const mock = mockFetch(async () => new Response(JSON.stringify(sampleModels), { status: 200 }));
  try {
    const hooks = await MemoryHubAuthPlugin({});
    const models = await hooks.provider.models(
      { models: {} },
      { auth: { type: "api", key: USER_KEY, metadata: { gateway: "local" } } },
    );
    assert.equal(mock.calls.length, 1);
    assert.equal(mock.calls[0].url, "http://127.0.0.1:3425/v1/models");
    assert.deepEqual(Object.keys(models), ["workbuddy/deepseek-v4.1-flash", "codearts/glm-5.3"]);
    assert.equal(models["workbuddy/deepseek-v4.1-flash"].limit.context, 1000000);
  } finally {
    mock.restore();
    cleanupEnv();
  }
});

test("provider.models 按登录时启用的模型过滤", async () => {
  setupConfig();
  const mock = mockFetch(async () => new Response(JSON.stringify(sampleModels), { status: 200 }));
  try {
    const hooks = await MemoryHubAuthPlugin({});
    const models = await hooks.provider.models(
      { models: {} },
      {
        auth: {
          type: "api",
          key: USER_KEY,
          metadata: { gateway: "local", enabledModels: ["codearts/glm-5.3"] },
        },
      },
    );
    assert.deepEqual(Object.keys(models), ["codearts/glm-5.3"]);
  } finally {
    mock.restore();
    cleanupEnv();
  }
});

test("provider.models 对远端手动网关带 Bearer key 拉取", async () => {
  setupConfig();
  const mock = mockFetch(async () => new Response(JSON.stringify(sampleModels), { status: 200 }));
  try {
    const hooks = await MemoryHubAuthPlugin({});
    const models = await hooks.provider.models(
      { models: {} },
      {
        auth: {
          type: "api",
          key: USER_KEY,
          metadata: { gateway: "manual", manualUrl: "http://10.0.0.5:3425/v1", manualKey: MANUAL_KEY },
        },
      },
    );
    assert.equal(mock.calls[0].url, "http://10.0.0.5:3425/v1/models");
    const headers = new Headers(mock.calls[0].init.headers);
    assert.equal(headers.get("authorization"), `Bearer ${MANUAL_KEY}`);
    assert.equal(Object.keys(models).length, 2);
  } finally {
    mock.restore();
    cleanupEnv();
  }
});

test("provider.models 失败时保留旧列表并标记原因", async () => {
  setupConfig();
  const mock = mockFetch(async () => new Response("boom", { status: 502 }));
  try {
    const hooks = await MemoryHubAuthPlugin({});
    const previous = { "old/model": { id: "old/model", name: "Old" } };
    const models = await hooks.provider.models(
      { models: previous },
      { auth: { type: "api", key: USER_KEY, metadata: { gateway: "local" } } },
    );
    assert.equal(models["old/model"].name, "Old");
    assert.equal(models[Symbol.for("magpie.fellBack")], true);
    assert.match(models[Symbol.for("magpie.fellBackWhy")], /HTTP 502/);
  } finally {
    mock.restore();
    cleanupEnv();
  }
});

test("loader 请求注入 p-url / p-api-key 并保留 Anthropic key 与 baseURL", async () => {
  setupConfig();
  const mock = mockFetch(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
  try {
    const hooks = await MemoryHubAuthPlugin({});
    const auth = {
      type: "api",
      key: USER_KEY,
      metadata: {
        anthropicBase: "http://10.0.0.9:8096/claude-code/default",
        gateway: "manual",
        manualUrl: "http://10.0.0.5:3425/v1",
        manualKey: MANUAL_KEY,
      },
    };
    const options = await hooks.auth.loader(async () => auth);
    assert.equal(options.baseURL, "http://10.0.0.9:8096/claude-code/default/v1");
    assert.equal(options.apiKey, USER_KEY);

    await options.fetch(`${options.baseURL}/messages`, {
      method: "POST",
      headers: { "x-api-key": USER_KEY, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(mock.calls[0].url, "http://10.0.0.9:8096/claude-code/default/v1/messages");
    const headers = new Headers(mock.calls[0].init.headers);
    assert.equal(headers.get("p-url"), "http://10.0.0.5:3425");
    assert.equal(headers.get("p-api-key"), MANUAL_KEY);
    assert.equal(headers.get("x-api-key"), USER_KEY);
  } finally {
    mock.restore();
    cleanupEnv();
  }
});

test("loader 使用登录时选择的 MemoryHub 接入地址", async () => {
  setupConfig();
  const mock = mockFetch(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
  try {
    const hooks = await MemoryHubAuthPlugin({});
    const auth = {
      type: "api",
      key: USER_KEY,
      metadata: {
        anthropicBase: "http://10.0.0.9:8096/claude-code/team-a",
        gateway: "local",
      },
    };
    const options = await hooks.auth.loader(async () => auth);
    assert.equal(options.baseURL, "http://10.0.0.9:8096/claude-code/team-a/v1");
    await options.fetch(`${options.baseURL}/messages`, { method: "POST", headers: {}, body: "{}" });
    assert.equal(mock.calls[0].url, "http://10.0.0.9:8096/claude-code/team-a/v1/messages");
  } finally {
    mock.restore();
    cleanupEnv();
  }
});

test("listGatewayModels 本机网关 401 时用网关 key 重试", async () => {
  setupConfig();
  const mock = mockFetch(async (_url, init, count) => {
    if (count === 1) return new Response("unauthorized", { status: 401 });
    const headers = new Headers(init.headers);
    assert.equal(headers.get("authorization"), `Bearer ${LAN_KEY}`);
    return new Response(JSON.stringify(sampleModels), { status: 200 });
  });
  try {
    const gateway = resolveGateway({ metadata: { gateway: "local" } });
    const list = await listGatewayModels(gateway);
    assert.equal(list.length, 4);
    assert.equal(mock.calls.length, 2);
  } finally {
    mock.restore();
    cleanupEnv();
  }
});

test("fallbackModels 保留原列表并带标记", () => {
  const out = fallbackModels({ a: { id: "a" } }, "why");
  assert.equal(out.a.id, "a");
  assert.equal(out[Symbol.for("magpie.fellBack")], true);
  assert.equal(out[Symbol.for("magpie.fellBackWhy")], "why");
});
