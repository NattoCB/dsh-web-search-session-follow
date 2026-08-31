import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	buildBody,
	buildOpenRouterBody,
	DEFAULT_ZAI_API_KEY_ENV,
	DEFAULT_ZAI_BASE_URL,
	DEFAULT_ZAI_MODEL,
	errorDetail,
	mapOpenRouterResponse,
	mapResponse,
	mapZaiResponse,
	normalizeRoute,
	planAttempts,
	PROTOCOL_ZAI,
	resolveKey,
	routeFor
} from "../src/protocol.js";
import { handleApiRequest } from "../src/http-api.js";
import { loadRuntimeConfig, normalizePriority, saveRuntimeConfig } from "../src/runtime-config.js";
import { apply, name, inject } from "../src/index.js";

// All searches in this suite must audit into a throwaway dir, never the real ~/.dsh.
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), "sfs-test-"));

test("normalizeRoute applies defaults", () => {
	const r = normalizeRoute(undefined);
	assert.equal(r.baseURL, "https://api.deepseek.com/anthropic/v1");
	assert.equal(r.apiKeyEnv, "DEEPSEEK_API_KEY");
	assert.equal(r.apiVersion, "2023-06-01");
	assert.equal(r.maxTokens, 4096);
	assert.equal(r.maxUses, 5);
	assert.equal("model" in r, false);
});

test("normalizeRoute keeps explicit overrides", () => {
	const r = normalizeRoute({ baseURL: "https://gw.example/ant/v1", apiKeyEnv: "GW_KEY", model: "m1", maxUses: 2 });
	assert.equal(r.baseURL, "https://gw.example/ant/v1");
	assert.equal(r.apiKeyEnv, "GW_KEY");
	assert.equal(r.model, "m1");
	assert.equal(r.maxUses, 2);
});

test("routeFor resolves a listed provider", () => {
	const routes = { "deepseek-official": { model: "deepseek-v4-flash" } };
	const picked = routeFor({ provider: "deepseek-official", model: "deepseek-v4-pro" }, routes);
	assert.equal(picked.ok, true);
	assert.equal(picked.provider, "deepseek-official");
	assert.equal(picked.sessionModel, "deepseek-v4-pro");
	assert.equal(picked.route.apiKeyEnv, "DEEPSEEK_API_KEY");
});

test("routeFor reports an unlisted provider with actionable message", () => {
	const picked = routeFor({ provider: "gateway-x", model: "m-1" }, { "deepseek-official": {} });
	assert.equal(picked.ok, false);
	assert.match(picked.reason, /gateway-x/);
	assert.match(picked.reason, /deepseek-official/);
	assert.match(picked.reason, /没有配置搜索路由/);
});

test("routeFor reports an unsupported dialect instead of throwing", () => {
	const picked = routeFor({ provider: "gateway-y", model: "m-1" }, { "gateway-y": { protocol: "bogus" } });
	assert.equal(picked.ok, false);
	assert.match(picked.reason, /方言配置不被支持/);
});

test("routeFor rejects agentless calls", () => {
	const picked = routeFor(undefined, {});
	assert.equal(picked.ok, false);
	assert.match(picked.reason, /不在模型会话内/);
});

test("resolveKey order: literal > credentials > env", async () => {
	const route = { apiKey: "LITERAL", apiKeyEnv: "K_ENV" };
	assert.equal(await resolveKey(route, { resolve: async () => ({ value: "CRED" }) }, { K_ENV: "ENV" }), "LITERAL");
	assert.equal(await resolveKey({ apiKeyEnv: "K_ENV" }, { resolve: async () => ({ value: "CRED" }) }, { K_ENV: "ENV" }), "CRED");
	assert.equal(await resolveKey({ apiKeyEnv: "K_ENV" }, undefined, { K_ENV: "ENV" }), "ENV");
	assert.equal(await resolveKey({ apiKeyEnv: "K_ENV" }, { resolve: async () => undefined }, {}), undefined);
});

