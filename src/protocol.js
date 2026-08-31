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
/** OpenRouter serves search through its own dialect on OpenAI chat-completions. */
export const PROTOCOL_ANTHROPIC = "anthropic-web-search";
export const PROTOCOL_OPENROUTER = "openrouter-online";
export const DEFAULT_OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
export const DEFAULT_OPENROUTER_API_KEY_ENV = "OPENROUTER_API_KEY";
/**
 * Z.AI (open.bigmodel.cn) exposes the web_search_20250305 server tool on its
 * Anthropic-compatible coding endpoint, but routes it through its own
 * `web_search_prime` engine: the reply carries a `tool_result` block whose
 * `content` is a JSON string of `{title, link, content, refer}` items instead
 * of Anthropic's `web_search_tool_result`. Same request shape, third dialect.
 */
export const PROTOCOL_ZAI = "zai-web-search";
export const DEFAULT_ZAI_BASE_URL = "https://open.bigmodel.cn/api/anthropic/v1";
export const DEFAULT_ZAI_API_KEY_ENV = "ZAI_CODING_CN_API_KEY";
export const DEFAULT_ZAI_MODEL = "glm-5.3-flash";

/**
 * Normalize one route entry from config into fully-defaulted options.
 * @param {object|undefined} route config route entry; `protocol` picks the wire
 *        dialect ("anthropic-web-search" | "openrouter-online" | "zai-web-search")
 * @returns {{protocol: string, baseURL: string, apiKeyEnv: string, model?: string,
 *            apiKey?: string, apiVersion: string, maxTokens: number,
 *            maxUses: number, maxResults: number}}
 */
export function normalizeRoute(route = {}) {
	const protocol = route.protocol ?? PROTOCOL_ANTHROPIC;
	if (protocol !== PROTOCOL_ANTHROPIC && protocol !== PROTOCOL_OPENROUTER && protocol !== PROTOCOL_ZAI) {
		throw new Error(`session-follow: 未知路由协议 "${protocol}"（支持 ${PROTOCOL_ANTHROPIC} / ${PROTOCOL_OPENROUTER} / ${PROTOCOL_ZAI}）`);
	}
	const isOpenRouter = protocol === PROTOCOL_OPENROUTER;
	const isZai = protocol === PROTOCOL_ZAI;
	return {
		protocol,
		baseURL: route.baseURL ?? (isOpenRouter ? DEFAULT_OPENROUTER_BASE_URL : isZai ? DEFAULT_ZAI_BASE_URL : DEFAULT_BASE_URL),
		apiKeyEnv: route.apiKeyEnv ?? (isOpenRouter ? DEFAULT_OPENROUTER_API_KEY_ENV : isZai ? DEFAULT_ZAI_API_KEY_ENV : DEFAULT_API_KEY_ENV),
		...(route.model != null && route.model !== "" ? { model: route.model } : {}),
		...(route.apiKey != null && route.apiKey !== "" ? { apiKey: route.apiKey } : {}),
		apiVersion: route.apiVersion ?? DEFAULT_API_VERSION,
		maxTokens: Number.isInteger(route.maxTokens) && route.maxTokens > 0 ? route.maxTokens : (isOpenRouter ? 1024 : DEFAULT_MAX_TOKENS),
		maxUses: Number.isInteger(route.maxUses) && route.maxUses > 0 ? route.maxUses : DEFAULT_MAX_USES,
		maxResults: Number.isInteger(route.maxResults) && route.maxResults > 0 ? route.maxResults : (isOpenRouter ? 5 : DEFAULT_MAX_USES)
	};
}

/**
 * Resolve which route serves this call from the session's routed provider.
 * Never throws for a miss: the caller decides between falling back to the
 * built-in official route and surfacing `reason` (fallback mode "none").
 * @param {{provider?: unknown, model?: unknown}|undefined} routed value of
 *        `agent.session.requestHeader()?.config`
 * @param {Record<string, object>} routes config route table keyed by provider id
 * @returns {{ok: true, provider: string, sessionModel?: string, route: object}
 *          |{ok: false, provider?: string, reason: string}}
 */
