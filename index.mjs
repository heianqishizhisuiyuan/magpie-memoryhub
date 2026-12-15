import { memoryHubBase, resolveGateway } from "./src/gateway.mjs";
import {
  PROVIDER, listGatewayModels, mapModel, usableModels, fallbackModels, modelError,
} from "./src/models.mjs";
import { createLoginSession } from "./src/login.mjs";
import { showMagpie } from "./src/desktop.mjs";

function buildMethod(options, focus = showMagpie) {
  return {
    type: "oauth",
    label: "登录 MemoryHub",
    async authorize(_inputs, { signal } = {}) {
      if (signal?.aborted) return { type: "failed", error: "登录已取消" };
      let session;
      try {
        session = await createLoginSession({ ...options, signal });
      } catch (err) {
        return { type: "failed", error: `无法启动本地登录页：${err?.message || String(err)}` };
      }
      if (signal?.aborted) return session.wait();
      let focused = false;
      return {
        url: session.url,
        instructions: "请在浏览器中选择接入地址和模型。保存后若未自动切换，请手动返回 Magpie。",
        method: "auto",
        async callback(_code, { signal: callbackSignal } = {}) {
          const result = await session.wait(callbackSignal);
          if (result.type === "success" && !focused) {
            focused = true;
            // Magpie 收到回调才会保存账号，不等待桌面助手退出。
            void Promise.resolve().then(focus).catch(() => {});
          }
          return result;
        },
      };
    },
  };
}

export async function MemoryHubAuthPlugin() {
  const status = {};
  // 登录后 Magpie 会立即加载模型。仅为这一次加载保留提交时核对的列表。
  let submitted;
  function onValidated(key, gateway, models) {
    clearTimeout(submitted?.timer);
    const timer = setTimeout(() => { submitted = undefined; }, 10_000);
    timer.unref();
    submitted = { key, gateway, models, timer, at: Date.now() };
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      const initialApi = memoryHubBase();
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER,
        npm: "@ai-sdk/anthropic",
        // 未配置环境变量或登录前先用占位地址；真实请求由 loader 按账号 metadata 覆盖 baseURL。
        api: initialApi || "http://memoryhub.invalid",
        models: {},
      };
    },

    auth: {
      provider: PROVIDER,
      methods: [buildMethod({ status, onValidated })],
      async loader(getAuth) {
        const auth = await getAuth();
        return {
          baseURL: memoryHubBase(auth),
          apiKey: auth?.key ?? "",
          async fetch(input, init) {
            const gateway = resolveGateway(auth);
            const headers = new Headers(init?.headers ?? input?.headers);
            headers.set("p-url", gateway.root);
            headers.set("p-api-key", gateway.key);
            return fetch(input, { ...init, headers });
          },
        };
      },
    },

    "chat.headers": async (input, output) => {
      const pid = input?.provider?.info?.id ?? input?.model?.providerID;
      // Magpie 网关不一定把客户端的会话头带给上游；MemoryHub 靠它触发首次对话的资产选择。
      if (input?.sessionID && pid === PROVIDER) {
        output.headers["x-claude-code-session-id"] = input.sessionID;
      }
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth, refresh } = {}) {
        const previous = provider?.models ?? {};
        if (!auth) return previous;
        const enabled = auth.metadata?.enabledModels;
        let models;
        try {
          const gateway = resolveGateway(auth);
          let snapshot;
          if (submitted && submitted.key === auth.key && submitted.gateway.mode === gateway.mode &&
              submitted.gateway.root === gateway.root && submitted.gateway.key === gateway.key) {
            clearTimeout(submitted.timer);
            if (!refresh) snapshot = submitted;
            submitted = undefined;
          }
          const raw = snapshot?.models ?? await listGatewayModels(gateway);
          const chosen = usableModels(raw, enabled);
          if (!chosen.length) {
            throw new Error(raw.length ? "网关没有匹配的已启用模型，请重新登录并检查选择" : "网关没有返回可用模型");
          }
          models = Object.fromEntries(chosen.map((item) => [item.id, mapModel(item)]));
          status.lastSuccess = snapshot?.at ?? Date.now();
          status.source = snapshot ? "登录时已核对" : "实时";
        } catch (err) {
          status.lastError = modelError(err);
          models = fallbackModels(previous, status.lastError, enabled);
          status.source = Object.keys(models).length ? "历史回退" : "无可用模型";
        }
        return models;
      },
    },
  };
}

export const _internal = {
  buildMethod,
};