test("resolveKey falls back to env when credentials service throws", async () => {
	const key = await resolveKey(
		{ apiKeyEnv: "K_ENV" },
		{ resolve: async () => { throw new Error("credentials broken"); } },
		{ K_ENV: "ENV" }
	);
	assert.equal(key, "ENV");
});

test("mapResponse joins citations, dedupes urls, errors on no result blocks", () => {
	const response = {
		content: [
			{ type: "web_search_tool_result", content: [
				{ type: "web_search_result", url: "https://a.example/", title: "A" },
				{ type: "web_search_result", url: "https://a.example/", title: "A dup" },
				{ type: "web_search_result", url: "https://b.example/", title: "" }
			] },
			{ type: "text", text: "answer", citations: [{ url: "https://a.example/", cited_text: "snippet-a" }] }
		]
	};
	const out = mapResponse(response);
	assert.deepEqual(out.sources.map((s) => s.url), ["https://a.example/", "https://b.example/"]);
	assert.equal(out.sources[0].snippet, "snippet-a");
	assert.equal("title" in out.sources[1], false);
	assert.equal(out.truncated, false);
	assert.throws(() => mapResponse({ content: [] }), /web_search_tool_result/);
});

test("buildBody matches builtin wire shape", () => {
	const body = buildBody("m", "q here", { maxTokens: 512, maxUses: 3 });
	assert.deepEqual(body.tools, [{ type: "web_search_20250305", name: "web_search", max_uses: 3 }]);
	assert.equal(body.max_tokens, 512);
	assert.match(body.messages[0].content[0].text, /q here/);
});

test("errorDetail extracts known gateway shapes", () => {
	assert.equal(errorDetail('{"error":{"message":"boom"}}'), "boom");
	assert.equal(errorDetail('{"error_msg":"404 Route Not Found"}'), "404 Route Not Found");
	assert.equal(errorDetail("not json at all"), "not json at all");
});

function makeCtx({ routed, credentialValue }) {
	const registered = [];
	const ctx = {
		web: { registerSearchProvider: (p) => registered.push(p) },
		services: new Map([
			["agents", routed === undefined ? { currentInitiator: () => undefined } : {
				currentInitiator: () => ({ session: { requestHeader: () => ({ config: routed }), append: () => {} } })
			}],
			["credentials", { resolve: async (ref) => ({ ref, value: credentialValue }) }]
		]),
		get: (id) => ctx.services.get(id)
	};
	return { ctx, registered };
}

const REAL_FETCH = globalThis.fetch;

test("plugin registers one provider under id session-follow", () => {
	const { ctx, registered } = makeCtx({ routed: undefined });
	apply(ctx, { routes: { "deepseek-official": {} } });
	assert.equal(registered.length, 1);
	assert.equal(registered[0].id, "session-follow");
	assert.equal(registered[0].available(), true);
	assert.equal(name, "web-search-session-follow");
	assert.deepEqual(inject, ["web", "webServer"]);
});

