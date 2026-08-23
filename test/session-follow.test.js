import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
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
} from "../src/protocol.js";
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
	assert.deepEqual(inject, ["web"]);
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
