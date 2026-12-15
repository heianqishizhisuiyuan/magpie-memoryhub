import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { showMagpie } from "../src/desktop.mjs";
import { PROVIDER, MEMORYHUB_CLIENTS } from "../src/gateway.mjs";
import { validateLoginInputs, normalizeUserKey, createLoginSession } from "../src/login.mjs";
import { _internal, MemoryHubAuthPlugin } from "../index.mjs";
import { USER_KEY, MANUAL_KEY, setupConfig, sampleModels, mockFetch } from "./fixtures.mjs";

test("登录方式是 OAuth 浏览器表单，可取消等待", async () => {
  setupConfig();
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
});

test("登录输入校验：密码留空复用、手动地址和手动网关", () => {
  setupConfig();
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
    enabledModels: ["model"],
    gateway: "local",
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.key, userKey);
  assert.deepEqual(ok.metadata, {
    anthropicBase: base,
    panelUrl: "http://10.0.0.9:8125",
    clientType: "claude-code",
    instanceId: "team-a",
    enabledModels: ["model"],
    gateway: "local",
  });

  const manual = validateLoginInputs({
    userKey,
    anthropicBase: "manual",
    manualBase: `${base}/v1/`,
    enabledModels: ["model"],
    gateway: "manual",
    manualUrl: "http://10.0.0.5:3425/v1",
    manualKey: MANUAL_KEY,
  });
  assert.equal(manual.ok, true);
  assert.deepEqual(manual.metadata, {
    anthropicBase: "manual",
    manualBase: `${base}/v1`,
    enabledModels: ["model"],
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
  const session = await createLoginSession({ modelFetch: async () => Response.json(sampleModels) });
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
  }
});

const payload = {
  userKey: USER_KEY, anthropicBase: "https://hub.example/claude-code/team", gateway: "manual",
  manualUrl: "https://models.example", manualKey: MANUAL_KEY, enabledModels: ["workbuddy/deepseek-v4.1-flash"],
};
const httpFetch = globalThis.fetch;
const post = (session, body, route = "submit") => httpFetch(session.url + "/" + route, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});

test("授权与回调使用不同信号时，任一取消均结束所有等待且不唤起桌面", { timeout: 2000 }, async () => {
  for (const index of [0, 1]) {
    const controllers = [new AbortController(), new AbortController()];
    let calls = 0;
    const method = _internal.buildMethod({}, () => calls++);
    const auth = await method.authorize({}, controllers[0]);
    const result = auth.callback("", controllers[1]);
    controllers[index].abort();
    assert.equal((await result).type, "failed");
    assert.deepEqual(await auth.callback(), await result);
    assert.equal(calls, 0);
    await assert.rejects(httpFetch(auth.url));
  }
});

test("登录超时、关闭和浏览器取消都只结算一次", { timeout: 2000 }, async (t) => {
  for (const kind of ["超时", "关闭", "浏览器"]) {
    const session = await createLoginSession({ timeoutMs: kind === "超时" ? 20 : 1000 });
    t.after(session.close);
    const first = session.wait();
    if (kind === "关闭") session.close();
    if (kind === "浏览器") assert.equal((await post(session, {}, "cancel")).status, 200);
    const result = await first;
    assert.equal(result.type, "failed");
    assert.match(result.error, kind === "超时" ? /超时/ : /取消/);
    session.close();
    assert.equal(await session.wait(), result);
  }
});

test("仅成功后唤起一次，启动器失败不影响结果", async (t) => {
  const mock = mockFetch(async () => Response.json(sampleModels));
  t.after(mock.restore);
  let calls = 0;
  const method = _internal.buildMethod({}, () => { calls++; throw new Error("no desktop"); });
  const cancel = new AbortController();
  t.after(() => cancel.abort());
  const auth = await method.authorize({}, cancel);
  const waiting = auth.callback();
  assert.equal((await post(auth, { ...payload, enabledModels: [] })).status, 400);
  assert.equal(calls, 0);
  const response = await post(auth, payload);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal((await waiting).type, "success");
  assert.equal((await auth.callback()).type, "success");
  assert.equal(calls, 1);
});

test("登录回调不等桌面助手退出，异步唤起失败不影响登录", { timeout: 2000 }, async (t) => {
  const mock = mockFetch(async () => Response.json(sampleModels));
  t.after(mock.restore);
  const desktop = Promise.withResolvers();
  const focus = t.mock.fn(() => desktop.promise);
  const cancel = new AbortController();
  t.after(() => cancel.abort());
  const login = await _internal.buildMethod({}, focus).authorize({}, cancel);
  const waiting = login.callback();
  assert.equal((await post(login, payload)).status, 200);
  assert.equal((await waiting).type, "success");
  assert.equal(focus.mock.callCount(), 1);
  desktop.reject(new Error("no desktop"));
  assert.equal((await login.callback()).type, "success");
  assert.equal(focus.mock.callCount(), 1);
});