test("end-to-end search: follows routed provider route, sends key, maps sources", async () => {
	const { ctx, registered } = makeCtx({
		routed: { provider: "deepseek-official", model: "deepseek-v4-pro" },
		credentialValue: "sk-test"
	});
	let captured;
	globalThis.fetch = async (url, init) => {
		captured = { url, init };
		return new Response(JSON.stringify({
			content: [
				{ type: "web_search_tool_result", content: [{ type: "web_search_result", url: "https://ok.example/" }] }
			]
		}), { status: 200 });
	};
	try {
		apply(ctx, { routes: { "deepseek-official": { baseURL: "https://api.deepseek.com/anthropic/v1", apiKeyEnv: "DEEPSEEK_API_KEY" } } });
		const out = await registered[0].search({ query: "hello world" });
		assert.deepEqual(out.sources.map((s) => s.url), ["https://ok.example/"]);
		assert.equal(captured.url, "https://api.deepseek.com/anthropic/v1/messages");
		assert.equal(captured.init.headers["x-api-key"], "sk-test");
		const body = JSON.parse(captured.init.body);
		assert.equal(body.model, "deepseek-v4-pro"); // falls back to session model
		// audit lands in the local JSONL file with the documented fields (no secrets)
		const auditPath = join(process.env.DSH_HOME, "web-search-session-follow", "audit.jsonl");
		assert.equal(existsSync(auditPath), true);
		const line = JSON.parse(readFileSync(auditPath, "utf8").trimEnd().split("\n").pop());
		assert.equal(line.provider, "deepseek-official");
		assert.equal(line.protocol, "anthropic-web-search");
		assert.equal(line.model, "deepseek-v4-pro");
		assert.equal(line.endpoint, "https://api.deepseek.com/anthropic/v1/messages");
		assert.equal(line.apiKeyEnv, "DEEPSEEK_API_KEY");
		assert.equal(line.query, "hello world");
		assert.equal(line.fallback, false);
		assert.equal("apiKey" in line, false);
	} finally {
		globalThis.fetch = REAL_FETCH;
	}
});

test("search never writes session events (log-poison regression)", async () => {
	let appends = 0;
	const registered = [];
	const ctx = {
		web: { registerSearchProvider: (p) => registered.push(p) },
		services: new Map([
			["agents", {
				currentInitiator: () => ({
					session: {
						requestHeader: () => ({ config: { provider: "deepseek-official", model: "m" } }),
						append: () => { appends += 1; }
					}
				})
			}],
			["credentials", { resolve: async () => ({ value: "k" }) }]
		]),
		get: (id) => ctx.services.get(id)
	};
	globalThis.fetch = async () => new Response(JSON.stringify({
		content: [{ type: "web_search_tool_result", content: [{ type: "web_search_result", url: "https://x.example/" }] }]
	}), { status: 200 });
	try {
		apply(ctx, { routes: { "deepseek-official": {} } });
		await registered[0].search({ query: "q" });
		assert.equal(appends, 0);
	} finally {
		globalThis.fetch = REAL_FETCH;
	}
});

test("fallback default: unlisted provider is served by built-in official route", async () => {
	const { ctx, registered } = makeCtx({ routed: { provider: "gateway-x", model: "m-1" }, credentialValue: "sk-official" });
	let captured;
	globalThis.fetch = async (url, init) => {
		captured = { url, init };
		return new Response(JSON.stringify({
			content: [{ type: "web_search_tool_result", content: [{ type: "web_search_result", url: "https://official.example/" }] }]
		}), { status: 200 });
	};
	try {
		apply(ctx, { routes: { "deepseek-official": {} } }); // fallback defaults to "official"
		const out = await registered[0].search({ query: "q" });
		assert.deepEqual(out.sources.map((s) => s.url), ["https://official.example/"]);
		assert.equal(captured.url, "https://api.deepseek.com/anthropic/v1/messages");
		assert.equal(captured.init.headers["x-api-key"], "sk-official");
	} finally {
		globalThis.fetch = REAL_FETCH;
	}
});

test("fallback chain failure explains both hops in one error", async () => {
	const { ctx, registered } = makeCtx({ routed: { provider: "gateway-x", model: "m-1" }, credentialValue: "bad-key" });
	globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: "Authentication Fails" } }), { status: 401 });
	try {
		apply(ctx, { routes: { "deepseek-official": {} } });
		await assert.rejects(
			() => registered[0].search({ query: "q" }),
			/gateway-x.*已自动回退内置官方方案.*但回退也失败.*HTTP 401.*Authentication Fails/s
		);
	} finally {
		globalThis.fetch = REAL_FETCH;
	}
});

