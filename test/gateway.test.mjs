import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import {
  PROVIDER, MEMORYHUB_CLIENTS, gatewayRoot, memoryHubBase, memoryHubPanelUrl,
  normalizeMemoryHubBase, normalizePanelUrl, fetchMemoryHubInstances, memoryHubAddressOptions,
  normalizeUrl, normalizeKey, gatewayOptions, localGatewayInfo, localGatewayInfos,
  remoteGateways, resolveGateway,
} from "../src/gateway.mjs";
import { MemoryHubAuthPlugin } from "../index.mjs";
import { LAN_KEY, REMOTE_KEY, MANUAL_KEY, setupConfig, mockFetch } from "./fixtures.mjs";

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
  }
});

test("未开启局域网共享时不出现在本机候选", () => {
  setupConfig({ "settings.json": { lan: false } });
  const local = localGatewayInfo();
  assert.equal(local.available, false);
  assert.equal(local.reason, "未开启局域网共享");
  const options = gatewayOptions();
  assert.equal(options.some((o) => o.value === "local"), false);
});

test("resolveGateway 支持 local / remote / manual", () => {
  setupConfig();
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
});

test("memoryHubBase 自动补全 /v1、不写死默认地址", () => {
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
});

test("normalizePanelUrl 支持粘贴面板页面地址，可读环境变量", () => {
  assert.equal(normalizePanelUrl("http://10.0.0.9:8125/#/team/api-keys").url, "http://10.0.0.9:8125");
  assert.equal(normalizePanelUrl("http://10.0.0.9:8125/api/v1/meta/instances/").url, "http://10.0.0.9:8125");
  assert.equal(normalizePanelUrl("https://panel.example.com/base/").url, "https://panel.example.com/base");
  assert.ok(normalizePanelUrl("").error);
  assert.ok(normalizePanelUrl("ftp://host").error);
  assert.ok(normalizePanelUrl("http://bad host").error);
  assert.equal(memoryHubPanelUrl(), "");
  process.env.MEMORYHUB_PANEL_URL = "http://10.0.0.9:8125/#/team/api-keys";
  assert.equal(memoryHubPanelUrl(), "http://10.0.0.9:8125");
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
});

test("手动模式不读配置，远程仅查 providers，本机端口只读取一次", (t) => {
  const dir = setupConfig();
  const read = t.mock.method(fs, "readFileSync");
  const files = () => read.mock.calls.map((call) => path.relative(dir, call.arguments[0]));
  resolveGateway({ metadata: { gateway: "manual", manualUrl: "https://example.com", manualKey: MANUAL_KEY } });
  assert.deepEqual(files(), []);
  resolveGateway({ metadata: { gateway: "remote:office" } });
  assert.deepEqual(files(), ["providers.json"]);
  read.mock.resetCalls();
  resolveGateway({ metadata: { gateway: "local" } });
  assert.equal(files().filter((file) => file === "gateway.json").length, 1);
  assert.throws(() => resolveGateway({ metadata: { gateway: "unknown" } }), /未知/);
});

test("地址拒绝内嵌凭据，模型和实例入口不接受查询参数或片段", () => {
  for (const normalize of [normalizePanelUrl, normalizeMemoryHubBase, normalizeUrl]) {
    assert.ok(normalize("https://name:password@host.example").error);
  }
  for (const suffix of ["?secret=example", "#secret"]) {
    assert.ok(normalizeMemoryHubBase("https://host.example/" + suffix).error);
    assert.ok(normalizeUrl("https://host.example/" + suffix).error);
  }
  assert.deepEqual(memoryHubAddressOptions([{ instance_id: "a", proxy_endpoint: "https://name:password@host.example" }]), []);
});