test("首次自动加载复用提交校验的模型，按账号、网关和密钥隔离，手动刷新仍请求网关", async (t) => {
  const previous = process.env.MAGPIE_WEB_URL;
  process.env.MAGPIE_WEB_URL = "test";
  t.after(() => {
    if (previous === undefined) delete process.env.MAGPIE_WEB_URL;
    else process.env.MAGPIE_WEB_URL = previous;
  });
  const mock = mockFetch(async () => Response.json(sampleModels));
  t.after(mock.restore);
  const hooks = await MemoryHubAuthPlugin();
  const cancel = new AbortController();
  t.after(() => cancel.abort());
  async function submit(form = payload) {
    const login = await hooks.auth.methods[0].authorize({}, cancel);
    const waiting = login.callback();
    assert.equal((await post(login, form)).status, 200);
    const result = await waiting;
    assert.equal(result.type, "success");
    return { type: "api", key: result.key, metadata: structuredClone(result.metadata) };
  }
  const auth = await submit();
  assert.equal(mock.calls.length, 1);
  await hooks.provider.models({}, { auth: { ...auth, key: "another-user" } });
  await hooks.provider.models({}, { auth: { ...auth, metadata: { ...auth.metadata, manualUrl: "https://other.example" } } });
  await hooks.provider.models({}, { auth: { ...auth, metadata: { ...auth.metadata, manualKey: "another-key" } } });
  assert.equal(mock.calls.length, 4);
  const models = await hooks.provider.models({}, { auth });
  assert.equal(mock.calls.length, 4);
  assert.deepEqual(Object.keys(models), payload.enabledModels);
  assert.equal(models[payload.enabledModels[0]].limit.context, 1000000);
  await hooks.provider.models({}, { auth });
  assert.equal(mock.calls.length, 5);
  await submit();
  await hooks.provider.models({}, { auth, refresh: true });
  assert.equal(mock.calls.length, 7);

  setupConfig();
  const local = await submit({ ...payload, gateway: "local", manualUrl: undefined, manualKey: undefined });
  assert.equal(mock.calls.at(-1).url, "http://127.0.0.1:3425/v1/models");
  assert.deepEqual(await hooks.provider.models({}, { auth: local }), models);
  assert.equal(mock.calls.length, 8);
  const next = await hooks.auth.methods[0].authorize({}, cancel);
  const options = await (await httpFetch(next.url + "/options")).json();
  assert.equal(options.status.source, "登录时已核对");
  assert.ok(!JSON.stringify(options).includes(USER_KEY));
});

test("Web 与 SSH 环境均不启动桌面助手或应用", async (t) => {
  const launch = t.mock.fn();
  for (const key of ["MAGPIE_WEB_URL", "SSH_CONNECTION"]) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = "test";
    await showMagpie(launch);
    delete process.env[key];
  }
  assert.equal(launch.mock.callCount(), 0);
});

test("桌面只在无窗口或助手不可用时回退，拒绝切换不会二次启动", async (t) => {
  if (process.env.MAGPIE_WEB_URL || process.env.SSH_CONNECTION) return t.skip("非本机桌面");
  const windows = process.platform === "win32";
  for (const code of windows ? [0, 2, 3, null, "error"] : [0]) {
    const launch = t.mock.fn((command) => {
      const child = new EventEmitter();
      child.unref = () => {};
      if (command.endsWith("powershell.exe") && code !== "error") {
        queueMicrotask(() => child.emit("close", code));
      } else queueMicrotask(() => child.emit("error", new Error("unavailable")));
      return child;
    });
    await showMagpie(launch);
    const calls = launch.mock.calls.map((call) => call.arguments);
    if (windows) {
      const [shell, args, options] = calls.shift();
      assert.match(shell, /powershell\.exe$/i);
      assert.equal(options.windowsHide, true);
      assert.ok(options.timeout > 0);
      assert.ok(!args.join(" ").includes(USER_KEY) && !args.join(" ").includes(MANUAL_KEY));
      if ((code === 2 || code === "error") && process.env.LOCALAPPDATA) {
        const [app, appArgs] = calls.shift();
        assert.match(app, /magpie\.exe$/i);
        assert.deepEqual(appArgs, []);
      }
    } else if (process.platform === "darwin") {
      assert.deepEqual(calls.shift().slice(0, 2), ["/usr/bin/open", ["-a", "Magpie"]]);
    }
    assert.equal(calls.length, 0);
  }
});