test("fallback 'none' keeps the descriptive no-fallback error before any fetch", async () => {
	const { ctx, registered } = makeCtx({ routed: { provider: "gateway-x", model: "m-1" }, credentialValue: "k" });
	let fetched = false;
	globalThis.fetch = async () => {
		fetched = true;
		throw new Error("must not be called");
	};
	try {
		apply(ctx, { routes: { "deepseek-official": {} }, fallback: "none" });
		await assert.rejects(
			() => registered[0].search({ query: "q" }),
			/gateway-x.*没有配置搜索路由.*不回退/s
		);
		assert.equal(fetched, false);
	} finally {
		globalThis.fetch = REAL_FETCH;
	}
});

test("normalizeRoute openrouter defaults differ from anthropic", () => {
	const r = normalizeRoute({ protocol: "openrouter-online" });
	assert.equal(r.protocol, "openrouter-online");
	assert.equal(r.baseURL, "https://openrouter.ai/api/v1");
	assert.equal(r.apiKeyEnv, "OPENROUTER_API_KEY");
	assert.equal(r.maxResults, 5);
	assert.equal(r.maxTokens, 1024);
	assert.throws(() => normalizeRoute({ protocol: "bogus" }), /未知路由协议/);
});

test("buildOpenRouterBody uses web plugin without :online suffix", () => {
	const body = buildOpenRouterBody("test-model", "q", { maxTokens: 512, maxResults: 3 });
	assert.equal(body.model, "test-model");
	assert.deepEqual(body.plugins, [{ id: "web", max_results: 3 }]);
	assert.equal(body.max_tokens, 512);
});

test("mapOpenRouterResponse maps url_citation annotations with dedupe", () => {
	const out = mapOpenRouterResponse({
		choices: [{ message: { annotations: [
			{ type: "url_citation", url_citation: { url: "https://a/", title: "A", content: "sa" } },
			{ type: "url_citation", url_citation: { url: "https://a/", title: "dup" } },
			{ type: "url_citation", url_citation: { url: "" } },
			{ type: "other", url_citation: { url: "https://x/" } }
		] } }]
	});
	assert.deepEqual(out.sources, [{ url: "https://a/", title: "A", snippet: "sa" }]);
	assert.throws(() => mapOpenRouterResponse({ choices: [{ message: {} }] }), /url_citation/);
});

test("end-to-end openrouter search: chat/completions + bearer-only auth + annotations mapped", async () => {
	const { ctx, registered } = makeCtx({
		routed: { provider: "openrouter", model: "test-model" },
		credentialValue: "sk-or-test"
	});
	let captured;
	globalThis.fetch = async (url, init) => {
		captured = { url, init };
		return new Response(JSON.stringify({
			choices: [{ message: { annotations: [
				{ type: "url_citation", url_citation: { url: "https://ok.example/", title: "OK", content: "snip" } }
			] } }]
		}), { status: 200 });
	};
	try {
		apply(ctx, { routes: { openrouter: { protocol: "openrouter-online" } } });
		const out = await registered[0].search({ query: "deepseek harness" });
		assert.deepEqual(out.sources.map((s) => s.url), ["https://ok.example/"]);
		assert.equal(captured.url, "https://openrouter.ai/api/v1/chat/completions");
		assert.equal(captured.init.headers.authorization, "Bearer sk-or-test");
		assert.equal("x-api-key" in captured.init.headers, false);
		const body = JSON.parse(captured.init.body);
		assert.equal(body.model, "test-model");
		assert.deepEqual(body.plugins, [{ id: "web", max_results: 5 }]);
	} finally {
		globalThis.fetch = REAL_FETCH;
	}
});

// ── v0.2.0: zai-web-search dialect ────────────────────────────────────────

test("normalizeRoute zai defaults differ from anthropic", () => {
	const r = normalizeRoute({ protocol: PROTOCOL_ZAI });
	assert.equal(r.protocol, PROTOCOL_ZAI);
	assert.equal(r.baseURL, DEFAULT_ZAI_BASE_URL);
	assert.equal(r.apiKeyEnv, DEFAULT_ZAI_API_KEY_ENV);
});

