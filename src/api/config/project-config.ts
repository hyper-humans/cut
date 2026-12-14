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
import {
	DEFAULT_SOURCE_LANGUAGE,
	DEFAULT_TARGET_LANGUAGE,
	PROJECT_CONFIG_PATCH_KEYS,
	type GlobalConfig
} from './global-config'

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
			case 'modelName':
			case 'asrProviderName':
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
				// backgroundVolume cap ≤ 1 (dub-quality 09): qua duck expression, > 1
				// là boost background TRONG vùng nói — ngược semantics bed
				if (key === 'backgroundVolume' && typeof v === 'number' && v > 1) {
					return { ok: false, error: 'backgroundVolume phải là số trong [0, 1] hoặc null' }
				}
				value[key] = v as number | null
				break
		}
	}
	return { ok: true, value }
}

// Merge patch vào raw config hiện có — field không đụng giữ nguyên; explicit
// null ghi đè thành null (resolve lấy default). Nhánh outputs merge
// SÂU từng sub-key — patch {outputs:{subtitles:false}} không được nhấn nút mất
// outputs.dub (flip âm thầm). Các section materialized (ticket 05) không nằm
// trong PATCH schema → giữ nguyên qua spread.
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

// ── Materialize lúc tạo project (ticket 05 — global config chỉ là template) ──
//
// Snapshot ĐẦY ĐỦ defaults pipeline từ global config TẠI THỜI ĐIỂM TẠO lên
// project row. Từ đó pipeline resolve CHỈ từ project row — đổi global sau đó
// không đụng project nào đã tồn tại (chỉ project MỚI nhận defaults mới).
// CHỈ TRỪ credentials: `asrProviders.entries` và `llmProviders.entries` không
// bao giờ lên project (key resolution vẫn đọc global lúc chạy); các lựa chọn
// materialize = defaults của global lúc tạo (lựa chọn chốt lúc tạo — null khi
// global chưa có default): providerName/defaultName, modelName/defaultModel,
// asrProviderName/defaultName ASR, voice/defaultVoice.
// Review flags do form tạo project gửi lên (header) — không nằm global config
// (mỗi project một lựa chọn, chốt lúc tạo; PATCH /config cố tình không nhận).
export interface MaterializeReviewOverrides {
	extractTerms?: boolean
	buildSubtitles?: boolean
}

export function materializeProjectConfig(
	global: GlobalConfig,
	review?: MaterializeReviewOverrides
): ProjectConfigData {
	return {
		sourceLanguage: DEFAULT_SOURCE_LANGUAGE,
		targetLanguage: DEFAULT_TARGET_LANGUAGE,
		providerName: global.llmProviders.defaultName,
		modelName: global.llmProviders.defaultModel,
		asrProviderName: global.asrProviders.defaultName,
		voice: global.voices.defaultVoice,
		stylePrompt: null,
		outputs: { subtitles: true, dub: true },
		// Thiếu override → true (phải duyệt) — mặc định an toàn của pipeline
		review: {
			extractTerms: review?.extractTerms ?? true,
			buildSubtitles: review?.buildSubtitles ?? true
		},
		volumeVocal: global.mux.volumeVocal,
		backgroundVolume: global.mux.backgroundVolume,
		demux: structuredClone(global.demux),
		separate: structuredClone(global.separate),
		// apiKey/model bị loại CỐ Ý — credential + model ASR global-only, tra từ
		// asrProviders lúc stage chạy
		transcribe: {
			pollIntervalMs: global.transcribe.pollIntervalMs,
			timeoutMs: global.transcribe.timeoutMs
		},
		extractTerms: structuredClone(global.extractTerms),
		subtitles: structuredClone(global.subtitles),
		dubPlan: structuredClone(global.dubPlan),
		dubFit: structuredClone(global.dubFit)
	}
}
