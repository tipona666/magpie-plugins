# OpenCode Zen Free（多账号 & Magpie IP 代理绑定版）

基于社区版 `zen-free` 插件二开，为 [Magpie](https://usemagpie.ai) 和 [OpenCode](https://opencode.ai) 提供 OpenCode Zen 免费模型接入，并新增**多账号池**与 **Magpie IP 代理绑定**能力（支持单选代理或按 Magpie 代理列表一键批量生成账号）。

- **Provider ID**：`opencode-zen-free`
- **上游仓库**：[`magpie-community/plugins/packages/zen-free`](https://github.com/magpie-community/plugins/tree/main/packages/zen-free)（`@magpie-community/opencode-zen-free-auth@0.1.35`，Commit `b2116249fa2b843a919626d4f7477f96e194b24f`）
- **上游追踪与差异说明**：详见 [UPSTREAM.md](./UPSTREAM.md)

## 相对上游的新增特性

1. **多账号池与会话隔离**
   - 移除上游的 `auth.single: true` 限制，支持在 Magpie 中维护多个 `opencode-zen-free` 账号，配合 Magpie 的轮询/负载均衡、单账号并发（默认 `maxConcurrency: 2`）与 429 自动故障转移，突破单 IP 频控。
   - 按账号作用域隔离生成的 `x-opencode-session` 与链路追踪头（`b3` / `traceparent`），防止一个 IP 触发 429 后故障转移到下一个 IP 时复用被限流的会话 ID。
2. **Magpie IP 代理绑定（两种添加方式）**
   - **选择代理新增账号**：动态读取 Magpie `settings.json` 中已保存的代理列表（支持 HTTP/HTTPS/SOCKS5/SSH 与代理分组），同时支持「直连（direct）」「跟随供应商 / 全局代理」「自定义代理地址」，支持自定义或按代理名自动命名，并自动写入 Magpie 的 `providers.json`（`accountProxies`）。
   - **按 Magpie 代理列表一键批量生成账号**：读取 `settings.json` 中保存的代理列表，按所选范围（全部代理 / 仅独立代理 / 额外附带 1 个直连账号）一次性生成对应账号并绑定 `@<proxyId>`。支持幂等重复执行：后续在 Magpie 新增代理后可再次同步补齐，且不会覆盖你在 Magpie 界面中手动改过的代理绑定。
3. **实时代理展示与卡片一键同步**
   - 每个账号行实时显示当前在 Magpie 中生效的代理名称（如 `OpenCode Zen Free · US-1` / `直连`）。
   - 在卡片上提供 **同步 Magpie 代理账号**（`sync-proxies`）快捷按钮，后续新增代理后可一键补齐账号。
   - 严格保护凭据安全：代理密码与 SSH 私钥绝不写入 `plugin-auth.json` 或提示文案，由 Magpie 原生按 `@<proxyId>` 解析。

## 在 Magpie 中安装使用

如果此前安装过单账号版 `@magpie-community/opencode-zen-free-auth`，请先在 Magpie 中禁用或卸载它，然后执行：

```sh
# 从 GitHub 直接安装
magpie plugin add github:tipona666/magpie-plugins#pkg-zen-free

# 交互式添加账号（单选代理或按代理列表批量生成）
magpie plugin login opencode-zen-free
```

或在 Magpie 桌面端操作：
1. 在 **设置（Settings）→ 代理（Proxies）** 中添加你的 IP 代理。
2. 在 **插件（Plugins）→ 添加插件** 中输入 `github:tipona666/magpie-plugins#pkg-zen-free` 安装。
3. 在 **供应商（Providers）→ 添加 / 添加另一个账号** 中选择 `OpenCode Zen Free`：
   - 选择 **选择代理新增账号**：挑选单个 Magpie 代理 / 直连 / 跟随 / 自定义代理地址并设置账号名。
   - 选择 **根据 Magpie 代理列表一键批量生成账号**：按当前 Magpie 代理列表一键生成并绑定全部账号。
4. 后续也可随时在 Magpie 原生的 **供应商 → OpenCode Zen Free → 高级 → 代理** 中查看或调整任意账号的代理。

## 保留的上游核心能力

完整保留上游 `@magpie-community/opencode-zen-free-auth@0.1.35` 的全部协议与兼容性处理：

- 自动按模型原生协议路由至 `https://opencode.ai/inference/openai/v1`（Chat Completions / Responses）与 `https://opencode.ai/inference/anthropic/v1`（Anthropic Messages）。
- 动态发现 Zen 免费模型列表、上下文窗口与思考档位，离线时回退到内置快照并过滤已下线模型。
- 完整保留 OpenCode 2.2.5+ 请求头仿真、非 OpenCode 工具名哈希映射（`fn_<sha256前12位>`）与回包还原、`<env>` 环境块注入以及流式截断保护。
- 保留无参数 `authorize()` 调用的向后兼容（返回 `{ type: "success", key: "public" }`），兼容 OpenCode 宿主。

## 本地开发与测试

```sh
bun test
```

## 开源协议

[MIT](./LICENSE)
