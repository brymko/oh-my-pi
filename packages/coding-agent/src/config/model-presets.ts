/**
 * Model presets: named snapshots of the role assignments (`modelRoles`) and
 * `defaultThinkingLevel`, saved and re-applied as a whole.
 *
 * Saving writes a named entry to global config. Switching replaces only the
 * active session's roles; a project-owned preset never widens model grants.
 */
import type { Model } from "@oh-my-pi/pi-ai";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { AUTO_THINKING, parseConfiguredThinkingLevel } from "../thinking/levels";
import { type ConfiguredThinkingLevel } from "../utils/render-utils";
import type { ModelRoleLookup } from "../modes/view-model/overlays/model-browser";
import { errorMessage, isRecord } from "@oh-my-pi/pi-utils";
import type { AgentSession } from "../session/agent-session";
import { cfgDefaultThinkingLevel } from "../session/settings";
import { pickDefaultAvailableModel, resolveModelRoleValue, scopeAllowList } from "./model-resolver";
import { cfgModelPresets, type ModelPreset } from "./model-settings";
import type { Settings, SettingProvenance } from "./settings";

/** Preset names: a letter, then letters, digits, `-` or `_` (the model hub's role-name rule). */
const PRESET_NAME_PATTERN = /^[a-zA-Z][\w-]*$/;

export function isValidModelPresetName(name: string): boolean {
	return PRESET_NAME_PATTERN.test(name);
}

type PresetLookup =
	| { kind: "found"; preset: ModelPreset; untrusted: boolean }
	| { kind: "missing" }
	| { kind: "invalid"; reason: string };

/** Validate one raw `modelPresets` entry; hand-edited config can hold anything. */
function parseModelPreset(raw: unknown): ModelPreset | string {
	if (!isRecord(raw)) return "it is not a mapping";
	const roles = raw.modelRoles;
	if (!isRecord(roles)) return "`modelRoles` is missing or not a mapping";
	const modelRoles: Record<string, string> = {};
	for (const role of Object.keys(roles)) {
		const value = roles[role];
		if (typeof value !== "string" || value.trim() === "") return `role \`${role}\` is not a model selector`;
		modelRoles[role] = value;
	}
	const level = raw.defaultThinkingLevel;
	if (level === undefined) return { modelRoles };
	const thinking = typeof level === "string" ? parseConfiguredThinkingLevel(level) : undefined;
	if (thinking === undefined || !isDefaultThinkingLevel(thinking)) {
		return "`defaultThinkingLevel` is not a thinking level";
	}
	return { modelRoles, defaultThinkingLevel: thinking };
}

function isDefaultThinkingLevel(
	level: ConfiguredThinkingLevel,
): level is NonNullable<ModelPreset["defaultThinkingLevel"]> {
	return level === AUTO_THINKING || THINKING_EFFORTS.some(effort => effort === level);
}

/** Look a preset up whole from the highest layer owning its name — same-name entries never merge. */
export function getModelPreset(settings: Settings, name: string): PresetLookup {
	const owned = settings.getOwnedModelPreset(name);
	if (!owned) return { kind: "missing" };
	const parsed = parseModelPreset(owned.entry);
	return typeof parsed === "string"
		? { kind: "invalid", reason: parsed }
		: { kind: "found", preset: parsed, untrusted: owned.source === "project" };
}

/**
 * Preset `name` for this process only. `--preset` seeds the runtime
 * `modelRoles` and `defaultThinkingLevel` before a session resolves its models,
 * writes nothing to config, and leaves the per-role flags to layer on top.
 * The roles replace the whole record, as a switch does. A preset a project
 * config owns routes the run but is marked untrusted, so its roles never
 * widen the operator's model grants.
 */
export function applyModelPresetOverrides(
	settings: Settings,
	name: string,
):
	| { kind: "applied"; defaultThinkingLevel: ModelPreset["defaultThinkingLevel"] }
	| Exclude<PresetLookup, { kind: "found" }> {
	const lookup = getModelPreset(settings, name);
	if (lookup.kind !== "found") return lookup;
	applyOverrides(settings, lookup);
	return { kind: "applied", defaultThinkingLevel: lookup.preset.defaultThinkingLevel };
}

function applyOverrides(settings: Settings, { preset, untrusted }: Extract<PresetLookup, { kind: "found" }>): void {
	// `null` tombstones hide roles from lower layers. The preset's record wins whole.
	const roles: Record<string, string | null> = {};
	for (const role of Object.keys((settings.overlayParent() ?? settings).getModelRoles())) {
		if (!Object.hasOwn(preset.modelRoles, role)) roles[role] = null;
	}
	Object.assign(roles, preset.modelRoles);
	settings.overrideModelRolesWhole(roles, { untrusted });
	if (preset.defaultThinkingLevel !== undefined) {
		cfgDefaultThinkingLevel.override(settings, preset.defaultThinkingLevel);
	}
}

/**
 * Launch-side seeding for `--preset`: the preset's `defaultThinkingLevel`
 * outranks the model's own default, matching `/modelpreset switch`, but an
 * explicit `--thinking` or selector level still wins, and a restored session
 * keeps the effort it saved.
 */