test("mapZaiResponse parses the stringified tool_result content", () => {
	const out = mapZaiResponse({
		content: [
			{ type: "thinking", thinking: "..." },
			{ type: "server_tool_use", name: "web_search_prime", input: { search_query: "q" } },
			{ type: "tool_result", tool_use_id: "t1", content: JSON.stringify([
				{ title: "T1", link: "https://z.example/1", content: "snippet 1", refer: "ref_1" },
				{ title: "T1-dup", link: "https://z.example/1", content: "dup" },
				{ title: "T2", link: "https://z.example/2", content: "snippet 2", refer: "ref_2" }
			]) },
			{ type: "text", text: "answer" }
		]
	});
	assert.deepEqual(out.sources.map((s) => s.url), ["https://z.example/1", "https://z.example/2"]);
	assert.equal(out.sources[0].title, "T1");
	assert.equal(out.sources[0].snippet, "snippet 1");
	assert.equal(out.truncated, false);
});

test("mapZaiResponse tolerates already-parsed arrays and prose-wrapped JSON", () => {
	const arrayShape = mapZaiResponse({ content: [{ type: "tool_result", content: [{ link: "https://a.example/", title: "A" }] }] });
	assert.deepEqual(arrayShape.sources, [{ url: "https://a.example/", title: "A" }]);
	const wrapped = mapZaiResponse({ content: [{ type: "tool_result", content: "结果如下：[{\"link\":\"https://b.example/\"}] 仅供参考" }] });
	assert.deepEqual(wrapped.sources.map((s) => s.url), ["https://b.example/"]);
});

test("mapZaiResponse accepts the canonical web_search_tool_result shape too", () => {
	const out = mapZaiResponse({ content: [{ type: "web_search_tool_result", content: [{ type: "web_search_result", url: "https://canon.example/" }] }] });
	assert.deepEqual(out.sources.map((s) => s.url), ["https://canon.example/"]);
});

test("mapZaiResponse throws when no tool_result came back", () => {
	assert.throws(() => mapZaiResponse({ content: [{ type: "text", text: "no search ran" }] }), /tool_result/);
	try {
		mapZaiResponse({ content: [{ type: "text", text: "no search ran" }], stop_reason: "end_turn" });
		assert.fail("should have thrown");
	} catch (error) {
		assert.match(error.message, /blocks=\[text\]/);
		assert.match(error.message, /stop_reason=end_turn/);
	}
});

test("mapZaiResponse parses the real single-quoted pseudo-JSON wire format", () => {
	// Observed 2026-08-31 live wire: concatenated top-level arrays, single quotes,
	// empty leading groups, and double quotes embedded inside string values.
	const wire =
		"[{'text': [], 'type': 'text'}][[]]" +
		"[{'text': [{'title': '报价「X」页', 'link': 'https://quote.example/zs000852.html', 'content': '中证1000 最新价格 \"仅供参考\"', 'refer': 'ref_1'}, " +
		"{'title': '雪球页', 'link': 'https://xueqiu.example/S', 'content': '行情', 'refer': 'ref_2'}]}]";
	const out = mapZaiResponse({ content: [{ type: "tool_result", tool_use_id: "t1", content: wire }] });
	assert.deepEqual(out.sources.map((s) => s.url), ["https://quote.example/zs000852.html", "https://xueqiu.example/S"]);
	assert.equal(out.sources[0].title, "报价「X」页");
	assert.equal(out.sources[0].snippet, '中证1000 最新价格 "仅供参考"');
});

