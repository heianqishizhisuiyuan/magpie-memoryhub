# magpie-memoryhub

将 Magpie 接入自部署的 TencentDB Agent Memory（MemoryHub）。通过浏览器配置客户端入口，从本机 Magpie、远程 Magpie 或自定义模型服务自动获取模型列表。

> **使用前确认**：推理请求会将模型网关地址和密钥通过 `p-url`、`p-api-key` 发给所选的 MemoryHub 实例。请只使用你信任的服务，优先使用 HTTPS，不要在仓库或 Issue 中上传真实配置、密钥和登录链接。

## 它做了什么

点击登录后，Magpie 会启动本机临时登录页并在浏览器中打开，**一页表单**一次填完所有信息：

1. **MemoryHub 用户 Key**：从你的 MemoryHub 面板 API Keys 页面获取用户 key（`sk-mem-…`）。
2. **MemoryHub 接入地址**：
   - 填写 MemoryHub 面板地址（例如 `http://<memoryhub-host>:8125/#/team/api-keys`），插件会自动请求面板公开接口 `GET /api/v1/meta/instances` 读取实例，并按面板同样规则生成全部客户端入口供下拉选择：CodeBuddy、Claude Code、WorkBuddy、Codex、deepseek harness (dsh)、OpenCode、OpenClaw、Hermes、Pi。
   - 也可以选择「手动填写接入地址」直接粘贴完整客户端接入地址。
   - 面板地址不写死具体部署 IP；会随登录信息保存，重新登录时自动预填，也可用环境变量 `MEMORYHUB_PANEL_URL` 提供默认值。
3. **模型服务**：选择模型服务来源：
   - **本机 Magpie 模型服务（自动）**：自动读取 `gateway.json` 端口、`caller-keys.json` / `settings.json` 里的 LAN key，并探测本机局域网 IP，**无需手填**。
   - **Remote Magpie（`preset: remote-magpie`）**：自动列出 `providers.json` 里配置的远端网关。
   - **手动填写**：用于任意模型服务或自定义网关，填写**模型服务地址**（例如 `https://api.deepseek.com` 或 Magpie 网关地址）和**模型服务密钥（API Key）**。
4. **可用模型**：选择模型服务后自动从该网关 `/v1/models` 拉取并展示可用模型，可搜索、刷新并通过勾选决定启用哪些模型（默认全选，至少启用一个）；选择会保存到登录信息，插件只向 Magpie 暴露已启用的模型。

登录页会预填当前配置（不含密码类字段）；重新登录时用户 Key / 手动网关 key 留空即保持不变，可用来修改接入地址、网关地址或更换 key。提交后页面自动通知 Magpie 完成登录。

之后：

- 模型列表从所选网关 `/v1/models` 实时拉取，过滤 `magpie-memoryhub` / `memoryhub` / `memoryhub-plugin` 自身模型和 `auto/*` 路由组，避免回环。
- 推理请求发往 MemoryHub，同时注入 `p-url`（网关根地址）和 `p-api-key`（网关 key）请求头，由 MemoryHub 转发回你的网关。
- MemoryHub 入口不以 `/v1` 结尾时自动补全 `/v1`（Pi 入口自带 `/v1`，不会重复拼接）。
- 通过 `chat.headers` 将 Claude Code 会话 ID 以 `x-claude-code-session-id` 补回上游，保证 MemoryHub 在有会话的首次对话中弹出资产选择（AskUserQuestion）。
- 网关不可达时回退到 Magpie 提供的历史模型列表（带 `magpie.fellBackWhy` 提示）。首次使用时可能没有历史列表。

## 安装

需要已安装 Magpie，并能访问你的 MemoryHub 实例和模型服务。从 GitHub 安装：

```bash
magpie plugin add github:heianqishizhisuiyuan/magpie-memoryhub
```

也可以将仓库克隆到本地，在其上级目录执行 `magpie plugin add ./magpie-memoryhub`。

## 使用

在 Magpie 界面的 Providers 里添加 `magpie-memoryhub` 并点击登录，或执行：

```bash
magpie plugin login magpie-memoryhub
```

浏览器打开登录表单，填写并提交后回到 Magpie 即可。想修改配置时重新登录同一入口，表单会预填当前值。

登录后用 `magpie provider models magpie-memoryhub` 或 `magpie provider test magpie-memoryhub <model>` 验证；然后在客户端里重新选择 `magpie-memoryhub` 下的模型。

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `MEMORYHUB_PANEL_URL` | MemoryHub 管理面板地址（如 `http://<memoryhub-host>:8125`），登录页「面板地址」的默认值，用于获取实例接入地址；不配置时在登录页填写并随配置保存 |
| `MEMORYHUB_ANTHROPIC_BASE` | 未在登录时选择接入地址时的可选兜底入口；写成不带 `/v1` 或带 `/v1` 都可以，插件会自动补全 `/v1` |
| `MAGPIE_CONFIG_DIR` | 指定 Magpie 配置目录（默认 `~/.config/magpie`，测试沙箱用） |

## 与旧 provider 的迁移

- 旧版本的插件 provider id 为 `memoryhub`，更早的手动 provider 也是 `memoryhub`。新版本统一改为 `magpie-memoryhub`，`providers.json` 里旧的 `memoryhub` 手动配置不会与新插件重名，但需要重新登录新插件生成 `magpie-memoryhub` 的登录信息，并重新选择模型。
- `plugin-auth.json` 里旧的 `memoryhub` 账号条目不会自动迁移（密码类字段不会回显）；重新登录 `magpie-memoryhub` 后如不需要可手动清理旧条目。
- 客户端配置（如 Claude Code / Claude 桌面版里已选的模型）里如果还引用 `memoryhub-plugin/...` 或 `memoryhub/...`，需要改选 `magpie-memoryhub/...` 下的模型。

## 排查

- **登录页打不开 / 无法连接本机登录服务**：回到 Magpie 重新点击登录；登录页由本机 `127.0.0.1` 临时服务提供，5 分钟内有效。
- **获取接入地址失败**：确认填写的是可访问的 MemoryHub 面板地址，浏览器能打开该面板；可临时改用手动填写 Anthropic 接入地址。
- **模型列表为空 / 回退提示**：看 `magpie plugin` 或日志里的 `plugin: …` 行；确认所选网关可访问、已登录，且网关的 `/v1/models` 能返回模型。
- **本机网关不可选**：确认 `settings.json` 中 `lan` 不为 `false`、`caller-keys.json` 有 `lan: true` 的 key、机器有局域网 IPv4 地址；否则改选「手动填写」。
- **远端网关不在列表**：`providers.json` 里需要存在 `preset: "remote-magpie"` 的 provider；或直接手动填写。
- **401/403**：检查 MemoryHub 用户 Key 是否有效；手动模式下检查 `p-api-key` 是否是网关 key（不是 MemoryHub 的 key）。

## 测试

在项目目录使用 Node.js 22 或更高版本运行：

```bash
node --test test/gateway.test.mjs
```

测试使用模拟网关和示例数据，无需提供真实密钥。

## 许可证

[MIT](./LICENSE)
