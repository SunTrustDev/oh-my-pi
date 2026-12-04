/**
 * Bank ID derivation, project-tag scoping, and first-use bank setup.
 *
 * Three scoping modes (`HindsightConfig.scoping`):
 *   - `global`              — single shared bank, no per-project filter.
 *   - `per-project`         — one bank per cwd basename, hard isolation.
 *   - `per-project-tagged`  — single shared bank, retains carry a `project:<name>`
 *                              tag and recall filters on it but still surfaces
 *                              untagged ("global") memories alongside.
 *
 * The base bank id is `bankIdPrefix-bankId` (default `omp`). Per-project mode
 * appends `-<project>`; tagged mode leaves the bank untouched and uses tags.
 *
 * Bank existence is idempotent at module level — a banksSet keeps track of
 * banks we've already PUT so each session boundary doesn't fire a fresh
 * `createBank` call. The PUT is idempotent server-side, so re-firing on a hot
 * path would only burn round-trips. Failures are swallowed: missing the
 * mission patch is an optimisation, but the bank ITSELF must exist before
 * mental-model bootstrap or the first retain, otherwise the very first POST
 * lands against a missing bank.
 */

import * as os from "node:os";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { logger } from "@oh-my-pi/pi-utils";
import type { HindsightClientApi } from "./client";
import type { HindsightConfig } from "./config";

const DEFAULT_BANK_NAME = "omp";
const PROJECT_TAG_PREFIX = "project:";
const PRODUCT_TAG_PREFIX = "product:";
const UNKNOWN_PROJECT = "unknown";
const MISSION_SET_CAP = 10_000;

export type RecallTagsMatch = "any" | "all" | "any_strict" | "all_strict";

/** Banks already ensured on the server: a `Set<string>`, or a subagent worker's view of main's set. */
export interface HindsightBankSet extends Iterable<string> {
	readonly size: number;
	has(bankId: string): boolean;
	add(bankId: string): unknown;
	delete(bankId: string): boolean;
}

/**
 * Resolved bank target for a session: which bank to talk to, plus optional
 * tags to attach to retains and to filter recalls by.
 */
export interface BankScope {
	bankId: string;
	/** Tags applied to project-scoped retains; global tool writes omit them. Undefined when scoping does not use tags. */
	retainTags?: string[];
	/** Tags filter for recall/reflect. Undefined when scoping does not use tags. */
	recallTags?: string[];
	/** Match mode for `recallTags`. Defaults to `any` so untagged ("global") memories surface too. */
	recallTagsMatch?: RecallTagsMatch;
	/**
	 * Server retain strategy for this scope's retains. Set only for a cross-project folder
	 * (`hindsight.globalFolders` with `hindsight.globalFolderStrategy`), whose scope has no tags at all.
	 */
	retainStrategy?: string;
}

/** Compose the prefixed base bank id (no project segment). */
function baseBankId(config: HindsightConfig): string {
	const base = config.bankId?.trim() || DEFAULT_BANK_NAME;
	const prefix = config.bankIdPrefix?.trim() || "";
	return prefix ? `${prefix}-${base}` : base;
}

/**
 * Best-effort project label from a working-directory path.
 *
 * When `directory` lives inside a repository we resolve the primary
 * checkout root (or the shared common dir for bare-repo worktrees) via
 * the native VCS adapter and basename that, so every linked
 * worktree of one repo shares the same `project:<name>` tag.
 * Outside a repo (or when resolution fails), fall back to the cwd basename.
 *
 * The basename is lowercased. The label becomes a tag, and Hindsight matches
 * tags literally, so a checkout at `.../General` would otherwise retain into a
 * `project:General` scope that never meets the `project:general` scope every
 * other client of the same bank reads and writes.
 *
 * Sync only: this runs on the hot path of `computeBankScope`, which is
 * exposed as a sync API to callers like `backend.ts` and must stay sync.
 * Native repository discovery never launches a subprocess.
 */
function projectLabel(directory: string): string {
	if (!directory) return UNKNOWN_PROJECT;
	const primary = vcs.repo(directory)?.primaryRoot() ?? null;
	return path.basename(primary ?? directory).toLowerCase() || UNKNOWN_PROJECT;
}

/**
 * Product label from `hindsight.productName`, normalised like the project
 * label (trimmed, lowercased) so every repository of the product meets on one
 * `product:<name>` tag. A value already carrying the prefix is accepted.
 */
function productLabel(config: HindsightConfig): string | undefined {
	const raw = config.productName?.trim().toLowerCase();
	if (!raw) return undefined;
	const label = raw.startsWith(PRODUCT_TAG_PREFIX) ? raw.slice(PRODUCT_TAG_PREFIX.length).trim() : raw;
	return label || undefined;
}

/** `hindsight.globalTopicTags`, trimmed, lowercased and deduplicated; blanks dropped. */
function topicTags(config: HindsightConfig): string[] {
	return [...new Set(config.globalTopicTags.map(tag => tag.trim().toLowerCase()).filter(Boolean))];
}