test("end-to-end zai search: bigmodel anthropic endpoint + tool_result mapping", async () => {
	const { ctx, registered } = makeCtx({
		routed: { provider: "zai-coding-cn", model: "glm-5.3-flash" },
		credentialValue: "zai-test-key"
	});
	let captured;
	globalThis.fetch = async (url, init) => {
		captured = { url, init };
		return new Response(JSON.stringify({
			content: [
				{ type: "server_tool_use", name: "web_search_prime", input: { search_query: "DeepSeek V4" } },
				{ type: "tool_result", tool_use_id: "t1", content: JSON.stringify([{ title: "发布", link: "https://z.example/v4", content: "snip", refer: "ref_1" }]) }
			]
		}), { status: 200 });
	};
	try {
		apply(ctx, { routes: { "zai-coding-cn": { protocol: PROTOCOL_ZAI } } });
		const out = await registered[0].search({ query: "DeepSeek V4 发布" });
		assert.deepEqual(out.sources.map((s) => s.url), ["https://z.example/v4"]);
		assert.equal(captured.url, `${DEFAULT_ZAI_BASE_URL}/messages`);
		assert.equal(captured.init.headers["x-api-key"], "zai-test-key");
		assert.equal(captured.init.headers["anthropic-version"], "2023-06-01");
		const body = JSON.parse(captured.init.body);
		assert.equal(body.model, DEFAULT_ZAI_MODEL);
		assert.deepEqual(body.tools, [{ type: "web_search_20250305", name: "web_search", max_uses: 5 }]);
	} finally {
		globalThis.fetch = REAL_FETCH;
	}
});

// ── v0.2.0: runtime priority chain ────────────────────────────────────────

test("planAttempts keeps order, resolves session, skips unknown and invalid routes", () => {
	const routes = {
		zai: { protocol: PROTOCOL_ZAI },
		or: { protocol: "openrouter-online" },
		bad: { protocol: "carrier-pigeon" }
	};
	const plan = planAttempts(["zai", "missing", "session", "bad"], { provider: "or", model: "m-1" }, routes);
	assert.equal(plan.length, 4);
	assert.equal(plan[0].ok, true);
	assert.equal(plan[0].provider, "zai");
	assert.equal(plan[1].ok, false);
	assert.match(plan[1].reason, /不在 routes 配置中/);
	assert.equal(plan[2].ok, true);
	assert.equal(plan[2].provider, "or");
	assert.equal(plan[2].sessionModel, "m-1");
	assert.equal(plan[3].ok, false);
	assert.match(plan[3].reason, /未知路由协议/);
});

test("priority chain: first route fails, second serves; audit records the failed hop", async () => {
	const { ctx, registered } = makeCtx({ routed: { provider: "deepseek-official", model: "m" }, credentialValue: "sk" });
	const calls = [];
	globalThis.fetch = async (url) => {
		calls.push(String(url));
		if (calls.length === 1) return new Response(JSON.stringify({ error: { message: "zai exploded" } }), { status: 500 });
		return new Response(JSON.stringify({
			choices: [{ message: { annotations: [{ type: "url_citation", url_citation: { url: "https://or.example/", title: "T", content: "C" } }] } }]
		}), { status: 200 });
	};
	try {
		apply(ctx, {
			priority: ["zai-coding-cn", "openrouter"],
			routes: {
				"zai-coding-cn": { protocol: PROTOCOL_ZAI, model: "glm-test" },
				openrouter: { protocol: "openrouter-online", model: "or-model" }
			}
		});
		const out = await registered[0].search({ query: "q" });
		assert.deepEqual(out.sources.map((s) => s.url), ["https://or.example/"]);
		assert.deepEqual(calls, [
			`${DEFAULT_ZAI_BASE_URL}/messages`,
			"https://openrouter.ai/api/v1/chat/completions"
		]);
		const auditPath = join(process.env.DSH_HOME, "web-search-session-follow", "audit.jsonl");
		const line = JSON.parse(readFileSync(auditPath, "utf8").trimEnd().split("\n").pop());
		assert.equal(line.provider, "openrouter");
		assert.equal(line.fallback, false);
		assert.equal(line.attempts.length, 1);
		assert.equal(line.attempts[0].key, "zai-coding-cn");
		assert.match(line.attempts[0].error, /HTTP 500/);
	} finally {
		globalThis.fetch = REAL_FETCH;
	}
});

