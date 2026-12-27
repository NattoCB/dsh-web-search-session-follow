import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	buildBody,
	buildOpenRouterBody,
	DEFAULT_ZAI_MODEL,
	errorDetail,
	mapOpenRouterResponse,
	mapResponse,
	mapZaiResponse,
	normalizeRoute,
	planAttempts,
	PROTOCOL_OPENROUTER,
	PROTOCOL_ZAI,
	resolveKey
} from "./protocol.js";
import { loadRuntimeConfig, normalizePriority, saveRuntimeConfig } from "./runtime-config.js";
import { handleApiRequest } from "./http-api.js";
import { searchWithAccount } from "./deepseek-account.js";

/** Cordis plugin name used by loader diagnostics. */
export const name = "web-search-session-follow";
/** The seams this plugin wires: the search provider plus the settings HTTP API. */
export const inject = ["web", "webServer"];

/** Stable provider id; set `searchProvider: session-follow` on the web seam to select it. */
const PROVIDER_ID = "session-follow";
/** Attribution header, bumped with the package version. */
const USER_AGENT = "dsh-web-search-session-follow/0.2.0";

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
 * Register a search provider that resolves its backend through a runtime
 * priority chain. Each call:
 *   1. reads the persisted runtime config (`config.json`, fresh every call so
 *      settings-panel edits apply without restart; falls back to the cordis
 *      composition config, then to the classic `["session"]` behavior),
 *   2. plans attempts in priority order — the special key "session" follows
 *      the current session's routed provider, other keys index the route table,
 *   3. runs the first attempt that resolves, collecting failures,
 *   4. when every attempt failed, applies the configured fallback mode:
 *      `"official"` (default) serves via the built-in DeepSeek official route,
 *      `"none"` surfaces one aggregated error explaining every hop.
 *
 * @param {object} ctx cordis plugin context (`ctx.web`, optional `ctx.webServer`,
 *        `ctx.get('agents')`, `ctx.get('credentials')`)
 * @param {{routes?: Record<string, object>, fallback?: "official"|"none", accountSearch?: boolean,
 *          priority?: string[]}} config from cordis.patch.yml insert; `priority`
 *        here is only the deployment seed — once the settings panel saves once,
 *        the persisted config.json takes precedence.
 */
