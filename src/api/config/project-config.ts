// Service của `config/` cho Project config PATCH (spec effort §4, boundary
// ticket 06 §1): validate thủ công + merge — PURE, không đụng DB hay engine.
// Route (projects/config.ts) giữ orchestration HTTP: 404, readJsonBody,
// existence check providerName, status codes, re-eval side effects. Validate
// THỦ CÔNG (không qua pipeline TypeBox của Elysia) vì Elysia 1.4 Clean body
// TRƯỚC handler (Value.Clean — đã verify) nên schema không thể 400 với key
// lạ; schema vẫn là khai báo canonical trong global-config.ts (key set +
// shape).
import type { ProjectConfigData } from '../../db/schema'
import { isPlainObject } from '../shared/json'
import { PROJECT_CONFIG_PATCH_KEYS } from './global-config'

type PatchResult = { ok: true; value: ProjectConfigData } | { ok: false; error: string }

// Validate thủ công đúng shape projectConfigPatchSchema — unknown key ở mọi
// cấp → error ("chỉ fields định sẵn, key lạ → 400" — spec §4)
export function validateProjectConfigPatch(raw: unknown): PatchResult {
	if (!isPlainObject(raw)) return { ok: false, error: 'body phải là JSON object' }
	const value: ProjectConfigData = {}
	for (const [key, v] of Object.entries(raw)) {
		if (!PROJECT_CONFIG_PATCH_KEYS.has(key)) return { ok: false, error: `key lạ: ${key}` }
		switch (key) {
			case 'sourceLanguage':
			case 'targetLanguage':
				if (typeof v !== 'string' || v.length === 0) return { ok: false, error: `${key} phải là string không rỗng` }
				value[key] = v
				break
			case 'providerName':
			case 'voice':
				if (v !== null && (typeof v !== 'string' || v.length === 0)) {
					return { ok: false, error: `${key} phải là string không rỗng hoặc null` }
				}
				value[key] = v as string | null
				break
			case 'stylePrompt':
				if (v !== null && typeof v !== 'string') return { ok: false, error: 'stylePrompt phải là string hoặc null' }
				value.stylePrompt = v as string | null
				break
			case 'outputs': {
				if (!isPlainObject(v)) return { ok: false, error: 'outputs phải là object' }
				const outputs: { subtitles?: boolean | null; dub?: boolean | null } = {}
				for (const [sub, sv] of Object.entries(v)) {
					if (sub !== 'subtitles' && sub !== 'dub') return { ok: false, error: `key lạ trong outputs: ${sub}` }
					if (typeof sv !== 'boolean') return { ok: false, error: `outputs.${sub} phải là boolean` }
					if (sub === 'subtitles') outputs.subtitles = sv
					else outputs.dub = sv
				}
				value.outputs = outputs
				break
			}
			case 'volumeVocal':
			case 'backgroundVolume':
				if (v !== null && (typeof v !== 'number' || !Number.isFinite(v) || v < 0)) {
					return { ok: false, error: `${key} phải là số ≥ 0 hoặc null` }
				}
				value[key] = v as number | null
				break
		}
	}
	return { ok: true, value }
}

// Merge patch vào raw config hiện có — field không đụng giữ nguyên; explicit
// null ghi đè thành null (resolve sẽ lấy default global). Nhánh outputs merge
// SÂU từng sub-key — patch {outputs:{subtitles:false}} không được nhấn nút mất
// outputs.dub (flip âm thầm).
export function mergeProjectConfig(
	current: ProjectConfigData | null | undefined,
	patch: ProjectConfigData
): ProjectConfigData {
	const merged: ProjectConfigData = { ...current, ...patch }
	if (patch.outputs !== undefined) {
		merged.outputs = { ...(current?.outputs ?? {}), ...patch.outputs }
	}
	return merged
}