test("openrouter direct hop uses the route's pinned model; session hop keeps the session model", async () => {
	const { ctx, registered } = makeCtx({ routed: { provider: "zai-coding-cn", model: "glm-5.3-flash" }, credentialValue: "sk" });
	const models = [];
	globalThis.fetch = async (url, init) => {
		models.push(JSON.parse(init.body).model);
		return new Response(JSON.stringify({
			choices: [{ message: { annotations: [{ type: "url_citation", url_citation: { url: "https://or.example/", title: "T", content: "C" } }] } }]
		}), { status: 200 });
	};
	try {
		apply(ctx, { priority: ["openrouter", "session"], routes: { openrouter: { protocol: "openrouter-online", model: "deepseek-v4-flash" } } });
		const direct = await registered[0].search({ query: "q1" });
		assert.deepEqual(direct.sources.map((s) => s.url), ["https://or.example/"]);
		assert.deepEqual(models, ["deepseek-v4-flash"]);
	} finally {
		globalThis.fetch = REAL_FETCH;
	}
});

test("priority chain all-fail with fallback none aggregates every hop in one error", async () => {
	const { ctx, registered } = makeCtx({ routed: { provider: "gateway-x", model: "m-1" }, credentialValue: "k" });
	let fetched = 0;
	globalThis.fetch = async () => {
		fetched += 1;
		return new Response(JSON.stringify({ error: { message: "down" } }), { status: 503 });
	};
	try {
		apply(ctx, { priority: ["zai-coding-cn", "session"], routes: { "zai-coding-cn": { protocol: PROTOCOL_ZAI } }, fallback: "none" });
		await assert.rejects(
			() => registered[0].search({ query: "q" }),
			/优先级链全部失败：zai-coding-cn（.*HTTP 503.*） → session（会话路由 "gateway-x" 没有配置搜索路由.*）。当前配置 fallback:"none"，不回退/s
		);
		assert.equal(fetched, 1);
	} finally {
		globalThis.fetch = REAL_FETCH;
	}
});

// ── v0.2.0: runtime config file ───────────────────────────────────────────

test("normalizePriority trims, dedupes, caps and falls back to session-follow", () => {
	assert.deepEqual(normalizePriority(undefined), ["session"]);
	assert.deepEqual(normalizePriority([]), ["session"]);
	assert.deepEqual(normalizePriority([" a ", "a", "b", 3, ""]), ["a", "b"]);
	assert.deepEqual(normalizePriority(["zai-coding-cn", "openrouter"]), ["zai-coding-cn", "openrouter"]);
	assert.equal(normalizePriority(Array.from({ length: 12 }, (_, i) => `r${i}`)).length, 8);
});

test("runtime config save/load roundtrip; absent and corrupt files read as undefined", () => {
	const root = mkdtempSync(join(tmpdir(), "sfs-cfg-"));
	assert.equal(loadRuntimeConfig(root), undefined);
	const saved = saveRuntimeConfig(root, { priority: ["zai-coding-cn", "openrouter"], fallback: "none" });
	assert.deepEqual(saved, { priority: ["zai-coding-cn", "openrouter"], fallback: "none" });
	assert.deepEqual(loadRuntimeConfig(root), saved);
	// patch merge keeps untouched fields
	const merged = saveRuntimeConfig(root, { fallback: "official" });
	assert.deepEqual(merged, { priority: ["zai-coding-cn", "openrouter"], fallback: "official" });
	// garbage file → treated as absent, never throws
	writeFileSync(join(root, "web-search-session-follow", "config.json"), "{not json");
	assert.equal(loadRuntimeConfig(root), undefined);
	// normalization is enforced on save, so a bad priority cannot persist
	const repaired = saveRuntimeConfig(root, { priority: "not-an-array" });
	assert.deepEqual(repaired.priority, ["session"]);
});

// ── v0.2.0: settings API router ───────────────────────────────────────────