export function routeFor(routed, routes) {
	const provider = typeof routed?.provider === "string" ? routed.provider : undefined;
	if (provider === undefined) {
		return {
			ok: false,
			reason: "本次调用不在模型会话内（读不到会话路由的 provider/model）"
		};
	}
	const raw = routes?.[provider];
	if (raw === undefined) {
		const known = Object.keys(routes ?? {}).join(", ") || "(空)";
		return {
			ok: false,
			provider,
			reason:
				`会话路由 "${provider}" 没有配置搜索路由（当前已配置：${known}）。` +
				`若该网关不支持任何已实现方言，仅换 key 无法修复，需在 routes 中为其指路。`
		};
	}
	let route;
	try {
		route = normalizeRoute(raw);
	} catch (error) {
		return {
			ok: false,
			provider,
			reason: `会话路由 "${provider}" 的方言配置不被支持：${error instanceof Error ? error.message : String(error)}`
		};
	}
	const sessionModel = typeof routed?.model === "string" && routed.model !== "" ? routed.model : undefined;
	return { ok: true, provider, ...(sessionModel !== undefined ? { sessionModel } : {}), route };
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

/**
 * Build the OpenRouter web-plugin request body (chat-completions dialect).
 * The server-side `web` plugin runs before the model call and attaches
 * `url_citation` annotations to the reply — no `:online` suffix needed.
 */
export function buildOpenRouterBody(model, query, options) {
	return {
		model,
		max_tokens: options.maxTokens,
		messages: [{ role: "user", content: `Perform a web search for the query: ${query}. Answer briefly and cite the sources you used.` }],
		plugins: [{ id: "web", max_results: options.maxResults }]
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

/**
 * Map a Z.AI (bigmodel.cn) response to the seam's normalized search result.
 * Z.AI runs the search through its `web_search_prime` engine and returns a
 * `tool_result` block whose `content` is a stringified source list — in
 * practice single-quoted pseudo-JSON with concatenated top-level arrays
 * (`[{'text': [{'title', 'link', 'content', 'refer'}...]}][[]]`); strict-JSON
 * strings and already-parsed arrays are also accepted. A canonical
 * `web_search_tool_result` block is also accepted (future-proofing). Throws
 * when neither shape appears — same contract as mapResponse: absence of a
 * search-result block is an error, not a prose fallback. The error carries
 * the observed block types and stop_reason (never secrets) for diagnosis.
 */
export function mapZaiResponse(response) {
	const blocks = response.content ?? [];
	for (const block of blocks) {
		if (block.type === "web_search_tool_result") return mapResponse(response);
	}
	for (const block of blocks) {
		if (block.type !== "tool_result") continue;
		const sources = zaiSources(block.content);
		if (sources.length > 0) return { sources, truncated: false };
	}
	throw new Error(
		`session-follow: Z.AI 响应没有可用的 tool_result 搜索结果块` +
			`（blocks=[${blocks.map((block) => block.type).join(",") || "空"}], stop_reason=${response.stop_reason ?? "unknown"}）——` +
			`请求可能没有触发 web_search_prime（检查 baseURL、api 版本与模型名）`
	);
}

/**
 * Z.AI's tool_result content is not always valid JSON: the wire frequently
 * carries single-quoted pseudo-JSON with concatenated top-level arrays
 * (e.g. `[{'text': []}][[]]`). Convert single-quoted strings to double-quoted
 * ones (escaping embedded double quotes); backslash escapes pass through.
 */
function zaiNormalizeQuotes(text) {
	let out = "";
	let inString = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (!inString) {
			if (ch === "'") {
				inString = true;
				out += '"';
			} else {
				out += ch;
			}
			continue;
		}
		if (ch === "\\") {
			out += ch + (text[i + 1] ?? "");
			i++;
		} else if (ch === "'") {
			inString = false;
			out += '"';
		} else if (ch === '"') {
			out += '\\"';
		} else {
			out += ch;
		}
	}
	return out;
}

/** Parse each concatenated top-level `[...]` group; malformed groups are skipped. */
function zaiParseGroups(text) {
	const spans = [];
	let depth = 0;
	let start = -1;
	let inString = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (inString) {
			if (ch === "\\") i++;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') inString = true;
		else if (ch === "[") {
			if (depth === 0) start = i;
			depth++;
		} else if (ch === "]") {
			depth--;
			if (depth === 0 && start !== -1) {
				spans.push(text.slice(start, i + 1));
				start = -1;
			}
		}
	}
	const parsed = [];
	for (const span of spans) {
		try {
			parsed.push(JSON.parse(span));
		} catch {
			// one bad group must not sink the rest
		}
	}
	return parsed.flat();
}

/** Depth-first collect objects that carry a `link`/`url` string field. */
function zaiCollect(value, sink) {
	if (Array.isArray(value)) {
		for (const item of value) zaiCollect(item, sink);
		return;
	}
	if (value === null || typeof value !== "object") return;
	const link = typeof value.link === "string" ? value.link : typeof value.url === "string" ? value.url : "";
	if (link.length > 0) {
		sink.push(value);
		return;
	}
	for (const child of Object.values(value)) zaiCollect(child, sink);
}

/**
 * Parse one tool_result block's content into deduped sources; [] when
 * unparseable. Accepts an already-parsed array, a strict-JSON string, or the
 * real-world single-quoted pseudo-JSON wire format.
 */
function zaiSources(content) {
	let raw = content;
	if (typeof raw === "string") {
		const text = raw.trim();
		try {
			raw = JSON.parse(text);
		} catch {
			const groups = zaiParseGroups(zaiNormalizeQuotes(text));
			if (groups.length === 0) return [];
			raw = groups;
		}
	}
	const items = [];
	zaiCollect(raw, items);
	const seen = new Set();
	const sources = [];
	for (const item of items) {
		const url = typeof item?.link === "string" && item.link.length > 0 ? item.link : typeof item?.url === "string" ? item.url : "";
		if (url.length === 0 || seen.has(url)) continue;
		seen.add(url);
		sources.push({
			url,
			...(typeof item?.title === "string" && item.title.length > 0 ? { title: item.title } : {}),
			...(typeof item?.content === "string" && item.content.length > 0 ? { snippet: item.content } : {})
		});
	}
	return sources;
}

/**
 * Build the ordered attempt plan for one search from the runtime priority
 * list. The special key "session" resolves the routed provider's own route;
 * unknown keys and invalid route configs become skippable failures (never
 * fatal — the chain moves on). Pure; the caller executes the plan.
 * @param {string[]} keys runtime priority list (route keys, may include "session")
 * @param {{provider?: unknown, model?: unknown}|undefined} routed session route header
 * @param {Record<string, object>} routes config route table keyed by provider id
 * @returns {Array<{key: string, ok: true, provider: string, sessionModel?: string, route: object}
 *               |{key: string, ok: false, reason: string}>}
 */
export function planAttempts(keys, routed, routes) {
	const plan = [];
	for (const key of keys) {
		if (key === "session") {
			const picked = routeFor(routed, routes);
			plan.push(
				picked.ok
					? { key, ok: true, provider: picked.provider, ...(picked.sessionModel !== undefined ? { sessionModel: picked.sessionModel } : {}), route: picked.route }
					: { key, ok: false, reason: picked.reason }
			);
			continue;
		}
		const raw = routes?.[key];
		if (raw === undefined) {
			plan.push({ key, ok: false, reason: `路由 "${key}" 不在 routes 配置中，已跳过` });
			continue;
		}
		try {
			plan.push({ key, ok: true, provider: key, route: normalizeRoute(raw) });
		} catch (error) {
			plan.push({ key, ok: false, reason: `路由 "${key}" 配置无效：${error instanceof Error ? error.message : String(error)}` });
		}
	}
	return plan;
}

/**
 * Map an OpenRouter chat-completions response (web plugin) to the seam's
 * normalized search result. Sources come from the reply's `url_citation`
 * annotations; dedupe by url. Throws when no annotation came back — absence
 * of citations means search did not run (or found nothing citable).
 */
export function mapOpenRouterResponse(response) {
	const message = response.choices?.[0]?.message;
	const annotations = Array.isArray(message?.annotations) ? message.annotations : [];
	if (annotations.length === 0) {
		throw new Error("session-follow: OpenRouter 响应没有 url_citation 注释——web 插件可能未生效（检查模型是否支持 plugins 与路由配置）");
	}
	const seen = new Set();
	const sources = [];
	for (const ann of annotations) {
		const cite = ann?.url_citation;
		const url = typeof cite?.url === "string" ? cite.url : "";
		if (ann.type !== "url_citation" || url.length === 0 || seen.has(url)) continue;
		seen.add(url);
		sources.push({
			url,
			...(cite.title != null && cite.title.length > 0 ? { title: cite.title } : {}),
			...(cite.content != null && cite.content.length > 0 ? { snippet: cite.content } : {})
		});
	}
	return { sources, truncated: false };
}
