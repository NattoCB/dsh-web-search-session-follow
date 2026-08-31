/**
 * Runtime-editable search config (priority chain + fallback mode) persisted to
 * `$DSH_HOME/web-search-session-follow/config.json`. Read fresh on every
 * search call so settings-panel edits take effect without a restart — unlike
 * the cordis composition config, which is frozen at apply() time.
 *
 * Deliberately NOT the dsh-settings namespace: that would drag zod and
 * @deepseek-ai/dsh-settings into this zero-dependency plugin and force a
 * pnpm reinstall (the 8-16 incident surface). A JSON file behind the plugin's
 * own HTTP API gives the same runtime-editable behavior for no dependency.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const DEFAULT_PRIORITY = ["session"];
export const FALLBACK_MODES = ["official", "none"];
const MAX_PRIORITY_ENTRIES = 8;

export function runtimeConfigPath(root) {
	return join(root, "web-search-session-follow", "config.json");
}

/**
 * Normalize a priority list: keep non-empty strings, trim, dedupe, cap length.
 * Falls back to the classic session-follow behavior when nothing usable stays.
 * @param {unknown} value
 * @returns {string[]}
 */
export function normalizePriority(value) {
	if (!Array.isArray(value)) return [...DEFAULT_PRIORITY];
	const seen = new Set();
	const out = [];
	for (const item of value) {
		if (typeof item !== "string") continue;
		const key = item.trim();
		if (key.length === 0 || key.length > 64 || seen.has(key)) continue;
		seen.add(key);
		out.push(key);
		if (out.length >= MAX_PRIORITY_ENTRIES) break;
	}
	return out.length > 0 ? out : [...DEFAULT_PRIORITY];
}

/**
 * Normalize a runtime config document to its two known fields.
 * @param {unknown} value parsed config.json (or a partial patch)
 * @returns {{priority: string[], fallback: "official"|"none"}}
 */
export function normalizeRuntimeConfig(value) {
	const source = value != null && typeof value === "object" ? value : {};
	return {
		priority: normalizePriority(source.priority),
		fallback: source.fallback === "none" ? "none" : "official"
	};
}

/**
 * Load the persisted runtime config; undefined when absent or corrupt
 * (the caller then falls back to the cordis composition config). A corrupt
 * file is treated as absent — a bad manual edit must not take search down.
 * @param {string} root DSH_HOME
 * @returns {{priority: string[], fallback: "official"|"none"}|undefined}
 */
export function loadRuntimeConfig(root) {
	try {
		return normalizeRuntimeConfig(JSON.parse(readFileSync(runtimeConfigPath(root), "utf8")));
	} catch {
		return undefined;
	}
}

/**
 * Merge a patch into the persisted config and write it atomically
 * (tmp file + rename, so a crash mid-write cannot truncate the file).
 * @param {string} root DSH_HOME
 * @param {{priority?: string[], fallback?: "official"|"none"}} patch
 * @returns {{priority: string[], fallback: "official"|"none"}} the saved document
 */
export function saveRuntimeConfig(root, patch) {
	const current = loadRuntimeConfig(root) ?? {};
	const next = normalizeRuntimeConfig({ ...current, ...patch });
	const file = runtimeConfigPath(root);
	mkdirSync(join(root, "web-search-session-follow"), { recursive: true });
	const tmp = `${file}.tmp-${process.pid}`;
	writeFileSync(tmp, JSON.stringify(next, null, "\t") + "\n");
	renameSync(tmp, file);
	return next;
}