test("Windows 前台重试：同时连接两个窗口线程，失败时也释放，不抢回用户切走的窗口", {
  skip: process.platform !== "win32",
}, () => {
  // 只编译实际的重试方法，所有窗口调用均由内存里的假实现接收。
  const script = readFileSync(new URL("../src/focus-windows.ps1", import.meta.url), "utf8");
  const retry = script.match(/public static void Retry\([\s\S]*?\n    \}/)[0];
  const probe = `
$ErrorActionPreference = 'Stop'
Add-Type -Name Window -Namespace Test -MemberDefinition @"
    static uint GetCurrentThreadId() { return 1; }
    static uint GetWindowThreadProcessId(IntPtr w, IntPtr p) { return (uint)w.ToInt32(); }
    static IntPtr GetForegroundWindow() { return (IntPtr)2; }
    static bool AttachThreadInput(uint from, uint to, bool attach) {
        Console.Write((attach ? "+" : "-") + to);
        return to != 4;
    }
    static void BringWindowToTop(IntPtr w) { Console.Write("top" + w); }
    static void SetForegroundWindow(IntPtr w) { Console.Write("focus" + w); }
    ${retry}
"@
[Test.Window]::Retry([IntPtr]3, [IntPtr]2)
[Test.Window]::Retry([IntPtr]4, [IntPtr]2)
[Test.Window]::Retry([IntPtr]3, [IntPtr]5)`;
  const trace = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", probe], {
    windowsHide: true, timeout: 10000, encoding: "utf8",
  });
  assert.equal(trace.trim(), "+2+3top3focus3-3-2+2+4-2");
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
  }
});

test("模型预览按服务商分组，保存时复核，拒绝失效、空目录及网关错误", async (t) => {
  let reply = [{ id: "foo/bar" }, { id: "simple", owned_by: "abc" }, { id: "flat" }];
  const session = await createLoginSession({ modelFetch: async () => reply ? Response.json({ data: reply }) : new Response(null, { status: 503 }) });
  t.after(session.close);
  const data = await (await post(session, payload, "models")).json();
  assert.deepEqual(data.models.map((m) => m.group), ["foo", "abc", "其他"]);
  assert.equal((await post(session, { ...payload, enabledModels: [] })).status, 400);
  assert.equal((await post(session, payload)).status, 409);
  reply = [];
  assert.equal((await post(session, payload)).status, 409);
  reply = null;
  assert.equal((await post(session, payload)).status, 502);
  reply = sampleModels.data;
  assert.equal((await post(session, payload)).status, 200);
  assert.equal((await session.wait()).type, "success");
});

test("切换服务不复用旧密钥或旧模型，预填不回显密码", async (t) => {
  const existingAuth = { key: USER_KEY, metadata: { ...payload } };
  const session = await createLoginSession({ existingAuth, modelFetch: async () => Response.json(sampleModels) });
  t.after(session.close);
  const options = await (await fetch(session.url + "/options")).text();
  assert.ok(!options.includes(USER_KEY) && !options.includes(MANUAL_KEY));
  const changed = { ...payload, manualUrl: "https://models.example/other" };
  assert.equal((await post(session, { ...changed, manualKey: "" })).status, 400);
  assert.equal((await post(session, { ...changed, enabledModels: undefined })).status, 400);
  assert.equal((await post(session, { ...payload, anthropicBase: "https://other.example", userKey: "" })).status, 400);
  const preview = await (await post(session, changed, "models")).json();
  assert.equal(preview.sameGateway, false);
});

test("选择 500 和 501 个模型均不截断", async (t) => {
  const ids = Array.from({ length: 501 }, (_, i) => "m/" + i);
  for (const size of [500, 501]) {
    const session = await createLoginSession({ modelFetch: async () => Response.json({ data: ids.map((id) => ({ id })) }) });
    t.after(session.close);
    const enabledModels = ids.slice(0, size);
    assert.equal((await post(session, { ...payload, enabledModels })).status, 200);
    assert.deepEqual((await session.wait()).metadata.enabledModels, enabledModels);
  }
});

test("模型和提交请求共用 JSON 校验，超出 64 KB 明确报错", async (t) => {
  const session = await createLoginSession();
  t.after(session.close);
  for (const route of ["models", "submit"]) {
    assert.equal((await post(session, null, route)).status, 400);
    assert.equal((await post(session, { userKey: [] }, route)).status, 400);
    assert.equal((await post(session, { userKey: "x".repeat(65536) }, route)).status, 413);
    assert.equal((await fetch(session.url + "/" + route, { method: "POST", body: "{}" })).status, 415);
  }
});
