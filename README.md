# magpie-memoryhub

让 Magpie 通过自部署的 TencentDB Agent Memory（MemoryHub）调用已有的模型服务。插件提供浏览器登录页，可自动发现 MemoryHub 实例，并从本机 Magpie、远程 Magpie 或自定义网关获取模型列表。

登录页可为每个实例生成 CodeBuddy、Claude Code、WorkBuddy、Codex、DeepSeek Harness（dsh）、OpenCode、OpenClaw、Hermes 和 Pi 的接入地址。

> [!IMPORTANT]
> 推理时，插件会通过 `p-url` 和 `p-api-key` 请求头，把**模型网关地址和密钥**发送给所选的 MemoryHub 实例。请只连接可信实例，优先使用 HTTPS。不要在仓库、Issue 或截图中公开真实密钥、配置文件或临时登录链接。

## 快速开始

使用前请安装 Magpie，准备好 MemoryHub 面板地址或客户端接入地址，以及面板 **API Keys** 页面中的用户 Key。确认所选模型网关既能从本机访问，也能从 MemoryHub 所在的服务器访问。

### 1. 安装并登录

```bash
magpie plugin add github:heianqishizhisuiyuan/magpie-memoryhub
magpie plugin login magpie-memoryhub
```

安装后也可以在 Magpie 的 **Providers** 中选择 `magpie-memoryhub`，点击「登录」。浏览器会打开本机临时登录页，页面有效期为 5 分钟。

### 2. 在浏览器中配置

| 登录页选项 | 填写方式 |
| --- | --- |
| MemoryHub 面板地址 | 粘贴面板地址，如 `https://panel.example.com`，点击「获取地址列表」。已有完整客户端接入地址时可留空。 |
| 客户端接入地址 | 选择客户端类型和实例，或选择「手动填写接入地址」，填入如 `https://hub.example.com/claude-code/default` 的完整地址。插件会自动补全 `/v1`。 |
| MemoryHub 用户 Key | 填写面板生成的 `sk-mem-…`，用于访问 MemoryHub。这里不要填模型服务的 API Key。 |
| 模型服务 | 从下方三种来源中选择一种。选定后，插件会自动获取模型列表。 |
| 可用模型 | 首次默认全选。可按名称或 ID 搜索，至少保留一个模型。 |

**模型服务怎么选？**

- **本机 Magpie**：开启局域网共享，插件会自动读取地址和密钥。有多个网卡时，选择 MemoryHub 能访问的地址。
- **远程 Magpie**：选择已在 Magpie 中配置的远程网关，插件会沿用它的地址和密钥。
- **手动填写**：填写模型服务地址及其 API Key。服务需要提供 `/v1/models` 接口，并能处理 MemoryHub 转发的推理请求。

点击「登录并返回 Magpie」。看到「登录成功」后，如果系统没有自动切换窗口，手动打开 Magpie 即可，无需重复提交。

### 3. 验证并使用

先查看可用模型：

```bash
magpie provider models magpie-memoryhub
```

**能列出模型不代表推理可用。** 登录页直接从网关获取模型，不验证 MemoryHub 用户 Key。用列表中的模型 ID 替换下例的 `codearts/glm-5.3`，发送一次真实测试请求，可能产生费用：

```bash
magpie provider test magpie-memoryhub codearts/glm-5.3
```

测试成功后，在客户端中选择 `magpie-memoryhub` 下的模型。推理请求会先到达 MemoryHub，再由它转发给所选网关。若 Magpie 提供了会话 ID，插件会通过 `x-claude-code-session-id` 请求头将其传给 MemoryHub，用于支持 Claude Code 首次对话时的资产选择。

## 修改配置与刷新模型

重新登录即可修改配置。登录页不会显示已保存的密钥，标有「已保存，可留空」的字段无需重填。如果客户端地址的协议、主机或端口发生变化，请重新填写用户 Key；如果手动配置的网关根地址发生变化，请重新填写网关 API Key。

- **刷新与保存**：在同一网关刷新时保留仍可用的选择。保存前会重新获取模型列表；网关不可达或所选模型已下线时不会保存。
- **模型过滤**：插件只展示已启用的模型，并排除 `magpie-memoryhub` 自身模型、`auto/*` 和标记为路由组的模型，避免请求回环。
- **历史回退**：运行时获取模型失败，插件会从 Magpie 提供的历史列表中恢复符合上述条件的模型。首次使用可能没有历史记录。

## 常见问题

在登录页展开「连接诊断」，可以查看实例、网关、模型数量、刷新时间和最近的错误。

| 现象 | 处理方法 |
| --- | --- |
| 登录页打不开或已过期 | 在运行 Magpie 的电脑上重新发起登录。登录服务仅监听 `127.0.0.1`。 |
| 无法获取实例 | 检查面板地址及其 `/api/v1/meta/instances` 接口是否能在 6 秒内响应，或改为手动填写客户端接入地址。 |
| 找不到本机网关 | 确认 Magpie 正在运行，已开启局域网共享，有可用的网关密钥和局域网地址。 |
| 找不到远程网关 | 检查 `providers.json` 中的远程服务是否设置了 `preset: "remote-magpie"`，并且地址和密钥均已配置。 |
| 模型列表为空或显示历史回退 | 检查网关的 `/v1/models` 和模型选择，再点击「刷新模型列表」。获取列表限时 8 秒，包含本机重试。 |
| 能列出模型，但推理连接失败 | 从 MemoryHub 所在的服务器检查网关地址和端口是否可达。使用本机 Magpie 时，尤其要确认服务器能访问所选的局域网地址。 |
| 返回 401 或 403 | 获取模型列表时失败，检查网关 API Key；推理时失败，先检查 MemoryHub 用户 Key，再检查网关 API Key。 |

## 环境变量（可选）

| 变量 | 用途 |
| --- | --- |
| `MEMORYHUB_PANEL_URL` | 登录页的默认面板地址，已保存的地址优先。 |
| `MEMORYHUB_ANTHROPIC_BASE` | 未保存客户端接入地址时使用的默认入口，可带或不带 `/v1`。 |
| `MAGPIE_CONFIG_DIR` | 指定 Magpie 配置目录。未设置时使用 `$XDG_CONFIG_HOME/magpie`，若 `XDG_CONFIG_HOME` 也未设置则使用 `~/.config/magpie`。 |

## 本地开发

在仓库的上级目录执行 `magpie plugin add ./magpie-memoryhub` 可安装本地版本。运行测试需要 Node.js 22 或更高版本，在仓库根目录执行：

```bash
npm test
```

测试使用临时配置目录和模拟网关，不会启动真实客户端或发起模型推理。

## 许可证

[MIT](./LICENSE)
