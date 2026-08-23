# dsh-web-search-session-follow

<!-- Hero -->
<div align="center">
  <b style="font-size: 1.15em;">A DSH <code>web_search</code> provider that follows the conversation's routed model — per-provider endpoint, credential, and wire dialect.</b><br /><br />
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/License-MIT-yellow.svg" /></a>
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img alt="platform" src="https://img.shields.io/badge/platform-DeepSeek%20Harness-blue" /></a><br /><br />
  <img alt="会话跟随路由" src="https://img.shields.io/badge/-会话跟随路由-4d6bfe" />
  <img alt="多方言协议" src="https://img.shields.io/badge/-多方言协议-4d6bfe" />
  <img alt="官方方案回退" src="https://img.shields.io/badge/-官方方案回退-4d6bfe" />
  <img alt="零运行时依赖" src="https://img.shields.io/badge/-零运行时依赖-4d6bfe" />
  <img alt="调用审计留痕" src="https://img.shields.io/badge/-调用审计留痕-4d6bfe" /><br /><br />
  <b>每次调用读会话真实路由</b> —— <code>ctx.web.registerSearchProvider</code>
</div>

> **一个替换 DeepSeek Harness 内置 `web_search` 搜索后端的 provider 插件。**
> 内置实现把端点和凭据写死为 DeepSeek 官方（自配网关的用户必现认证失败）；本插件改为**按当前会话路由的
> model provider** 查路由表：用该 provider 自己的端点、凭据引用与协议方言完成搜索，未识别的 provider
> 默认回退内置官方方案，整条链路在报错中透明说明。English: per-session routed search with a
> configurable dialect table and a built-in official fallback.

## 能力

| 能力 | 机制 |
|---|---|
| **会话跟随路由** | 每次 `search` 实时读 `agents.currentInitiator().session.requestHeader().config` 的 `{provider, model}`，不缓存、不猜测 |
| **方言路由表** | 路由条目 `protocol` 二选一：`anthropic-web-search`（Anthropic Messages + server tool `web_search_20250305`）｜`openrouter-online`（chat/completions + 服务端 web 插件，解析 `url_citation` 注释） |
| **官方方案回退** | 未配置或方言不支持的 provider 自动走内置官方路由（同 `@deepseek-ai/dsh-web-search-deepseek` 默认值）；回退失败时错误信息同时说明两跳；`fallback: none` 可关闭 |
| **凭据分平面** | 解析顺序与内置一致：字面 `apiKey` → credentials 服务（`apiKeyEnv` 引用）→ 环境变量；聊天 key 与搜索 key 各管各的 |
| **模型跟随** | 路由未指定 `model` 时使用会话当前模型（openrouter 方言）或内置默认（anthropic 方言） |
| **调用审计** | 每次搜索追加一行 JSON 到 `<DSH_HOME>/web-search-session-follow/audit.jsonl`（provider/endpoint/fallback/query 标记，不含密钥）。**不写会话日志**，原因见「会话日志安全」 |

## 会话日志安全

**本插件绝不向会话日志写自定义事件类型。** Harness 核心对事件类型采取白名单制
（`@deepseek-ai/dsh-session` 的 `KNOWN_SESSION_EVENT_TYPES`），且 `Session.append`
不支持把事件标记为 `ignorable`。写入白名单之外的自定义类型后：会话在内存中一切正常，
但任何冷读（子代理目录树、历史打开、续跑、automation 汇总）都会抛
`SessionFormatUnsupportedError: ... unknown to this harness and not marked ignorable;
refusing to interpret the log — it was likely written by a newer harness`——
子代理在目录里显示为「不可用」、整个会话无法从磁盘重开。

v0.1.0 曾以 `web/session-follow-search-request` 事件做调用审计，正踩中此坑
（v0.1.1 起改为本地文件审计）。已污染的日志可修复：给对应事件行补 `"ignorable":true`
（信封契约允许、seq 不变），或等上游暴露 ignorable / 类型注册机制后原生解决。

## Quick Start

前置：DeepSeek Harness（developer preview，`dsh web` 可用）。

```sh
# 本地目录安装（也可推到 GitHub 后 github:owner/repo 安装）
dsh plugin --profile web add /path/to/dsh-web-search-session-follow
```

在 profile 的 `cordis.patch.yml` 把搜索选择器切到本插件：

```yaml
- id: web
  config:
    searchProvider: session-follow
```

重启 `dsh web` 生效。回滚 = 删除上面的覆盖段，恢复内置行为。

## Configuration

路由表随插件自带默认值安装，可在插件的 `cordis.patch.yml` 或安装副本中调整：

```yaml
config:
  fallback: official        # official（默认）| none：miss 时回退官方方案还是保持报错
  routes:
    deepseek-official:      # key = 会话里看到的 provider id
      baseURL: https://api.deepseek.com/anthropic/v1
      apiKeyEnv: DEEPSEEK_API_KEY
      model: deepseek-v4-flash          # 缺省跟随会话模型（anthropic 方言缺省内置默认）
    openrouter:
      protocol: openrouter-online       # OpenRouter 自己的搜索方言
      apiKeyEnv: OPENROUTER_API_KEY
      maxResults: 5                     # 注入的搜索结果条数
    # <其他 provider id>:
    #   baseURL: https://<支持所选方言的端点>
    #   apiKeyEnv: <该网关的凭据名>
```

| 字段 | 适用方言 | 说明 |
|---|---|---|
| `protocol` | 全部 | 缺省 `anthropic-web-search`；OpenRouter 网关填 `openrouter-online` |
| `baseURL` | 全部 | anthropic 方言自动追加 `/messages`；openrouter 方言追加 `/chat/completions` |
| `apiKeyEnv` / `apiKey` | 全部 | 凭据引用名 / 字面密钥（二选一，字面优先） |
| `model` | 全部 | 缺省跟随会话模型（anthropic 方言最终兜底 `deepseek-v4-flash`） |
| `maxResults` | openrouter | 服务端 web 插件注入的结果条数（默认 5） |
| `maxTokens` / `maxUses` / `apiVersion` | 全部 | 同内置默认（4096 / 5 / 2023-06-01；openrouter `maxTokens` 默认 1024） |

## FAQ

**和内置 provider 的区别？**
内置 `deepseek-official` 只有一个写死的端点 + 一把固定引用的 key；本插件按会话路由切换端点/凭据/方言，
并对未知 provider 回退而非报死。参见上游讨论 [deepseek-harness #408](https://github.com/deepseek-ai/deepseek-harness/discussions/408)、[#1078](https://github.com/deepseek-ai/deepseek-harness/discussions/1078)。

**任意网关都能接吗？**
只有说这两种方言之一的网关可以纯配置接入。网关完全不支持服务端搜索时（如仅 OpenAI chat-completions
的代理），换 key 无法修复——要么让它走回退的官方方案，要么在 `routes` 里把它指向一个支持搜索的端点。

**成本怎么算？**
两种方言都是「一次搜索 = 一轮带搜索结果的完整模型调用」：anthropic 方言计费在端点所属 provider，
openrouter 方言按你 OpenRouter 账号上的模型计费。

## 开发

```sh
npm test   # node --test，21 例：路由决策 / 回退链路 / 凭据解析序 / 双方言响应映射 / 端到端 fetch / 会话日志安全回归
```

## Footer

MIT License · 为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 插件生态编写
