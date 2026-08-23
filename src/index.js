import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	buildBody,
	buildOpenRouterBody,
	errorDetail,
	mapOpenRouterResponse,
	mapResponse,
	normalizeRoute,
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
const USER_AGENT = "dsh-web-search-session-follow/0.1.1";

/**
 * Resolve the audit root: `$DSH_HOME` when set (matches harness layout),
 * otherwise `~/.dsh`.
 */
function auditRoot() {
	return process.env.DSH_HOME || join(homedir(), ".dsh");
}

/**
 * Best-effort local call audit, one JSON line per search under
 * `<DSH_HOME>/web-search-session-follow/audit.jsonl`.
 *
 * This deliberately does NOT write a session event anymore: v0.1.0 appended
 * a custom `web/session-follow-search-request` event, but the harness core
 * only accepts event types on its fixed `KNOWN_SESSION_EVENT_TYPES` allowlist
 * (`Session.append` offers no way to mark events ignorable). Any session log
 * containing an unknown type fails cold-load validation
 * (`SessionFormatUnsupportedError`) — subagent catalogs rendered those children
 * as unavailable and whole sessions could no longer be reopened from disk.
 * See README "会话日志安全" for the full contract.
 *
 * @param {Record<string, unknown>} entry fields to record (never secrets)
 * @param {string} [root] audit root override (tests); defaults to {@link auditRoot}
 */
export function recordAudit(entry, root = auditRoot()) {
	try {
		const dir = join(root, "web-search-session-follow");
		mkdirSync(dir, { recursive: true });
		appendFileSync(join(dir, "audit.jsonl"), `${JSON.stringify({ time: Date.now(), ...entry })}\n`);
	} catch {
		// auditing is best-effort; never block the search on a local write
	}
}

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
 * @param {{routes?: Record<string, object>, fallback?: "official"|"none"}} config
 *        from cordis.patch.yml insert; `fallback` defaults to `"official"` — a
 *        session routed to an unlisted (or unsupported-dialect) provider is
 *        served by the built-in official DeepSeek search route instead, with
 *        the whole chain explained in any resulting error.
 */
export function apply(ctx, config = {}) {
	const routes = config.routes ?? {};
	/** Built-in official route (same defaults as @deepseek-ai/dsh-web-search-deepseek). */
	const officialFallbackRoute = normalizeRoute({});
	/** `fallback: "official"`（默认）| `"none"` — miss 时回退官方方案还是保持报错。 */
	const fallbackEnabled = config.fallback !== "none";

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

			let route;
			let providerLabel;
			let sessionModel;
			let fallbackNote;
			if (picked.ok) {
				route = picked.route;
				providerLabel = picked.provider;
				sessionModel = picked.sessionModel;
			} else if (fallbackEnabled) {
				route = officialFallbackRoute;
				providerLabel = "builtin-deepseek-official";
				fallbackNote = `${picked.reason}；已自动回退内置官方方案（Anthropic Messages + web_search_20250305）`;
			} else {
				throw new Error(`session-follow: ${picked.reason}。当前配置 fallback:"none"，不回退；可在插件 routes 中为该 provider 指路或删掉该配置恢复默认回退`);
			}

			const runSearch = async () => {
				const credentials = ctx.get("credentials");
				const apiKey = await resolveKey(route, credentials);
				if (apiKey === undefined) {
					throw new Error(
						`路由 "${providerLabel}" 的搜索凭据不可用：` +
							`credentials 服务中没有 "${route.apiKeyEnv}"，环境变量也未设置。` +
							`请通过 Models 页/credentials 存储，或在路由里写死 apiKey。`
					);
				}

				const isOpenRouter = route.protocol === "openrouter-online";
				const model = route.model ?? sessionModel ?? (isOpenRouter ? undefined : "deepseek-v4-flash");
				if (model === undefined) {
					throw new Error(`会话没有可用的模型名，且路由 "${providerLabel}" 未配置 model——openrouter-online 协议必须知道模型`);
				}
				const endpoint = isOpenRouter ? `${route.baseURL}/chat/completions` : `${route.baseURL}/messages`;
				const body = isOpenRouter ? buildOpenRouterBody(model, request.query, route) : buildBody(model, request.query, route);
				recordAudit({
					provider: providerLabel,
					protocol: route.protocol,
					model,
					endpoint,
					apiKeyEnv: route.apiKeyEnv,
					query: request.query,
					fallback: fallbackNote ?? false
				});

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
							"anthropic-version": route.apiVersion,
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
					throw new Error(`搜索端点 HTTP ${response.status}（${endpoint}）：${errorDetail(text)}`);
				}
				const parsed = await response.json();
				return isOpenRouter ? mapOpenRouterResponse(parsed) : mapResponse(parsed);
			};

			try {
				return await runSearch();
			} catch (error) {
				if (!fallbackNote) throw error;
				const detail = error instanceof Error ? error.message : String(error);
				throw new Error(`session-follow: ${fallbackNote}，但回退也失败：${detail}`);
			}
		}
	});
}
