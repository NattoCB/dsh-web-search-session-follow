window.__ModuleLoader__.load({
	id: "dsh-web-search-session-follow",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react_jsx_runtime = require("react/jsx-runtime");
		let react = require("react");

		// ── CSS (settings-tab scoped) ──────────────────────────────────────
		const css = ".wsf_section{width:100%;max-width:760px;display:flex;flex-direction:column;gap:14px}.wsf_card{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3);border-radius:10px;padding:14px;display:flex;flex-direction:column;gap:10px}.wsf_card h3{margin:0;font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)}.wsf_hint{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.5}.wsf_row{display:flex;align-items:center;justify-content:space-between;gap:10px}.wsf_chain{display:flex;flex-direction:column;gap:6px}.wsf_hop{display:flex;align-items:center;gap:8px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:6px 10px;background:var(--dsw-alias-bg-layer-1)}.wsf_pos{flex:none;width:20px;color:var(--dsw-alias-label-tertiary);font-size:12px;text-align:center}.wsf_meta{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}.wsf_key{font-size:13px;color:var(--dsw-alias-label-primary);font-weight:500;display:flex;align-items:center;gap:6px}.wsf_sub{font-size:11px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.wsf_dot{flex:none;border-radius:999px;width:7px;height:7px;display:inline-block;background:var(--dsw-alias-label-tertiary)}.wsf_dot[data-on=\"true\"]{background:var(--dsw-alias-state-success-primary)}.wsf_dot[data-invalid=\"true\"]{background:var(--dsw-alias-state-error-primary)}.wsf_btn{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;cursor:pointer;border-radius:6px;padding:3px 10px;font-size:12px}.wsf_btn:hover{background:var(--dsw-alias-interactive-bg-hover)}.wsf_btn:disabled{opacity:.45;cursor:default}.wsf_btn[data-primary=\"true\"]{background:var(--dsw-alias-state-business-primary);border-color:transparent;color:#fff}.wsf_icon{flex:none;width:24px;height:24px;padding:0;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;cursor:pointer;border-radius:6px;line-height:1}.wsf_icon:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}.wsf_icon:disabled{opacity:.35;cursor:default}.wsf_sel{box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;border-radius:6px;padding:4px 8px;font-size:12px;min-width:180px}.wsf_test{font-size:12px;line-height:1.5;border-top:1px dashed var(--dsw-alias-border-l2);padding-top:6px;margin-top:2px;word-break:break-all}.wsf_test a{color:var(--dsw-alias-state-business-primary)}.wsf_err{color:var(--dsw-alias-state-error-primary);font-size:12px}.wsf_ok{color:var(--dsw-alias-state-success-primary);font-size:12px}";
		const tagId = "dsh-web-search-session-follow/settings.css";
		if (typeof document !== "undefined" && !document.querySelector("style[data-plugin-css=\"" + tagId + "\"]")) {
			const tag = document.createElement("style");
			tag.dataset.plugin = "dsh-web-search-session-follow";
			tag.dataset.pluginCss = tagId;
			tag.textContent = css;
			document.head.appendChild(tag);
		}

		// ── Settings panel API (/web-search/*, served by the host half) ────
		async function api(method, path, body) {
			const res = await fetch("/web-search/" + path, {
				method,
				headers: { "content-type": "application/json" },
				...(body !== undefined ? { body: JSON.stringify(body) } : {})
			});
			const payload = await res.json().catch(() => ({}));
			if (!res.ok) throw new Error(payload.error || ("HTTP " + res.status));
			return payload;
		}

		const { jsx, jsxs } = react_jsx_runtime;

		// ── Settings section: 搜索优先级链 + 回退策略 + 每路由连通性测试 ──
		function WebSearchSection() {
			const [state, setState] = react.useState(null);
			const [order, setOrder] = react.useState([]);
			const [fallback, setFallback] = react.useState("official");
			const [busy, setBusy] = react.useState(false);
			const [savedAt, setSavedAt] = react.useState(null);
			const [error, setError] = react.useState(null);
			const [tests, setTests] = react.useState({});
			const [addKey, setAddKey] = react.useState("");

			const load = react.useCallback(async () => {
				try {
					const cfg = await api("GET", "config");
					setState(cfg);
					setOrder(cfg.priority ?? []);
					setFallback(cfg.fallback ?? "official");
					setError(null);
				} catch (e) {
					setError(String(e.message || e));
				}
			}, []);
			react.useEffect(() => { load(); }, [load]);

			if (state === null) {
				return jsx("div", { className: "wsf_section", children: jsx("div", { className: "wsf_hint", children: error ? ("加载失败：" + error) : "加载搜索配置中……" }) });
			}

			const metaFor = (key) => (key === "session" ? { protocol: "session-follow", sub: "跟随当前会话路由的 provider" } : state.routes?.[key]);
			const subFor = (key) => {
				const m = metaFor(key);
				if (!m) return "";
				if (key === "session") return m.sub;
				const host = (() => { try { return new URL(m.baseURL).host; } catch { return m.baseURL || "?"; } })();
				return (m.protocol || "?") + " · " + host + (m.invalid ? " · 配置无效" : "");
			};
			const dotState = (key) => {
				if (key === "session") return "true";
				const m = metaFor(key);
				if (!m) return "false";
				if (m.invalid) return "false";
				return m.hasKey === false ? "false" : "true";
			};
			const move = (i, delta) => {
				setOrder((prev) => {
					const next = [...prev];
					const j = i + delta;
					if (j < 0 || j >= next.length) return prev;
					[next[i], next[j]] = [next[j], next[i]];
					return next;
				});
				setSavedAt(null);
			};
			const remove = (key) => { setOrder((prev) => prev.filter((k) => k !== key)); setSavedAt(null); };
			const add = () => {
				const key = addKey;
				if (!key || order.includes(key)) return;
				setOrder((prev) => [...prev, key]);
				setAddKey("");
				setSavedAt(null);
			};
			const save = async () => {
				setBusy(true);
				try {
					const out = await api("POST", "config", { priority: order, fallback });
					setOrder(out.priority ?? order);
					setFallback(out.fallback ?? fallback);
					setSavedAt(Date.now());
					setError(null);
				} catch (e) {
					setError(String(e.message || e));
				} finally {
					setBusy(false);
				}
			};
			const runTest = async (key) => {
				setTests((prev) => ({ ...prev, [key]: { busy: true } }));
				try {
					const out = await api("POST", "test", { key });
					setTests((prev) => ({ ...prev, [key]: out }));
				} catch (e) {
					setTests((prev) => ({ ...prev, [key]: { ok: false, error: String(e.message || e) } }));
				}
			};

			const candidates = ["session", ...Object.keys(state.routes ?? {})].filter((k) => !order.includes(k));

			return jsxs("div", { className: "wsf_section", children: [
				jsxs("div", { className: "wsf_card", children: [
					jsx("h3", { children: "搜索优先级（从上到下依次尝试）" }),
					jsx("div", { className: "wsf_hint", children: "每次 web_search 按此顺序尝试，第一个成功的路由生效；全部失败才走下方回退策略。修改保存后立即生效，无需重启。" }),
					jsxs("div", { className: "wsf_chain", children: [
						order.map((key, i) => {
							const t = tests[key];
							return jsxs("div", { className: "wsf_hop", children: [
								jsx("span", { className: "wsf_pos", children: String(i + 1) }),
								jsx("span", { className: "wsf_dot", "data-on": dotState(key), "data-invalid": metaFor(key)?.invalid ? "true" : "false" }),
								jsxs("span", { className: "wsf_meta", children: [
									jsxs("span", { className: "wsf_key", children: [key === "session" ? "session（跟随会话）" : key] }),
									jsx("span", { className: "wsf_sub", children: subFor(key) })
								] }),
								jsx("button", { className: "wsf_btn", disabled: busy || (t && t.busy), onClick: () => runTest(key), children: t && t.busy ? "测试中…" : "测试" }),
								jsx("button", { className: "wsf_icon", disabled: i === 0, onClick: () => move(i, -1), children: "↑" }),
								jsx("button", { className: "wsf_icon", disabled: i === order.length - 1, onClick: () => move(i, 1), children: "↓" }),
								jsx("button", { className: "wsf_icon", onClick: () => remove(key), children: "✕" }),
								t && !t.busy && jsxs("span", { className: "wsf_test", children: [
									t.ok === true && (t.total > 0
										? jsxs("span", { className: "wsf_ok", children: ["✓ ", t.total, " 条结果", (t.samples || []).slice(0, 2).map((s, si) => jsxs("span", { children: [si === 0 ? "：" : "；", jsx("a", { href: s.url, target: "_blank", rel: "noreferrer", children: s.title || s.url })] })) }] })
										: jsx("span", { className: "wsf_err", children: "✓ 连通但 0 条结果" })),
									t.ok === false && jsx("span", { className: "wsf_err", children: "✗ " + (t.error || "失败") })
								] })
							] }, key);
						}),
						order.length === 0 && jsx("div", { className: "wsf_hint", children: "优先级为空：每次搜索都会失败并走回退策略。" })
					] }),
					jsxs("div", { className: "wsf_row", children: [
						jsxs("div", { className: "wsf_row", children: [
							jsx("select", { className: "wsf_sel", value: addKey, onChange: (e) => setAddKey(e.target.value), children: [
								jsx("option", { value: "", children: "选择要加入的路由……" }, "placeholder"),
								candidates.map((k) => jsx("option", { value: k, children: k === "session" ? "session（跟随会话）" : k }, k))
							] }),
							jsx("button", { className: "wsf_btn", disabled: busy || !addKey, onClick: add, children: "加入" })
						] })
					] })
				] }),
				jsxs("div", { className: "wsf_card", children: [
					jsx("h3", { children: "全部路由失败后的回退" }),
					jsxs("div", { className: "wsf_row", children: [
						jsxs("select", { className: "wsf_sel", value: fallback, onChange: (e) => { setFallback(e.target.value); setSavedAt(null); }, children: [
							jsx("option", { value: "official", children: "official — 回退内置官方搜索（DeepSeek）" }, "official"),
							jsx("option", { value: "none", children: "none — 不回退，直接报错（省余额）" }, "none")
						] }),
						jsxs("button", { className: "wsf_btn", "data-primary": "true", disabled: busy, onClick: save, children: ["保存", savedAt ? " ✓" : ""] })
					] }),
					jsx("div", { className: "wsf_hint", children: "official：链上全部路由失败时用内置 DeepSeek 官方方案兜底（会消耗 DeepSeek 余额）。none：不回退，错误信息会列出每一跳的失败原因。" }),
					error && jsx("div", { className: "wsf_err", children: error })
				] })
			] });
		}

		// ── Slot registration ─────────────────────────────────────────────
		const inject = ["slots"];
		function apply(ctx) {
			ctx.slots.inject("settings.section", () => ctx.slots.register({
				name: "settings.section",
				id: "web-search",
				order: 80,
				label: () => "Web 搜索",
				children: {},
			}, WebSearchSection));
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
