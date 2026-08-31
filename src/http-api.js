/**
 * Pure request router for the `/web-search/*` settings API consumed by the
 * client settings panel (same shape as pin-session's pin-http.js so tests
 * need no HTTP). All impure edges are injected via `io`:
 *   - getConfig(): async → full view { priority, fallback, routes: {...} }
 *   - persist(patch): async → saved {priority, fallback}
 *   - testRun(key): async → {ok, key, ...result|error}
 */

/**
 * Handle one API request.
 * @param {{method: string, subPath: string, body: unknown,
 *          io: {getConfig: () => Promise<object>, persist: (patch: object) => Promise<object>,
 *               testRun: (key: string) => Promise<object>}}} input
 * @returns {Promise<{code: number, body: unknown}>}
 */
export async function handleApiRequest({ method, subPath, body, io }) {
	if (method === "GET" && subPath === "config") {
		return { code: 200, body: await io.getConfig() };
	}
	if (method === "POST" && subPath === "config") {
		const patch = {};
		if (body?.priority !== undefined) {
			if (!Array.isArray(body.priority)) {
				return { code: 400, body: { error: "priority 必须是路由 key 字符串数组" } };
			}
			patch.priority = body.priority;
		}
		if (body?.fallback !== undefined) {
			if (body.fallback !== "official" && body.fallback !== "none") {
				return { code: 400, body: { error: `fallback 仅支持 official | none，收到 "${body.fallback}"` } };
			}
			patch.fallback = body.fallback;
		}
		if (Object.keys(patch).length === 0) {
			return { code: 400, body: { error: "请求体没有可识别的字段（priority / fallback）" } };
		}
		const saved = await io.persist(patch);
		return { code: 200, body: { ok: true, ...(await io.getConfig()), ...saved } };
	}
	if (method === "POST" && subPath === "test") {
		const key = typeof body?.key === "string" ? body.key.trim() : "";
		if (key.length === 0) {
			return { code: 400, body: { error: "缺少 key（要测试的路由名）" } };
		}
		return { code: 200, body: await io.testRun(key) };
	}
	return { code: 404, body: { error: `未知接口 ${method} /web-search/${subPath}` } };
}
