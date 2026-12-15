import {
  PROVIDER,
  memoryHubBase,
  resolveGateway,
  listGatewayModels,
  mapModel,
  isOwnOrRoutingGroup,
  fallbackModels,
} from "./src/gateway.mjs";
import { createLoginSession } from "./src/login.mjs";

function buildMethod() {
  return {
    type: "oauth",
    label: "登录 MemoryHub",
    async authorize(_inputs, { signal } = {}) {
      if (signal?.aborted) return { type: "failed", error: "登录已取消" };
      let session;
      try {
        session = await createLoginSession();
      } catch (err) {
        return { type: "failed", error: `无法启动本地登录页：${err?.message || String(err)}` };
      }
      const onAbort = () => session.close();
      signal?.addEventListener("abort", onAbort, { once: true });
      return {
        url: session.url,
        instructions: "已打开浏览器登录页，请一次填写 MemoryHub 用户 Key、接入地址和模型网关；提交后这里会自动完成登录。",
        method: "auto",
        async callback(_code, { signal: callbackSignal } = {}) {
          try {
            return await session.wait(callbackSignal || signal);
          } finally {
            signal?.removeEventListener("abort", onAbort);
            session.close();
          }
        },
      };
    },
  };
}

export async function MemoryHubAuthPlugin({ client } = {}) {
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
      methods: [buildMethod()],
      async loader(getAuth) {
        const auth = await getAuth();
        return {
          baseURL: memoryHubBase(auth),
          apiKey: auth?.key ?? "",
          async fetch(input, init) {
            const gateway = resolveGateway(auth);
            const headers = new Headers(init?.headers);
            headers.set("p-url", gateway.root);
            headers.set("p-api-key", gateway.key);
            return fetch(input, { ...init, headers });
          },
        };
      },
    },

    "chat.headers": async (input, output) => {
      const pid = String(input?.provider?.info?.id ?? input?.model?.providerID ?? "");
      // Magpie 网关不一定把客户端的会话头带给上游；MemoryHub 靠它触发首次对话的资产选择。
      if (input?.sessionID && /^(?:magpie-)?memoryhub(?:-plugin(?:-\d+)?)?$/i.test(pid)) {
        output.headers["x-claude-code-session-id"] = input.sessionID;
      }
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        const previous = provider?.models ?? {};
        if (!auth) return previous;
        let gateway;
        try {
          gateway = resolveGateway(auth);
        } catch (err) {
          return fallbackModels(previous, err?.message || String(err));
        }
        try {
          const raw = await listGatewayModels(gateway);
          const usable = raw.filter((item) => item?.id && !isOwnOrRoutingGroup(item));
          if (!usable.length) {
            return fallbackModels(previous, "模型网关没有返回可用模型（已过滤 memoryhub 自身模型和路由组）");
          }
          const enabled = Array.isArray(auth?.metadata?.enabledModels)
            ? auth.metadata.enabledModels.filter((id) => typeof id === "string" && id)
            : [];
          const chosen = enabled.length ? usable.filter((item) => enabled.includes(item.id)) : usable;
          if (!chosen.length) {
            return fallbackModels(previous, "已启用的模型在当前模型网关中不可用，请重新登录 MemoryHub 刷新模型列表");
          }
          const models = {};
          for (const item of chosen) models[item.id] = mapModel(item);
          return models;
        } catch (err) {
          return fallbackModels(
            previous,
            `无法从模型网关获取模型列表：${err?.message || err}。请确认网关可访问且已登录。`,
          );
        }
      },
    },
  };
}

export const _internal = {
  buildMethod,
};