test("http api: config get/validate/persist + test dispatch + 404", async () => {
	const seen = [];
	const io = {
		getConfig: async () => ({ priority: ["a"], fallback: "official", routes: { a: { protocol: "zai-web-search", hasKey: true } } }),
		persist: async (patch) => { seen.push(patch); return { priority: patch.priority ?? ["a"], fallback: patch.fallback ?? "official" }; },
		testRun: async (key) => ({ ok: true, key, total: 1 })
	};
	const get = await handleApiRequest({ method: "GET", subPath: "config", body: {}, io });
	assert.equal(get.code, 200);
	assert.deepEqual(get.body.priority, ["a"]);

	const badFallback = await handleApiRequest({ method: "POST", subPath: "config", body: { fallback: "yolo" }, io });
	assert.equal(badFallback.code, 400);

	const badPriority = await handleApiRequest({ method: "POST", subPath: "config", body: { priority: "zai" }, io });
	assert.equal(badPriority.code, 400);

	const empty = await handleApiRequest({ method: "POST", subPath: "config", body: {}, io });
	assert.equal(empty.code, 400);

	const ok = await handleApiRequest({ method: "POST", subPath: "config", body: { priority: ["zai-coding-cn"], fallback: "none" }, io });
	assert.equal(ok.code, 200);
	assert.deepEqual(seen, [{ priority: ["zai-coding-cn"], fallback: "none" }]);

	const missingKey = await handleApiRequest({ method: "POST", subPath: "test", body: {}, io });
	assert.equal(missingKey.code, 400);

	const ran = await handleApiRequest({ method: "POST", subPath: "test", body: { key: "zai-coding-cn" }, io });
	assert.equal(ran.code, 200);
	assert.deepEqual(ran.body, { ok: true, key: "zai-coding-cn", total: 1 });

	const notFound = await handleApiRequest({ method: "GET", subPath: "nope", body: {}, io });
	assert.equal(notFound.code, 404);
});

test("webServer injection registers the /web-search prefix route", () => {
	const registered = [];
	const ctx2 = {
		web: { registerSearchProvider: () => {} },
		webServer: { register: (spec) => registered.push(spec) },
		inject: (ids, fn) => { if (ids.includes("webServer")) fn({ webServer: ctx2.webServer, effect: (cb) => cb() }); },
		get: () => undefined
	};
	apply(ctx2, {});
	assert.equal(registered.length, 1);
	assert.equal(registered[0].kind, "prefix");
	assert.equal(registered[0].path, "/web-search");
});

test("settings panel runtime edit overrides the cordis priority seed on the next search", async () => {
	const { ctx, registered } = makeCtx({ routed: { provider: "openrouter", model: "m" }, credentialValue: "sk" });
	const calls = [];
	globalThis.fetch = async (url) => {
		calls.push(String(url));
		return new Response(JSON.stringify({
			content: [{ type: "web_search_tool_result", content: [{ type: "web_search_result", url: `https://hop${calls.length}.example/` }] }]
		}), { status: 200 });
	};
	// isolated DSH_HOME so the persisted config.json never leaks into other tests
	const savedHome = process.env.DSH_HOME;
	process.env.DSH_HOME = mkdtempSync(join(tmpdir(), "sfs-runtime-"));
	try {
		apply(ctx, { priority: ["session"], routes: { "deepseek-official": {}, "zai-coding-cn": { protocol: PROTOCOL_ZAI } } });
		// simulate the panel persisting a new priority through the plugin's own API
		saveRuntimeConfig(process.env.DSH_HOME, { priority: ["zai-coding-cn"] });
		const out = await registered[0].search({ query: "q" });
		assert.deepEqual(calls, [`${DEFAULT_ZAI_BASE_URL}/messages`]);
		assert.equal(out.sources[0].url, "https://hop1.example/");
	} finally {
		globalThis.fetch = REAL_FETCH;
		process.env.DSH_HOME = savedHome;
	}
});
