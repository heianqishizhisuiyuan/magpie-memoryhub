import test from "node:test";
import assert from "node:assert/strict";
import { resolveGateway } from "../src/gateway.mjs";
import { PROVIDER, mapModel, isOwnOrRoutingGroup, usableModels, listGatewayModels, fallbackModels, modelError } from "../src/models.mjs";
import { MemoryHubAuthPlugin } from "../index.mjs";
import { LAN_KEY, MANUAL_KEY, USER_KEY, setupConfig, sampleModels, mockFetch } from "./fixtures.mjs";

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

const otherProviders = ["workbuddy", "memoryhub", "memoryhub-plugin", "memoryhub-plugin-2", "magpie-memoryhub-plugin"];

test("isOwnOrRoutingGroup 仅过滤当前 provider 的模型和路由组", () => {
  assert.equal(isOwnOrRoutingGroup({ id: "codearts/glm-5.3", owned_by: PROVIDER }), true);
  assert.equal(isOwnOrRoutingGroup({ id: `${PROVIDER}/workbuddy/deepseek-v4.1-flash` }), true);
  for (const id of otherProviders) {
    assert.equal(isOwnOrRoutingGroup({ id: `${id}/model`, owned_by: id }), false, id);
  }
  assert.equal(isOwnOrRoutingGroup({ id: "auto/deepseek-v4.1-flash" }), true);
  assert.equal(isOwnOrRoutingGroup({ id: "foo/bar", magpie_label: "Foo · routing group" }), true);
  assert.equal(isOwnOrRoutingGroup(sampleModels.data[3]), false);
});

test("chat.headers 仅为当前 provider 补回 Claude Code 会话头", async () => {
  const hooks = await MemoryHubAuthPlugin({});
  for (const input of [{ provider: { info: { id: PROVIDER } } }, { model: { providerID: PROVIDER } }]) {
    const out = { headers: {} };
    await hooks["chat.headers"]({ sessionID: "sess-1", ...input }, out);
    assert.equal(out.headers["x-claude-code-session-id"], "sess-1");
  }
  for (const id of otherProviders) {
    const out = { headers: {} };
    await hooks["chat.headers"]({ sessionID: "sess-1", provider: { info: { id } } }, out);
    assert.deepEqual(out.headers, {}, id);
  }
  const empty = { headers: {} };
  await hooks["chat.headers"]({ provider: { info: { id: PROVIDER } } }, empty);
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
  }
});

test("fallbackModels 保留原列表并带标记", () => {
  const out = fallbackModels({ a: { id: "a" } }, "why");
  assert.equal(out.a.id, "a");
  assert.equal(out[Symbol.for("magpie.fellBack")], true);
  assert.equal(out[Symbol.for("magpie.fellBackWhy")], "why");
});

test("异常条目、重复 ID、自身模型及路由组不会进入预览或历史回退", () => {
  const list = [null, 1, {}, { id: 0 }, { id: " " }, { id: " auto/a " }, { id: "x", owned_by: PROVIDER },
    { id: "a" }, { id: "a" }, { id: "b" }];
  assert.deepEqual(usableModels(list, ["a", "x", "auto/a"]), [{ id: "a" }]);
  assert.deepEqual(usableModels(null), []);
  const previous = { a: { name: "a" }, b: { id: "b" }, c: { id: "auto/x" }, "auto/x": {}, d: null };
  const result = fallbackModels(previous, "offline", ["a", "c", "auto/x", "d"]);
  assert.deepEqual(Object.keys(result), ["a"]);
  assert.equal(result.a.id, "a");
  assert.deepEqual(Object.keys(fallbackModels(previous, "offline", [])), []);
});

test("本机重试共用 8 秒截止时间，支持上层取消", async (t) => {
  const timeout = new AbortController();
  const abort = new AbortController();
  t.mock.method(AbortSignal, "timeout", (ms) => {
    assert.equal(ms, 8000);
    return timeout.signal;
  });
  const gateway = { mode: "local", loopback: "http://127.0.0.1", key: LAN_KEY };
  let first;
  const fetchFn = async (_, { signal }) => {
    if (!first) {
      first = signal;
      return new Response(null, { status: 403 });
    }
    assert.equal(first, signal);
    timeout.abort(new DOMException("deadline", "TimeoutError"));
    signal.throwIfAborted();
  };
  await assert.rejects(listGatewayModels(gateway, { fetchFn, signal: abort.signal }), (err) => /超时/.test(modelError(err)));
  abort.abort();
  await assert.rejects(listGatewayModels({ root: gateway.loopback, key: LAN_KEY }, {
    signal: abort.signal, fetchFn: async (_, { signal }) => signal.throwIfAborted(),
  }), { name: "AbortError" });
});

test("网关不可达时，仅回退到已启用模型并提供本次插件运行诊断", async (t) => {
  const hooks = await MemoryHubAuthPlugin();
  const auth = { metadata: { gateway: "manual", manualUrl: "https://example.com", manualKey: MANUAL_KEY, enabledModels: ["a"] } };
  const fetchLocal = globalThis.fetch;
  const mock = mockFetch(async (_, init, n) => n === 1 ? Response.json({ data: [{ id: "a" }] }) : new Response(null, { status: 502 }));
  t.after(mock.restore);
  await hooks.provider.models({}, { auth });
  const out = await hooks.provider.models({ models: { a: {}, b: {} } }, { auth });
  assert.deepEqual(Object.keys(out), ["a"]);
  const cancel = new AbortController();
  t.after(() => cancel.abort());
  const login = await hooks.auth.methods[0].authorize({}, cancel);
  const { status } = await (await fetchLocal(login.url + "/options")).json();
  assert.equal(status.source, "历史回退");
  assert.match(status.lastError, /HTTP 502/);
  assert.ok(status.lastSuccess);
});

test("Request 输入保留自带的 Anthropic 头", async (t) => {
  const hooks = await MemoryHubAuthPlugin();
  const loader = await hooks.auth.loader(async () => ({ metadata: {
    gateway: "manual", manualUrl: "https://gw.example", manualKey: MANUAL_KEY,
  } }));
  const mock = mockFetch(async () => Response.json({}));
  t.after(mock.restore);
  await loader.fetch(new Request("https://hub.example/messages", { headers: { "x-api-key": USER_KEY } }));
  assert.equal(mock.calls[0].init.headers.get("x-api-key"), USER_KEY);
  assert.equal(mock.calls[0].init.headers.get("p-api-key"), MANUAL_KEY);
});