/** Expand a leading `~` to the home folder; blanks become `undefined`. */
function expandHome(folder: string): string | undefined {
	const trimmed = folder.trim();
	if (!trimmed) return undefined;
	if (trimmed === "~") return os.homedir();
	if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return path.join(os.homedir(), trimmed.slice(2));
	return trimmed;
}

/** Resolved `hindsight.globalFolders`, `~` expanded. */
function globalFolderPaths(config: HindsightConfig): string[] {
	return config.globalFolders.map(expandHome).filter((folder): folder is string => folder !== undefined);
}

/** `project:` tags of `hindsight.globalFolders`, labelled exactly as a session in that folder would be. */
function globalFolderTags(config: HindsightConfig): string[] {
	return globalFolderPaths(config).map(folder => `${PROJECT_TAG_PREFIX}${projectLabel(folder)}`);
}

/** Comparable form of a folder path: resolved, without a trailing separator, case-folded on Windows. */
function folderKey(folder: string): string {
	const resolved = path.resolve(folder).replace(/[\\/]+$/, "");
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** Whether `directory` is itself one of `hindsight.globalFolders` (not a folder below one). */
function isGlobalFolder(config: HindsightConfig, directory: string): boolean {
	if (!directory) return false;
	const key = folderKey(directory);
	return globalFolderPaths(config).some(folder => folderKey(folder) === key);
}

/**
 * Resolve the active bank target plus optional tag scoping.
 *
 * Always returns a non-empty `bankId`. Tag fields are populated only for
 * `per-project-tagged`, where `hindsight.productName` adds a `product:<name>`
 * tag next to `project:<repo>`: retains carry both, and recall matches either,
 * so sibling repositories of one product share memory while each keeps its own.
 * `hindsight.globalTopicTags` joins recall only: facts the server tagged with one
 * of them surface in every project, while retains keep their project tags. The
 * `project:` tags of `hindsight.globalFolders` join recall the same way, so what
 * cross-project folders retain surfaces in every project.
 */
export function computeBankScope(config: HindsightConfig, directory: string): BankScope {
	const base = baseBankId(config);
	switch (config.scoping) {
		case "global":
			return { bankId: base };
		case "per-project":
			return { bankId: `${base}-${projectLabel(directory)}` };
		case "per-project-tagged": {
			// A cross-project folder holds no project of its own: retain untagged under the strategy,
			// whose labels tag each fact with the project it is about, and recall the whole bank.
			if (config.globalFolderStrategy && isGlobalFolder(config, directory)) {
				return { bankId: base, retainStrategy: config.globalFolderStrategy };
			}
			const tags = [`${PROJECT_TAG_PREFIX}${projectLabel(directory)}`];
			const product = productLabel(config);
			if (product) tags.push(`${PRODUCT_TAG_PREFIX}${product}`);
			return {
				bankId: base,
				retainTags: tags,
				recallTags: [...new Set([...tags, ...topicTags(config), ...globalFolderTags(config)])],
				// `any` keeps untagged "global" memories visible alongside the
				// project-tagged ones; flip to `*_strict` to harden isolation.
				recallTagsMatch: "any",
			};
		}
	}
}

/**
 * Backwards-compatible thin wrapper: just return the bank id portion of the
 * scope. New code should prefer `computeBankScope` directly so it can also
 * apply the tag fields.
 */
export function deriveBankId(config: HindsightConfig, directory: string): string {
	return computeBankScope(config, directory).bankId;
}

/**
 * Ensure a bank exists, and patch its reflect/retain mission on first use.
 *
 * Idempotent: skips the PUT when the bank id is already in the supplied set.
 * The mission body is optional — when `bankMission` is blank we still PUT to
 * make sure the bank itself is created, so mental-model bootstrap and the
 * first retain don't land against a non-existent bank.
 *
 * The set is capped; on overflow we drop the oldest half so it cannot grow
 * unboundedly across long-lived processes.
 */
export async function ensureBankExists(
	client: HindsightClientApi,
	bankId: string,
	config: HindsightConfig,
	banksSet: HindsightBankSet,
): Promise<void> {
	if (banksSet.has(bankId)) return;

	const mission = config.bankMission?.trim();
	const retainMission = config.retainMission?.trim();

	try {
		await client.createBank(bankId, {
			reflectMission: mission || undefined,
			retainMission: retainMission || undefined,
		});
		banksSet.add(bankId);
		if (banksSet.size > MISSION_SET_CAP) {
			const keys = [...banksSet].sort();
			for (const key of keys.slice(0, keys.length >> 1)) {
				banksSet.delete(key);
			}
		}
		if (config.debug) {
			logger.debug("Hindsight: ensured bank", { bankId, mission: Boolean(mission) });
		}
	} catch (err) {
		// Bank creation is best-effort; the server may already have it, or the
		// API may reject the call. Either way, downstream retain/recall calls
		// will surface a clearer error if the bank really is missing.
		logger.debug("Hindsight: ensureBankExists failed", { bankId, error: String(err) });
	}
}
