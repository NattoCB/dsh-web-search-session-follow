/**
 * Pure protocol helpers for web-search-session-follow.
 * No imports: keeps the plugin installable without extra registry fetches,
 * and every function here is directly unit-testable.
 */

/** Default Anthropic-compatible search endpoint (same as builtin provider). */
export const DEFAULT_BASE_URL = "https://api.deepseek.com/anthropic/v1";
export const DEFAULT_API_KEY_ENV = "DEEPSEEK_API_KEY";
export const DEFAULT_API_VERSION = "2023-06-01";
export const DEFAULT_MAX_TOKENS = 4096;
export const DEFAULT_MAX_USES = 5;

/**
 * Normalize one route entry from config into fully-defaulted options.
 * @param {object|undefined} route config route entry
 * @returns {{baseURL: string, apiKeyEnv: string, model?: string, apiKey?: string,
 *            apiVersion: string, maxTokens: number, maxUses: number}}
 */
export function normalizeRoute(route = {}) {
	return {
		baseURL: route.baseURL ?? DEFAULT_BASE_URL,
		apiKeyEnv: route.apiKeyEnv ?? DEFAULT_API_KEY_ENV,
		...(route.model != null && route.model !== "" ? { model: route.model } : {}),
		...(route.apiKey != null && route.apiKey !== "" ? { apiKey: route.apiKey } : {}),
		apiVersion: route.apiVersion ?? DEFAULT_API_VERSION,
		maxTokens: Number.isInteger(route.maxTokens) && route.maxTokens > 0 ? route.maxTokens : DEFAULT_MAX_TOKENS,
		maxUses: Number.isInteger(route.maxUses) && route.maxUses > 0 ? route.maxUses : DEFAULT_MAX_USES
	};
}

/**
 * Resolve which route serves this call from the session's routed provider.
 * @param {{provider?: unknown, model?: unknown}|undefined} routed value of
 *        `agent.session.requestHeader()?.config`
 * @param {Record<string, object>} routes config route table keyed by provider id
 * @returns {{ok: true, provider: string, sessionModel?: string, route: object}
 *          |{ok: false, reason: string}}
 */
export function routeFor(routed, routes) {
	const provider = typeof routed?.provider === "string" ? routed.provider : undefined;
	if (provider === undefined) {
		return {
			ok: false,
			reason: "session-follow: 本次调用不在模型会话内（读不到会话路由的 provider/model），无法按会话凭据搜索"
		};
	}
	const raw = routes?.[provider];
	if (raw === undefined) {
		const known = Object.keys(routes ?? {}).join(", ") || "(空)";
		return {
			ok: false,
			reason:
				`session-follow: 会话路由 "${provider}" 没有配置搜索路由。` +
				`该 provider 的网关若不支持搜索协议（Anthropic Messages + web_search_20250305），` +
				`无法仅靠换 key 修复；请在 cordis.patch.yml 的 routes 中为其指向支持搜索的端点，` +
				`或将会话切到已配置路由的 provider（当前已配置：${known}）。本插件设计为无回退。`
		};
	}
	const sessionModel = typeof routed?.model === "string" && routed.model !== "" ? routed.model : undefined;
	return { ok: true, provider, ...(sessionModel !== undefined ? { sessionModel } : {}), route: normalizeRoute(raw) };
}

/**
 * Credential resolution order: literal route.apiKey → credentials service → env.
 * Mirrors the builtin provider's plane so behavior stays predictable.
 * @param {object} route normalized route
 * @param {{resolve?: (ref: string) => Promise<{value?: string}|undefined>|{value?: string}|undefined}|undefined} credentials
 * @param {NodeJS.ProcessEnv|undefined} env
 */
export async function resolveKey(route, credentials, env = process.env) {
	if (route.apiKey !== undefined) return route.apiKey;
	try {
		const hit = await credentials?.resolve?.(route.apiKeyEnv);
		if (hit?.value != null && hit.value.length > 0) return hit.value;
	} catch {
		// fall through to env; a broken credentials service must not hide the env plane
	}
	const ambient = env?.[route.apiKeyEnv];
	if (ambient != null && ambient.length > 0) return ambient;
	return undefined;
}

/** Build the Anthropic Messages request body for one server-side search. */
export function buildBody(model, query, options) {
	return {
		model,
		max_tokens: options.maxTokens,
		messages: [{ role: "user", content: [{ type: "text", text: `Perform a web search for the query: ${query}` }] }],
		tools: [{ type: "web_search_20250305", name: "web_search", max_uses: options.maxUses }]
	};
}

/** url → cited_text map from text blocks' citations (first occurrence wins). */
function citationSnippets(blocks) {
	const map = new Map();
	for (const block of blocks) {
		if (block.type !== "text") continue;
		for (const cite of block.citations ?? []) {
			if (cite.url?.length > 0 && cite.cited_text?.length > 0 && !map.has(cite.url)) map.set(cite.url, cite.cited_text);
		}
	}
	return map;
}

/**
 * Map an Anthropic Messages response to the seam's normalized search result.
 * Throws when no web_search_tool_result block came back — same contract as the
 * builtin provider: absence of native search is an error, not a prose fallback.
 */
export function mapResponse(response) {
	const blocks = response.content ?? [];
	const resultBlocks = blocks.filter((block) => block.type === "web_search_tool_result");
	if (resultBlocks.length === 0) {
		throw new Error("session-follow: 端点未返回任何 web_search_tool_result 块——请求可能没有触发服务端搜索（检查端点是否支持 web_search_20250305 与模型名）");
	}
	const snippets = citationSnippets(blocks);
	const seen = new Set();
	const sources = [];
	for (const block of resultBlocks) {
		for (const item of block.content ?? []) {
			if (item.type !== "web_search_result" || item.url.length === 0 || seen.has(item.url)) continue;
			seen.add(item.url);
			const snippet = snippets.get(item.url);
			sources.push({
				url: item.url,
				...(item.title != null && item.title.length > 0 ? { title: item.title } : {}),
				...(snippet != null && snippet.length > 0 ? { snippet } : {}),
				...(item.page_age != null && item.page_age.length > 0 ? { publishedAt: item.page_age } : {})
			});
		}
	}
	return { sources, truncated: false };
}

/** Extract a human-readable detail line from a non-2xx JSON body. */
export function errorDetail(bodyText) {
	try {
		const parsed = JSON.parse(bodyText);
		const detail = typeof parsed.error === "string" ? parsed.error : parsed.error?.message ?? parsed.message ?? parsed.error_msg;
		return detail != null && detail.length > 0 ? String(detail) : bodyText.slice(0, 200);
	} catch {
		return bodyText.slice(0, 200);
	}
}
