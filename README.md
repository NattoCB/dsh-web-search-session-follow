# dsh-web-search-session-follow

DSH 的 `web_search` 搜索 provider：**按当前会话路由的模型 provider 选择搜索端点与凭据**。

## 与内置 provider（web-search-deepseek）的区别

| | 内置 deepseek-official | 本插件 session-follow |
|---|---|---|
| 端点 | 写死 api.deepseek.com/anthropic/v1 | 按**会话路由的 provider** 查路由表 |
| 凭据 | 固定引用 DEEPSEEK_API_KEY | 用该 provider 路由配置的 apiKeyEnv（凭据解析顺序同内置：字面 apiKey → credentials 服务 → 环境变量） |
| 模型 | 固定 deepseek-v4-flash | 路由可指定；缺省跟随会话当前模型 |
| 回退 | — | **无**（设计决策）：路由表没有的 provider 直接描述性报错 |

协议与内置一致：Anthropic Messages + server-side 工具 `web_search_20250305`。
因此每条路由的端点必须支持该协议——OpenAI chat-completions 网关不行（换 key 救不了 404）。

## 安装

```sh
dsh plugin --profile web add file:/abs/path/to/dsh-web-search-session-follow
```

然后在 `~/.dsh/profiles/web/cordis.patch.yml` 加选择覆盖（插件自带 insert 已随安装生效）：

```yaml
- id: web
  config:
    searchProvider: session-follow
```

重启 `dsh web` 生效。回滚 = 删掉上面的 id: web 覆盖（恢复内置 deepseek-official）。

## 配置路由表

```yaml
config:
  routes:
    deepseek-official:
      baseURL: https://api.deepseek.com/anthropic/v1
      apiKeyEnv: DEEPSEEK_API_KEY
      model: deepseek-v4-flash   # 缺省跟随会话模型
    openrouter:
      protocol: openrouter-online   # OpenRouter 自己的搜索方言
      apiKeyEnv: OPENROUTER_API_KEY # model 缺省跟随会话模型
      maxResults: 5
    # <其他网关 provider id>:
    #   baseURL: https://<支持 anthropic messages + web_search 的端点>/v1
    #   apiKeyEnv: <该网关的凭据名>
```

两种协议方言：
- `anthropic-web-search`（默认）：Anthropic Messages + server-side `web_search_20250305`；
- `openrouter-online`：OpenAI chat/completions + OpenRouter 服务端 web 插件，来源从回复的
  `url_citation` annotations 解析（2026-08-23 用 stealth/ox-alpha + OPENROUTER_API_KEY 实测通过；
  每次搜索 = 一轮带搜索结果的完整 LLM 调用，按 OpenRouter 计费）。

每次调用会话 JSONL 会记录 `web/session-follow-search-request` 事件（不含密钥），便于审计实际打到了哪个端点。

## 测试

```sh
npm test   # node --test，17 例：路由决策 / 凭据解析序 / 响应映射 / 端到端 fetch
```
