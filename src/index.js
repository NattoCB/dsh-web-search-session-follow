import {
	buildBody,
	buildOpenRouterBody,
	errorDetail,
	mapOpenRouterResponse,
	mapResponse,
	resolveKey,
	routeFor
} from "./protocol.js";

/** Cordis plugin name used by loader diagnostics. */
export const name = "web-search-session-follow";
/** The web seam this provider registers into. */
export const inject = ["web"];

/** Stable provider id; set `searchProvider: session-follow` on the web seam to select it. */
const PROVIDER_ID = "session-follow";
/** Attribution header, bumped with the package version. */
const USER_AGENT = "dsh-web-search-session-follow/0.1.0";

/**
 * Register a search provider that follows the current session's routed model:
 * each call reads `agents.currentInitiator().session.requestHeader().config`
 * for `{provider, model}`, looks the provider up in the configured route table,
 * and performs the same Anthropic Messages + `web_search_20250305` server-tool
 * request as the builtin deepseek provider — but with THAT route's endpoint,
 * credential reference, and model. No hidden fallback: an unlisted provider is
 * a descriptive error (by explicit design decision).
 *
 * @param {object} ctx cordis plugin context (`ctx.web`, `ctx.get('agents')`, `ctx.get('credentials')`)
 * @param {{routes?: Record<string, object>}} config from cordis.patch.yml insert
 */
export function apply(ctx, config = {}) {
	const routes = config.routes ?? {};
	ctx.web.registerSearchProvider({
		id: PROVIDER_ID,
		available() {
			return true;
		},
		async search(request, signal) {
			const agents = ctx.get("agents");
			const agent = agents?.currentInitiator?.();
			let routedHeader;
			try {
				routedHeader = agent?.session?.requestHeader?.()?.config;
			} catch {
				routedHeader = undefined;
			}
			const picked = routeFor(routedHeader, routes);
			if (!picked.ok) throw new Error(picked.reason);

			const credentials = ctx.get("credentials");
			const apiKey = await resolveKey(picked.route, credentials);
			if (apiKey === undefined) {
				throw new Error(
					`session-follow: 路由 "${picked.provider}" 的搜索凭据不可用：` +
						`credentials 服务中没有 "${picked.route.apiKeyEnv}"，环境变量也未设置。` +
						`请通过 Models 页/credentials 存储，或在路由里写死 apiKey。`
				);
			}

			const isOpenRouter = picked.route.protocol === "openrouter-online";
			const model = picked.route.model ?? picked.sessionModel ?? (isOpenRouter ? undefined : "deepseek-v4-flash");
			if (model === undefined) {
				throw new Error(`session-follow: 会话没有可用的模型名，且路由 "${picked.provider}" 未配置 model——openrouter-online 协议必须知道模型`);
			}
			const endpoint = isOpenRouter ? `${picked.route.baseURL}/chat/completions` : `${picked.route.baseURL}/messages`;
			const body = isOpenRouter ? buildOpenRouterBody(model, request.query, picked.route) : buildBody(model, request.query, picked.route);
			try {
				agent?.session?.append?.("web/session-follow-search-request", {
					provider: picked.provider,
					protocol: picked.route.protocol,
					model,
					endpoint,
					apiKeyEnv: picked.route.apiKeyEnv,
					query: request.query
				});
			} catch {
				// recording is best-effort; never block the search on session append
			}

			const headers = isOpenRouter
				? {
						authorization: `Bearer ${apiKey}`,
						"content-type": "application/json",
						accept: "application/json",
						"user-agent": USER_AGENT
					}
				: {
						"x-api-key": apiKey,
						authorization: `Bearer ${apiKey}`,
						"anthropic-version": picked.route.apiVersion,
						"content-type": "application/json",
						accept: "application/json",
						"user-agent": USER_AGENT
					};
			const response = await fetch(endpoint, {
				method: "POST",
				redirect: "error",
				headers,
				body: JSON.stringify(body),
				...(signal !== undefined ? { signal } : {})
			});
			if (!response.ok) {
				let text = "";
				try {
					text = await response.text();
				} catch {
					text = "";
				}
				throw new Error(
					`session-follow: 搜索端点 HTTP ${response.status}（路由 ${picked.provider} → ${endpoint}）：${errorDetail(text)}`
				);
			}
			const parsed = await response.json();
			return isOpenRouter ? mapOpenRouterResponse(parsed) : mapResponse(parsed);
		}
	});
}