export function applyPresetLaunchThinkingLevel(
	session: Pick<AgentSession, "setThinkingLevel">,
	presetLevel: ConfiguredThinkingLevel | undefined,
	explicitLevel: ConfiguredThinkingLevel | undefined,
): void {
	if (presetLevel === undefined || explicitLevel !== undefined || presetLevel === ThinkingLevel.Inherit) return;
	session.setThinkingLevel(presetLevel);
}

/** Saved preset names, sorted; names a `--config`/runtime `null` tombstone hides are left out. */
export function getModelPresetNames(settings: Settings): string[] {
	return Object.keys(cfgModelPresets.get(settings))
		.filter(name => settings.getOwnedModelPreset(name) !== undefined)
		.sort((a, b) => a.localeCompare(b));
}

/**
 * First saved preset (by name) the current setup matches: identical effective
 * role assignments and, when the preset records one, the same default thinking
 * level. Undefined when the roles were edited past every preset.
 */
export function findActiveModelPreset(settings: Settings): string | undefined {
	const roles = settings.getModelRoles();
	// Same filter as `saveModelPreset`: empty selectors are never stored.
	const roleIds = Object.keys(roles).filter(role => roles[role]);
	const thinking = cfgDefaultThinkingLevel.get(settings);
	return getModelPresetNames(settings).find(name => {
		const lookup = getModelPreset(settings, name);
		if (lookup.kind !== "found") return false;
		const { modelRoles, defaultThinkingLevel } = lookup.preset;
		if (defaultThinkingLevel !== undefined && defaultThinkingLevel !== thinking) return false;
		const presetIds = Object.keys(modelRoles);
		return (
			presetIds.length === roleIds.length &&
			presetIds.every(role => Object.hasOwn(roles, role) && roles[role] === modelRoles[role])
		);
	});
}

/**
 * Save the effective role assignments and `defaultThinkingLevel` as `name` in the
 * global config, overwriting a preset of the same name. Only this entry is
 * written, so presets defined by a project config are never copied globally.
 *
 * @throws Error when `name` is not a valid preset name.
 */
export function saveModelPreset(settings: Settings, name: string): ModelPreset {
	if (!isValidModelPresetName(name)) {
		throw new Error(`Invalid preset name "${name}": use a letter, then letters, digits, - or _`);
	}
	const modelRoles: Record<string, string> = {};
	for (const [role, selector] of Object.entries(settings.getModelRoles())) {
		if (selector) modelRoles[role] = selector;
	}
	const preset: ModelPreset = { modelRoles, defaultThinkingLevel: cfgDefaultThinkingLevel.get(settings) };
	cfgModelPresets.setEntry(settings, name, preset);
	return preset;
}

export type ModelPresetDeleteResult = "deleted" | "missing" | "project";

/**
 * Delete `name` from the global config. A preset only a project (or `--config`)
 * file defines is reported as `project`: it has to be removed from that file.
 * The same applies when another layer defines the same name: the global entry is
 * removed but the preset keeps listing, so `project` is reported instead of a
 * false `deleted`.
 */
export function deleteModelPreset(settings: Settings, name: string): ModelPresetDeleteResult {
	const global = settings.getGlobalSettings().modelPresets;
	if (isRecord(global) && Object.hasOwn(global, name)) {
		cfgModelPresets.setEntry(settings, name, undefined);
		return settings.getOwnedModelPreset(name) ? "project" : "deleted";
	}
	return settings.getOwnedModelPreset(name) ? "project" : "missing";
}

/**
 * Layer above global config that still defines preset `name`, if any — so a
 * global save can warn that the just-saved entry is shadowed and won't apply.
 */
export function modelPresetShadowOwner(
	settings: Settings,
	name: string,
): "runtime" | "overlay" | "project" | undefined {
	const owned = settings.getOwnedModelPreset(name);
	return owned && owned.source !== "global" ? owned.source : undefined;
}

const SOURCE_LABELS: Record<SettingProvenance, string> = {
	env: "environment",
	runtime: "command line",
	overlay: "--config file",
	project: "project config",
	global: "global config",
	default: "default",
};

/** Status line after saving `name`, naming the higher layer whose same-name preset still wins, if any. */
export function modelPresetSavedMessage(settings: Settings, name: string): string {
	const owner = modelPresetShadowOwner(settings, name);
	if (owner === undefined) return `Saved model preset "${name}"`;
	return `Saved model preset "${name}" to the global config, but the ${SOURCE_LABELS[owner]} still defines a preset of the same name, which takes precedence`;
}

/** The switch changes only the active session, never a config layer. */
export type ModelPresetSwitchResult =
	| {
			kind: "switched";
			model: Model;
			thinkingLevel: ConfiguredThinkingLevel | undefined;
	  }
	| { kind: "missing" }
	| { kind: "invalid"; reason: string }
	/** Nothing was written: the preset's default model cannot be used right now. */
	| { kind: "unavailable"; reason: string }
	| { kind: "failed"; reason: string };