export function apply(ctx, config = {}) {
	const routes = config.routes ?? {};
	/** Built-in official route (same defaults as @deepseek-ai/dsh-web-search-deepseek). */
	const officialFallbackRoute = normalizeRoute({});
	const root = auditRoot();
	const seedPriority = Array.isArray(config.priority) ? config.priority : undefined;

	/** Runtime config read per call: config.json > cordis seed > classic default. */
	const readRuntime = () => {
		const file = loadRuntimeConfig(root);
		return {
			priority: file?.priority ?? normalizePriority(seedPriority),
			fallback: file?.fallback ?? (config.fallback === "none" ? "none" : "official")
		};
	};

	/** Read the current session's routed `{provider, model}` (undefined outside sessions). */
	const initiatingSession = () => ctx.get("agents")?.currentInitiator?.()?.session;
	const liveRoute = () => initiatingSession()?.requestContext?.();
	const currentRouted = () => {
		try {
			const session = initiatingSession();
			return session?.requestContext?.() ?? session?.requestHeader?.()?.config;
		} catch {
			return undefined;
		}
	};

	/**
	 * Execute one planned attempt over the wire and map the response.
	 * @returns {Promise<{result: {sources: Array, truncated: boolean}, meta: object}>}
	 */
	const executeAttempt = async (attempt, request, signal) => {
		const route = attempt.route;
		const credentials = ctx.get("credentials");
		const apiKey = await resolveKey(route, credentials);
		if (apiKey === undefined) {
			throw new Error(
				`路由 "${attempt.provider}" 的搜索凭据不可用：` +
					`credentials 服务中没有 "${route.apiKeyEnv}"，环境变量也未设置。` +
					`请通过 Models 页/credentials 存储，或在路由里写死 apiKey。`
			);
		}

		const isOpenRouter = route.protocol === PROTOCOL_OPENROUTER;
		const isZai = route.protocol === PROTOCOL_ZAI;
		// Model per dialect. openrouter: session model first (a session-routed
		// openrouter call keeps its own model — v0.1 behavior), then the route's
		// pinned search model for direct hops/tests. zai must never inherit a
		// foreign session model name (a deepseek id on the bigmodel endpoint is
		// nonsense); anthropic keeps the classic inherit.
		const model = isOpenRouter
			? (attempt.sessionModel ?? route.model)
			: isZai
				? (route.model ?? DEFAULT_ZAI_MODEL)
				: (route.model ?? attempt.sessionModel ?? "deepseek-v4-flash");
		if (model === undefined) {
			throw new Error(`会话没有可用的模型名，且路由 "${attempt.provider}" 未配置 model——openrouter-online 协议必须知道模型`);
		}
		const endpoint = isOpenRouter ? `${route.baseURL}/chat/completions` : `${route.baseURL}/messages`;
		const body = isOpenRouter ? buildOpenRouterBody(model, request.query, route) : buildBody(model, request.query, route);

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
		const result = isOpenRouter ? mapOpenRouterResponse(parsed) : isZai ? mapZaiResponse(parsed) : mapResponse(parsed);
		return {
			result,
			meta: { provider: attempt.provider, key: attempt.key, protocol: route.protocol, model, endpoint, apiKeyEnv: route.apiKeyEnv }
		};
	};

	ctx.web.registerSearchProvider({
		id: PROVIDER_ID,
		available() {
			return true;
		},
		async search(request, signal) {
			const runtime = readRuntime();
			const routed = currentRouted();
			const useAccount = config.accountSearch === true && runtime.priority.includes("session") &&
				(routed?.provider === "deepseek-account" || request.llmProvider === "deepseek-account");
			if (useAccount && (request.llmProvider !== "deepseek-account" || liveRoute()?.provider !== "deepseek-account")) {
				throw new Error("session-follow: 搜索请求与当前会话的模型路由不一致，请重试。");
			}
			const plan = planAttempts(runtime.priority, routed, routes);
			const failures = [];
			for (const attempt of plan) {
				signal?.throwIfAborted();
				// Only the live session route can request an account grant. Do not
				// switch billing on failure or pass the grant to another endpoint.
				if (useAccount && attempt.key === "session") {
					const { result, meta } = await searchWithAccount(ctx, request.query, signal, USER_AGENT, liveRoute);
					recordAudit({ ...meta, query: request.query, fallback: false });
					return result;
				}
				if (!attempt.ok) {
					failures.push({ key: attempt.key, error: attempt.reason });
					continue;
				}
				try {
					const { result, meta } = await executeAttempt(attempt, request, signal);
					recordAudit({
						...meta,
						query: request.query,
						fallback: false,
						...(failures.length > 0 ? { attempts: failures } : {})
					});
					return result;
				} catch (error) {
					signal?.throwIfAborted();
					failures.push({ key: attempt.key, error: error instanceof Error ? error.message : String(error) });
				}
			}

			const chainNote = failures.length > 0
				? `优先级链全部失败：${failures.map((f) => `${f.key}（${f.error}）`).join(" → ")}`
				: "优先级链为空";
			if (runtime.fallback === "none") {
				throw new Error(`session-follow: ${chainNote}。当前配置 fallback:"none"，不回退；可在设置「Web 搜索」面板调整优先级或回退策略`);
			}
			const officialAttempt = { key: "official", provider: "builtin-deepseek-official", route: officialFallbackRoute };
			try {
				const { result, meta } = await executeAttempt(officialAttempt, request, signal);
				recordAudit({
					...meta,
					query: request.query,
					fallback: `${chainNote}；已自动回退内置官方方案（Anthropic Messages + web_search_20250305）`,
					attempts: failures
				});
				return result;
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				throw new Error(`session-follow: ${chainNote}；已自动回退内置官方方案（Anthropic Messages + web_search_20250305），但回退也失败：${detail}`);
			}
		}
	});

	// Optional wiring: when a webServer exists (web profile), serve the settings
	// panel's JSON API under /web-search/*. Missing webServer (tests, non-web
	// profiles) simply never fires this injection.
	ctx.inject?.(["webServer"], (sctx) => {
		sctx.effect?.(() => sctx.webServer.register({
			kind: "prefix",
			path: "/web-search",
			handler: (req, res) => {
				const send = (code, payload) => {
					res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
					res.end(JSON.stringify(payload));
				};
				const readBody = () => new Promise((resolve) => {
					let data = "";
					req.on("data", (chunk) => { data += chunk; });
					req.on("end", () => {
						try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); }
					});
				});
				(async () => {
					try {
						const url = new URL(req.url, "http://dsh.local");
						const subPath = url.pathname.replace(/^\/web-search\/?/, "");
						const body = req.method === "POST" ? await readBody() : {};
						const out = await handleApiRequest({ method: req.method ?? "GET", subPath, body, io });
						send(out.code, out.body);
					} catch (error) {
						send(500, { error: String((error && error.message) || error) });
					}
				})();
			}
		}), "web-search-session-follow: settings api route");
	});

	/** Route summaries for the settings panel (booleans only — no secret values). */
	const routeSummaries = async () => {
		const credentials = ctx.get("credentials");
		const summaries = {};
		for (const [key, raw] of Object.entries(routes)) {
			try {
				const normalized = normalizeRoute(raw);
				const hit = await resolveKey(normalized, credentials);
				summaries[key] = {
					protocol: normalized.protocol,
					baseURL: normalized.baseURL,
					apiKeyEnv: normalized.apiKeyEnv,
					model: normalized.model ?? null,
					hasKey: hit !== undefined
				};
			} catch (error) {
				summaries[key] = {
					protocol: raw?.protocol ?? "anthropic-web-search",
					baseURL: raw?.baseURL ?? null,
					apiKeyEnv: raw?.apiKeyEnv ?? null,
					model: raw?.model ?? null,
					hasKey: false,
					invalid: error instanceof Error ? error.message : String(error)
				};
			}
		}
		return summaries;
	};

	const io = {
		getConfig: async () => {
			const runtime = readRuntime();
			return { priority: runtime.priority, fallback: runtime.fallback, routes: await routeSummaries() };
		},
		persist: (patch) => saveRuntimeConfig(root, patch),
		testRun: async (key) => {
			const [attempt] = planAttempts([key], currentRouted(), routes);
			if (attempt === undefined) return { ok: false, key, error: `未知路由 "${key}"` };
			if (!attempt.ok) return { ok: false, key, error: attempt.reason };
			try {
				const query = "dsh web search connectivity test";
				const { result, meta } = await executeAttempt(attempt, { query }, AbortSignal.timeout(30_000));
				recordAudit({ ...meta, query, fallback: false, test: true });
				return {
					ok: true,
					key,
					provider: attempt.provider,
					total: result.sources.length,
					samples: result.sources.slice(0, 3).map((s) => ({ url: s.url, title: s.title ?? null }))
				};
			} catch (error) {
				return { ok: false, key, error: error instanceof Error ? error.message : String(error) };
			}
		}
	};
}
