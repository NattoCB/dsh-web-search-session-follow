import { buildBody, DEFAULT_BASE_URL, mapResponse, normalizeRoute } from "./protocol.js";

// Match DSH's native Messages search defaults. Account chat model IDs can
// be aliases that the search endpoint does not accept. No user route or
// gateway configuration participates in this credential's destination.
const endpoint = `${DEFAULT_BASE_URL}/messages`;
const model = "deepseek-v4-flash";
const route = normalizeRoute();

export async function searchWithAccount(ctx, query, signal, userAgent, currentRouted) {
	const checkRoute = () => {
		if (currentRouted()?.provider !== "deepseek-account") {
			throw new Error("session-follow: 搜索请求与当前会话的模型路由不一致，请重试。");
		}
	};
	checkRoute();
	const auth = ctx.get("deepseekAuth");
	if (auth?.routeKind?.("deepseek-account") !== "account" || typeof auth.authorize !== "function") {
		throw new Error("session-follow: DSH 未提供 DeepSeek 账号搜索授权。");
	}
	const grant = await auth.authorize({
		consumer: "web-search-session-follow",
		accepts: ["account"],
		billing: "account",
		route: "deepseek-account",
		destination: { url: endpoint }
	}, signal);
	if (grant?.kind !== "account" || grant.endpoint !== endpoint) {
		throw new Error("session-follow: 无法取得 DeepSeek 官方搜索授权，请检查账号登录状态。");
	}
	const live = signal && grant.revoked ? AbortSignal.any([signal, grant.revoked]) : signal ?? grant.revoked;
	// Revocation ends this request, but only the caller can cancel the tool.
	const checkLive = () => {
		signal?.throwIfAborted();
		if (grant.revoked?.aborted) throw new Error("session-follow: DeepSeek 账号授权已撤销，请重新登录。");
	};
	checkLive();
	checkRoute();
	let response;
	try {
		response = await fetch(endpoint, {
			method: "POST",
			redirect: "error",
			signal: live,
			headers: {
				...grant.headers,
				"anthropic-version": route.apiVersion,
				"content-type": "application/json",
				accept: "application/json",
				"user-agent": userAgent
			},
			body: JSON.stringify({ ...buildBody(model, query, route), thinking: { type: "disabled" } })
		});
	} catch {
		checkLive();
		throw new Error("session-follow: 无法连接 DeepSeek 官方搜索端点。");
	}
	if (!response.ok) {
		// Never include server-supplied text or authorization headers in errors.
		try { await response.body?.cancel(); } catch { /* preserve the HTTP status */ }
		if (response.status === 401) {
			// Once the server rejects this grant, invalidate it exactly once even
			// if cancellation races with disposal of the response body.
			try { await grant.reject?.(); } catch { /* preserve the login guidance */ }
			signal?.throwIfAborted();
			throw new Error("session-follow: DeepSeek 账号授权已失效（HTTP 401），请重新登录。");
		}
		checkLive();
		throw new Error(`session-follow: DeepSeek 服务端搜索失败（HTTP ${response.status}）。`);
	}
	checkLive();
	let payload;
	try { payload = await response.json(); } catch {
		checkLive();
		throw new Error("session-follow: DeepSeek 账号搜索返回了无效的 JSON。");
	}
	checkLive();
	return {
		result: mapResponse(payload),
		meta: { provider: "deepseek-account", key: "session", protocol: route.protocol, model, endpoint }
	};
}