export type ModelPresetSession = Pick<
	AgentSession,
	| "settings"
	| "sessionId"
	| "enterSessionIdentityOperation"
	| "setModel"
	| "setThinkingLevel"
	| "getAvailableModels"
	| "scopedModels"
	| "scopedModelsFromSettings"
	| "refreshScopedModels"
	| "modelRegistry"
>;

/**
 * Models a role assignment may resolve to: an explicit session scope (`--models`), else the `enabledModels`
 * allowlist with role aliases read through `roleLookup`, else every available model. A scope derived from
 * `enabledModels` is skipped because a role change can outdate it.
 */
export function roleModelCandidates(
	session: Pick<ModelPresetSession, "getAvailableModels" | "scopedModels" | "scopedModelsFromSettings">,
	roleLookup?: ModelRoleLookup,
): Model[] {
	if (!session.scopedModelsFromSettings && session.scopedModels.length > 0) {
		return scopeAllowList(session.scopedModels);
	}
	return session.getAvailableModels(roleLookup);
}

/** First authed model for a preset with no `default`, mirroring startup's automatic pick. */
function pickAutomaticDefault(session: ModelPresetSession, candidates: Model[]): Model | undefined {
	return pickDefaultAvailableModel(
		candidates.filter(candidate => session.modelRegistry.hasConfiguredAuth(candidate)),
		provider => session.modelRegistry.hasConcreteAuth(provider),
	);
}

/**
 * Resolve a default model and thinking selector against the prospective role assignments.
 * An explicit selector level wins over the preset's default.
 */
function resolvePresetDefault(
	session: ModelPresetSession,
	candidates: Model[],
	preset: ModelPreset,
	roleValue: string | undefined,
	options: { settings: Settings; roleLookup: ModelRoleLookup },
): { model: Model; thinkingLevel: ConfiguredThinkingLevel | undefined } | string {
	const fallbackLevel =
		preset.defaultThinkingLevel ?? parseConfiguredThinkingLevel(cfgDefaultThinkingLevel.get(options.settings));
	if (!roleValue) {
		const model = pickAutomaticDefault(session, candidates);
		return model ? { model, thinkingLevel: fallbackLevel } : "no model with configured credentials is available";
	}
	const resolved = resolveModelRoleValue(roleValue, candidates, options);
	if (!resolved.model) return `default model \`${roleValue}\` is not available`;
	if (!session.modelRegistry.hasConfiguredAuth(resolved.model)) {
		return `no credentials for ${resolved.model.provider}/${resolved.model.id}`;
	}
	return {
		model: resolved.model,
		thinkingLevel: resolved.explicitThinkingLevel ? resolved.thinkingLevel : fallbackLevel,
	};
}

/** Resolve against the proposed roles before touching the session. */
export async function applyModelPreset(
	settings: Settings,
	session: ModelPresetSession,
	name: string,
): Promise<ModelPresetSwitchResult> {
	const sessionId = session.sessionId;
	using _identity = await session.enterSessionIdentityOperation("delivery");
	if (session.sessionId !== sessionId) return { kind: "failed", reason: "the active session changed" };
	const lookup = getModelPreset(settings, name);
	if (lookup.kind !== "found") return lookup;
	const { preset } = lookup;
	const roleLookup: ModelRoleLookup = {
		getModelRole: role => (Object.hasOwn(preset.modelRoles, role) ? preset.modelRoles[role] : undefined),
	};
	const live = resolvePresetDefault(
		session,
		roleModelCandidates(session, roleLookup),
		preset,
		roleLookup.getModelRole("default"),
		{ settings: session.settings, roleLookup },
	);
	if (typeof live === "string") return { kind: "unavailable", reason: live };
	try {
		await session.setModel(live.model);
	} catch (error) {
		return { kind: "failed", reason: errorMessage(error) };
	}
	applyOverrides(session.settings, lookup);
	// setModel re-applies the model's default or keeps the current level; the preset decides instead.
	// `:inherit` means "no explicit level": leave what setModel applied rather than clearing the session level.
	if (live.thinkingLevel !== undefined && live.thinkingLevel !== ThinkingLevel.Inherit) {
		session.setThinkingLevel(live.thinkingLevel);
	}
	if (session.scopedModelsFromSettings) await session.refreshScopedModels();
	return { kind: "switched", ...live };
}

/** Short summary of a switch outcome for status lines and command output. */
export function formatModelPresetSwitch(name: string, result: ModelPresetSwitchResult): string {
	switch (result.kind) {
		case "missing":
			return `Preset not found: ${name}`;
		case "invalid":
			return `Preset "${name}" is malformed: ${result.reason}`;
		case "unavailable":
			return `Preset "${name}" not applied: ${result.reason}`;
		case "failed":
			return `Could not switch to preset "${name}": ${result.reason}`;
		case "switched": {
			const thinking = result.thinkingLevel ? ` · ${result.thinkingLevel}` : "";
			const model = `${result.model.provider}/${result.model.id}${thinking}`;
			return `Switched to preset "${name}" for this session (${model})`;
		}
	}
}
