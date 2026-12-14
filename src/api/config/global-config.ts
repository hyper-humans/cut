// Config service của pipeline (spec effort §4 + pipeline-step-spec §3).
// Defaults sống trong code — parse lúc read, thiếu key → default; KHÔNG
// in-memory cache v1 (SELECT lúc stage start, snapshot per stage — nguyên tắc
// 13 pipeline-step-spec). API keys plaintext v1 (tool cá nhân tailnet-only).
import { eq } from 'drizzle-orm'
import { t, type TSchema } from 'elysia'

import { db } from '../../db'
import {
	appConfig,
	type Project,
	type ProjectConfigData,
	type SubtitleConstraint,
	type SubtitleStyle
} from '../../db/schema'
import { isPlainObject } from '../shared/json'

// Shape subtitle constraint/style sống ở db/schema.ts (storage dùng chung với
// Project config materialized) — re-export giữ nguyên mặt import cũ.
export type { SubtitleConstraint, SubtitleStyle } from '../../db/schema'

// ── Types ───────────────────────────────────────────────────────────────────

// Provider entry (GLOSSARY): 1 LLM provider trong Global config; 1 entry được
// gắn default. Project chọn entry qua `providerName` lúc tạo — model cụ thể
// chọn qua `modelName` (null → defaultModel của global, không khớp → models[0]).
// 1 entry = 1 base_url + N models (cùng account/key).
export interface ProviderEntry {
	name: string
	baseUrl: string
	apiKey: string
	models: string[]
	concurrency: number
}

// Provider đã resolve — entry + model đã chọn. Shape executor dùng (llm.ts đọc
// `model`); credential vẫn sống trong global, không materialize xuống project.
export interface ResolvedProvider {
	name: string
	baseUrl: string
	apiKey: string
	model: string
	concurrency: number
}

// ASR provider kind — MỖI kind 1 adapter code riêng (registry providers/asr.ts):
// thêm ASR provider mới = viết adapter implement AsrAdapter + thêm kind vào
// union này. Config DB chỉ lưu credentials/tham số — không thể thêm provider
// chỉ bằng thêm entry (shape API khác nhau giữa các provider).
export type AsrProviderKind = 'dashscope'

// ASR provider entry — credentials global-only như LLM. `model` là model ASR
// của provider đó; `gateway` optional override (DashScope: intl mặc định —
// key CN flip sang dashscope.aliyuncs.com, hết flip hằng trong code).
export interface AsrProviderEntry {
	name: string
	kind: AsrProviderKind
	apiKey: string
	model: string
	gateway?: string
}

// Voice entry — giọng Piper curated cho UI picker. `id` là voice reference
// pipertts chấp nhận (hub:<slug>, rhasspy id, bare slug, đường dẫn .onnx);
// lần đầu synth pipertts tự tải model về OS cache — app không quản download.
export interface VoiceEntry {
	name: string
	id: string
}

// Global config v1 — đủ 17 keys theo bảng pipeline-step-spec §3. Shape phẳng
// theo section; `constraints`/`cpsTTS` là map theo ngôn ngữ (seed `vi`).
export interface GlobalConfig {
	demux: { maxDuration: number }
	separate: { model: string; device: string }
	// Poll runtime ASR — model + apiKey chuyển vào asrProviders.entries
	transcribe: { pollIntervalMs: number; timeoutMs: number }
	llmProviders: { entries: ProviderEntry[]; defaultName: string | null; defaultModel: string | null }
	asrProviders: { entries: AsrProviderEntry[]; defaultName: string | null }
	voices: { entries: VoiceEntry[]; defaultVoice: string }
	extractTerms: { tokenBudget: number; charsPerToken: number }
	subtitles: { constraints: Record<string, SubtitleConstraint>; style: SubtitleStyle }
	dubPlan: { minUnitDur: number; maxMergeGap: number; cpsTTS: Record<string, number> }
	dubFit: { chunkGap: number; speedTolerance: number; acceptSpeed: number; maxSpeed: number }
	mux: { volumeVocal: number; backgroundVolume: number }
}

// Project config đã resolve. Ticket 05 (pipeline-run-controls): global config
// chỉ là default template — mọi PROJECT FIELD resolve CHỈ từ project row
// (materialized đầy đủ lúc tạo; row legacy thiếu → default CODE, không merge
// global lúc đọc). Riêng credentials vẫn toàn cục: `provider` tra từ global
// theo providerName lúc gọi — key resolution giữ nguyên hành vi.
export interface ResolvedProjectConfig {
	sourceLanguage: string
	targetLanguage: string
	providerName: string | null
	// Model LLM đã chọn (null = defaultModel global / models[0] của entry)
	modelName: string | null
	provider: ResolvedProvider | null
	// ASR provider chọn cho project (null → defaultName của global; entry tra
	// từ global lúc stage chạy — credentials global-only)
	asrProviderName: string | null
	voice: string
	stylePrompt: string | null
	outputs: { subtitles: boolean; dub: boolean }
	// Review gate flags (chốt lúc tạo — materializeProjectConfig): false = gate
	// TỰ approved khi stage giữ gate done, pipeline không dừng chờ duyệt.
	// Mặc định true — phải duyệt ở extract_terms / build_subtitles.
	review: { extractTerms: boolean; buildSubtitles: boolean }
	volumeVocal: number
	backgroundVolume: number
	// ── Sections pipeline materialized lúc tạo (resolve CHỈ từ project row) ──
	demux: { maxDuration: number }
	separate: { model: string; device: string }
	// KHÔNG apiKey/model — credentials + model ASR tra từ asrProviders lúc chạy
	transcribe: { pollIntervalMs: number; timeoutMs: number }
	extractTerms: { tokenBudget: number; charsPerToken: number }
	subtitles: { constraints: Record<string, SubtitleConstraint>; style: SubtitleStyle }
	dubPlan: { minUnitDur: number; maxMergeGap: number; cpsTTS: Record<string, number> }
	dubFit: { chunkGap: number; speedTolerance: number; acceptSpeed: number; maxSpeed: number }
}

// ── Defaults (canonical — bảng keys spec pipeline-step-spec §3) ─────────────

export const DEFAULT_GLOBAL_CONFIG: GlobalConfig = {
	demux: { maxDuration: 14400 }, // 4h
	separate: { model: 'htdemucs', device: 'auto' }, // device auto: cuda→mps→cpu
	transcribe: { pollIntervalMs: 3000, timeoutMs: 7200000 }, // 2h
	// Seed entry DashScope key rỗng — parity hành vi cũ: fresh install chỉ cần
	// nhập key qua Settings là transcribe chạy được (model ASR kèm sẵn)
	asrProviders: {
		entries: [{ name: 'DashScope', kind: 'dashscope', apiKey: '', model: 'qwen-audio-3.1-asr-flash-filetrans' }],
		defaultName: 'DashScope'
	},
	voices: {
		// Seed giọng vi mặc định — pipertts tự tải voice model lần đầu synth
		entries: [{ name: 'Doanh Doanh (vi)', id: 'hub:doanhdoanh-vietnamese-vi-nmh19xx' }],
		defaultVoice: 'hub:doanhdoanh-vietnamese-vi-nmh19xx'
	},
	llmProviders: { entries: [], defaultName: null, defaultModel: null },
	extractTerms: { tokenBudget: 8000, charsPerToken: 3.5 },
	subtitles: {
		constraints: {
			vi: {
				// 64 — product call user 2026-12-14: cue dài gộp 1 dòng (chủ động đi
				// lệch chuẩn Netflix VN TTSG 42 như cps phía dưới). libass auto-wrap
				// (WrapStyle 0) là safety net khi dòng quá rộng so với marginH.
				maxCharsPerLine: 64,
				// budget polish + ceiling — pivot quality-first 07b (post-ship feedback:
				// user chốt chất lượng > fit, chấp nhận giọng đọc nhanh hơn). 20 = ngưỡng
				// flag cpsFlagThreshold ⟹ fit budget ⟺ đọc kịp SDH. Ghi đè chuẩn Netflix
				// VN TTSG adult 17 (ticket 06) bằng product call của user — cố ý.
				cps: 20,
				cpsFlagThreshold: 20, // ngưỡng flag CPS_VIOLATION — chuẩn SDH (ticket 06)
				minCueDuration: 0.833, // 5/6 s — Netflix General Requirements hiện hành (5/8 là bản cũ)
				maxCueDuration: 7,
				extensionMin: 0.5,
				extensionMax: 2
			}
		},
		style: {
			fontName: '',
			fontSize: 17,
			outline: 1,
			blur: 1,
			// marginH → MarginL/MarginR force_style (2 bên cùng giá trị). Libass
			// default 10 khi không set (~33px/bên 720p, ~50px 1080p) — quá rộng.
			// MarginV 4 (PlayRes 288 → ~10px cách đáy 720p, ~15px 1080p) — vòng 2
			// user feedback 2026-12-14 (8 = ~20px/720p vẫn chưa đủ sát); fontSize 17
			// (~43px/720p) — nhỏ tiếp so với 20.
			marginH: 4,
			marginV: 4,
			primaryColour: '&H00FFFFFF',
			outlineColour: '&H00000000',
			// Backdrop blur — nền mờ phía sau cue (sigma gblur). 12 = mờ rõ vẫn còn
			// thấy hình; 0 = tắt (burn -vf như cũ); cap 25 (schema + validate) — quá
			// là mờ nát. Row/project legacy thiếu field tự nhận default qua deep merge
			// (resolveProjectConfig) — project cũ cũng có backdrop blur ở mux re-run.
			backdropBlur: 12
		}
	},
		dubPlan: { minUnitDur: 1.0, maxMergeGap: 0.8, cpsTTS: { vi: 13 } },
		// dub-rhythm 02 — port creator SpeedFactorConfig: accept = mức "chấp nhận
		// được không cần can thiệp"; chunkGap = creator tolerance (cut_off boundary);
		// absorbRatio/gapFloor bỏ — absorb 1 chiều thay bằng anchor placement
		dubFit: { chunkGap: 1.5, speedTolerance: 0.2, acceptSpeed: 1.2, maxSpeed: 1.4 },
		// backgroundVolume 0.5 → 0.35 (dub-sync 2026-12-14 — project b7f26f1f: ở 0.5
		// vùng SFX lớn đè giọng dub xuống SNR < 0 dB; 0.35 duck sâu ~9 dB trong vùng
		// nói trong khi gap ngoài vùng nói vẫn mở full 1.0 giữ nguyên SFX/nhạc nền).
		mux: { volumeVocal: 1.0, backgroundVolume: 0.35 }
}

// Default source/target language (pipeline-step-spec §3: sourceLanguage (zh),
// targetLanguage (vi)); outputs mặc định full pipeline (cả 2 checkbox bật).
// Export cho materializeProjectConfig (ticket 05) — cùng defaults lúc resolve.
export const DEFAULT_SOURCE_LANGUAGE = 'zh'
export const DEFAULT_TARGET_LANGUAGE = 'vi'

// ── Deep merge (object merge từng nhánh; array/scalar/null thay thế) ────────

export function deepMergeConfig<T>(base: T, patch: unknown): T {
	if (patch === null || patch === undefined) return (patch === undefined ? base : (patch as T))
	if (typeof base !== 'object' || base === null || Array.isArray(base)) return structuredClone(patch) as T
	if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) return structuredClone(patch) as T
	const out: Record<string, unknown> = {}
	for (const [key, value] of Object.entries(base as Record<string, unknown>)) out[key] = value
	for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
		out[key] = key in out ? deepMergeConfig(out[key], value) : structuredClone(value)
	}
	return out as T
}

// ── Legacy normalize (đọc) — row lưu trước reshape về shape mới ─────────────
// app_config.data là jsonb (không migration): entry LLM cũ có `model` (string)
// → `models: [model]`; `transcribe.model/apiKey` cũ → entry asrProviders
// DashScope; `tts.defaultVoice` cũ → section voices. Chạy TRƯỚC deepMerge —
// defaults sống shape mới nên merge không mang keys legacy lên kết quả.

function normalizeLegacyRawConfig(raw: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = { ...raw }

	// llmProviders.entries[].model (string) → models: [model]; shape mới chỉ
	// strip key legacy sót lại
	if (isPlainObject(out.llmProviders) && Array.isArray((out.llmProviders as Record<string, unknown>).entries)) {
		const section = out.llmProviders as Record<string, unknown>
		out.llmProviders = {
			...section,
			entries: (section.entries as unknown[]).map((entry) => {
				if (!isPlainObject(entry)) return entry
				const { model: legacyModel, ...rest } = entry
				if (Array.isArray(rest.models)) return rest
				if (typeof legacyModel !== 'string' || legacyModel.length === 0) return rest
				return { ...rest, models: [legacyModel] }
			})
		}
	}

	// transcribe legacy {model, apiKey, …} → entry asrProviders DashScope
	if (isPlainObject(out.transcribe)) {
		const legacy = { ...(out.transcribe as Record<string, unknown>) }
		const legacyApiKey = typeof legacy.apiKey === 'string' ? legacy.apiKey : ''
		const legacyModel = typeof legacy.model === 'string' && legacy.model.length > 0 ? legacy.model : null
		delete legacy.model
		delete legacy.apiKey
		out.transcribe = legacy
		if (out.asrProviders === undefined) {
			out.asrProviders = {
				entries: [
					{
						name: 'DashScope',
						kind: 'dashscope',
						apiKey: legacyApiKey,
						model: legacyModel ?? (DEFAULT_GLOBAL_CONFIG.asrProviders.entries[0]?.model ?? 'qwen-audio-3.1-asr-flash-filetrans')
					}
				],
				defaultName: 'DashScope'
			}
		}
	}

	// tts {defaultVoice} → voices (entry 1 item — name dùng nguyên id)
	if (isPlainObject(out.tts)) {
		const legacyVoice = (out.tts as Record<string, unknown>).defaultVoice
		delete out.tts
		if (out.voices === undefined && typeof legacyVoice === 'string' && legacyVoice.length > 0) {
			out.voices = { entries: [{ name: legacyVoice, id: legacyVoice }], defaultVoice: legacyVoice }
		}
	}

	return out
}

// ── Read path — SELECT lúc gọi, không cache (spec §4) ───────────────────────

export async function getGlobalConfig(): Promise<GlobalConfig> {
	const [row] = await db.select().from(appConfig).where(eq(appConfig.id, 1))
	if (!row) return structuredClone(DEFAULT_GLOBAL_CONFIG)
	return deepMergeConfig(DEFAULT_GLOBAL_CONFIG, normalizeLegacyRawConfig(row.data))
}

// Partial deep-merge vào data hiện có → upsert singleton → trả full merged.
// Validate TypeBox ở route trước khi gọi (service là lớp storage/merge).
export async function saveGlobalConfig(patch: Record<string, unknown>): Promise<GlobalConfig> {
	const [row] = await db.select().from(appConfig).where(eq(appConfig.id, 1))
	const merged = deepMergeConfig(row?.data ?? {}, patch)
	await db
		.insert(appConfig)
		.values({ id: 1, data: merged, updatedAt: new Date() })
		.onConflictDoUpdate({ target: appConfig.id, set: { data: merged, updatedAt: new Date() } })
	return getGlobalConfig()
}

// ── Lookup theo ngôn ngữ — fallback `vi` (spec §4) ──────────────────────────
// Nhận structurally cả GlobalConfig lẫn ResolvedProjectConfig (executors đọc
// từ ctx.config sau ticket 05 — global chỉ còn credentials).

export function subtitleConstraintsFor(
	cfg: { subtitles: { constraints: Record<string, SubtitleConstraint> } },
	lang: string
): SubtitleConstraint {
	return cfg.subtitles.constraints[lang] ?? cfg.subtitles.constraints.vi
}

export function cpsTTSFor(cfg: { dubPlan: { cpsTTS: Record<string, number> } }, lang: string): number {
	return cfg.dubPlan.cpsTTS[lang] ?? cfg.dubPlan.cpsTTS.vi
}

// ── Project config resolve (ticket 05 — CHỈ project row) ────────────────────

// Chọn model từ entry.models: modelName tường minh (phải ∈ models) →
// defaultModel của global nếu entry chứa → models[0]. Entry không có models
// nào / modelName lạ → lỗi cấu hình tường minh (throw).
function pickModel(entry: ProviderEntry, modelName: string | null | undefined, defaultModel: string | null): string {
	if (modelName !== null && modelName !== undefined && modelName.length > 0) {
		if (!entry.models.includes(modelName)) {
			throw new Error(
				`modelName "${modelName}" không có trong models của LLM entry "${entry.name}" — chọn 1 trong: ${
					entry.models.join(', ') || '(trống — bổ sung models trong Global config)'
				}`
			)
		}
		return modelName
	}
	if (defaultModel !== null && entry.models.includes(defaultModel)) return defaultModel
	if (entry.models.length > 0) return entry.models[0]
	throw new Error(`LLM entry "${entry.name}" không có models nào — bổ sung ít nhất 1 model trong Global config`)
}

// Provider entry theo providerName (+ model theo modelName) — STRICT: project
// chọn entry → entry PHẢI tồn tại; tên lạ = lỗi cấu hình tường minh → throw
// (không fallback im lặng sang default entry — dịch bằng provider khác mà user
// không biết). providerName null/undefined → default entry; không có default →
// null (LLM stage fail lúc gọi với thông báo rõ ràng — trách nhiệm executor
// surface).
export function resolveProvider(
	global: GlobalConfig,
	providerName: string | null | undefined,
	modelName: string | null | undefined
): ResolvedProvider | null {
	const entries = global.llmProviders.entries
	let entry: ProviderEntry | undefined
	if (providerName !== null && providerName !== undefined && providerName.length > 0) {
		entry = entries.find((e) => e.name === providerName)
		if (!entry) {
			throw new Error(
				`providerName "${providerName}" không tồn tại trong llmProviders.entries — thêm entry vào Global config hoặc chọn lại providerName của project`
			)
		}
	} else {
		entry = global.llmProviders.defaultName ? entries.find((e) => e.name === global.llmProviders.defaultName) : undefined
	}
	if (!entry) return null
	return {
		name: entry.name,
		baseUrl: entry.baseUrl,
		apiKey: entry.apiKey,
		model: pickModel(entry, modelName, global.llmProviders.defaultModel),
		concurrency: entry.concurrency
	}
}

// ASR provider entry theo tên — cùng pattern resolveProvider: named → phải
// tồn tại (throw); null/undefined → default entry; không có gì → null.
export function resolveAsrProvider(
	global: GlobalConfig,
	asrProviderName: string | null | undefined
): AsrProviderEntry | null {
	const entries = global.asrProviders.entries
	if (asrProviderName !== null && asrProviderName !== undefined && asrProviderName.length > 0) {
		const named = entries.find((e) => e.name === asrProviderName)
		if (!named) {
			throw new Error(
				`asrProviderName "${asrProviderName}" không tồn tại trong asrProviders.entries — thêm entry vào Global config hoặc chọn lại asrProviderName của project`
			)
		}
		return named
	}
	const fallback = global.asrProviders.defaultName ? entries.find((e) => e.name === global.asrProviders.defaultName) : undefined
	return fallback ?? null
}

// Nhánh lenient (evaluate pass — engine): tên lạ / modelName lạ / entry thiếu
// models → provider null (KHÔNG fallback default — không dịch bằng provider
// khác), evaluate cả đồ thị không văng; stage LLM vẫn dispatch → executeStage
// resolve STRICT (throw) → stage failed + error file đúng cách.
function providerEntryOrNull(
	global: GlobalConfig,
	providerName: string | null | undefined,
	modelName: string | null | undefined
): ResolvedProvider | null {
	if (providerName !== null && providerName !== undefined && providerName.length > 0) {
		if (!global.llmProviders.entries.some((e) => e.name === providerName)) return null
	}
	try {
		return resolveProvider(global, providerName, modelName)
	} catch {
		return null
	}
}

export interface ResolveProjectConfigOptions {
	// providerName lạ → provider null thay vì throw (engine evaluate pass — xem
	// providerEntryOrNull). Mặc định strict: throw.
	lenientProvider?: boolean
}

// Sync theo global truyền vào — caller fetch global 1 lần (không double-read).
// Global CHỈ phục vụ credentials; mọi project field + section pipeline resolve
// từ row — thiếu (row legacy/trước ticket 05) → default CODE. Fallback
// `providerName ?? defaultName` dưới đây KHÔNG chỉ để hiển thị: với row chưa
// chọn provider (null — đa số row legacy tạo trước materialization) thì
// defaultName quyết định entry LLM dùng lúc chạy (resolveProvider cùng fallback
// cho field `provider` — executor đọc credential từ đó). Giữ nguyên: bỏ fallback
// là vỡ credential của các row legacy đó.
export function resolveProjectConfig(
	global: GlobalConfig,
	row: Pick<Project, 'config'>,
	opts: ResolveProjectConfigOptions = {}
): ResolvedProjectConfig {
	const cfg: ProjectConfigData = row.config ?? {}
	return {
		sourceLanguage: cfg.sourceLanguage ?? DEFAULT_SOURCE_LANGUAGE,
		targetLanguage: cfg.targetLanguage ?? DEFAULT_TARGET_LANGUAGE,
		providerName: cfg.providerName ?? global.llmProviders.defaultName,
		modelName: cfg.modelName ?? global.llmProviders.defaultModel,
		provider: opts.lenientProvider
			? providerEntryOrNull(global, cfg.providerName, cfg.modelName)
			: resolveProvider(global, cfg.providerName, cfg.modelName),
		asrProviderName: cfg.asrProviderName ?? global.asrProviders.defaultName,
		voice: cfg.voice ?? DEFAULT_GLOBAL_CONFIG.voices.defaultVoice,
		stylePrompt: cfg.stylePrompt ?? null,
		outputs: {
			subtitles: cfg.outputs?.subtitles ?? true,
			dub: cfg.outputs?.dub ?? true
		},
		review: {
			extractTerms: cfg.review?.extractTerms ?? true,
			buildSubtitles: cfg.review?.buildSubtitles ?? true
		},
		volumeVocal: cfg.volumeVocal ?? DEFAULT_GLOBAL_CONFIG.mux.volumeVocal,
		backgroundVolume: cfg.backgroundVolume ?? DEFAULT_GLOBAL_CONFIG.mux.backgroundVolume,
		demux: deepMergeConfig(DEFAULT_GLOBAL_CONFIG.demux, cfg.demux ?? {}),
		separate: deepMergeConfig(DEFAULT_GLOBAL_CONFIG.separate, cfg.separate ?? {}),
		// apiKey/model cố tình vắng mặt — ASR entry tra từ global lúc stage chạy
		transcribe: {
			pollIntervalMs: cfg.transcribe?.pollIntervalMs ?? DEFAULT_GLOBAL_CONFIG.transcribe.pollIntervalMs,
			timeoutMs: cfg.transcribe?.timeoutMs ?? DEFAULT_GLOBAL_CONFIG.transcribe.timeoutMs
		},
		extractTerms: deepMergeConfig(DEFAULT_GLOBAL_CONFIG.extractTerms, cfg.extractTerms ?? {}),
		subtitles: deepMergeConfig(DEFAULT_GLOBAL_CONFIG.subtitles, cfg.subtitles ?? {}),
		dubPlan: deepMergeConfig(DEFAULT_GLOBAL_CONFIG.dubPlan, cfg.dubPlan ?? {}),
		dubFit: deepMergeConfig(DEFAULT_GLOBAL_CONFIG.dubFit, cfg.dubFit ?? {})
	}
}

// ── TypeBox schemas cho config API (spec §9) ────────────────────────────────
// Elysia 1.4 tự strip key lạ trong body (đã verify — additionalProperties không
// error) nên "key lạ → 400" của PATCH project config được route tự check keys.

const constraintSchema = t.Object({
	maxCharsPerLine: t.Optional(t.Number({ minimum: 1 })),
	cps: t.Optional(t.Number({ minimum: 1 })),
	cpsFlagThreshold: t.Optional(t.Number({ minimum: 0 })),
	minCueDuration: t.Optional(t.Number({ minimum: 0 })),
	maxCueDuration: t.Optional(t.Number({ minimum: 0 })),
	extensionMin: t.Optional(t.Number({ minimum: 0 })),
	extensionMax: t.Optional(t.Number({ minimum: 0 }))
})

const styleSchema = t.Object({
	fontName: t.Optional(t.String()),
	fontSize: t.Optional(t.Number({ minimum: 1 })),
	outline: t.Optional(t.Number({ minimum: 0 })),
	blur: t.Optional(t.Number({ minimum: 0 })),
	marginH: t.Optional(t.Number({ minimum: 0 })),
	marginV: t.Optional(t.Number({ minimum: 0 })),
	primaryColour: t.Optional(t.String()),
	outlineColour: t.Optional(t.String()),
	backdropBlur: t.Optional(t.Number({ minimum: 0, maximum: 25 }))
})

export const providerEntrySchema = t.Object({
	name: t.String({ minLength: 1 }),
	baseUrl: t.String({ minLength: 1 }),
	apiKey: t.String(),
	models: t.Array(t.String({ minLength: 1 }), { minItems: 1 }),
	concurrency: t.Integer({ minimum: 1 })
})

export const asrProviderEntrySchema = t.Object({
	name: t.String({ minLength: 1 }),
	// Mỗi kind 1 adapter code riêng — registry providers/asr.ts; thêm provider
	// mới = thêm kind (không thể chỉ thêm entry config)
	kind: t.Union([t.Literal('dashscope')]),
	apiKey: t.String(),
	model: t.String({ minLength: 1 }),
	gateway: t.Optional(t.String({ minLength: 1 }))
})

export const voiceEntrySchema = t.Object({
	name: t.String({ minLength: 1 }),
	// Voice reference pipertts chấp nhận: hub:<slug>, rhasspy id, bare slug,
	// đường dẫn .onnx — lần đầu synth tự tải về OS cache
	id: t.String({ minLength: 1 })
})

// PUT /api/config — partial object, mọi section + key đều optional (deep-merge)
export const globalConfigPutSchema = t.Object(
	{
		demux: t.Optional(t.Object({ maxDuration: t.Optional(t.Number({ minimum: 1 })) })),
		separate: t.Optional(
			t.Object({
				model: t.Optional(t.String({ minLength: 1 })),
				device: t.Optional(t.String({ minLength: 1 }))
			})
		),
		// Poll runtime ASR — credentials/model thuộc asrProviders.entries
		transcribe: t.Optional(
			t.Object({
				pollIntervalMs: t.Optional(t.Integer({ minimum: 100 })),
				timeoutMs: t.Optional(t.Integer({ minimum: 1000 }))
			})
		),
		llmProviders: t.Optional(
			t.Object({
				entries: t.Optional(t.Array(providerEntrySchema)),
				defaultName: t.Optional(t.Union([t.String(), t.Null()])),
				defaultModel: t.Optional(t.Union([t.String(), t.Null()]))
			})
		),
		asrProviders: t.Optional(
			t.Object({
				entries: t.Optional(t.Array(asrProviderEntrySchema)),
				defaultName: t.Optional(t.Union([t.String(), t.Null()]))
			})
		),
		voices: t.Optional(
			t.Object({
				entries: t.Optional(t.Array(voiceEntrySchema)),
				defaultVoice: t.Optional(t.String({ minLength: 1 }))
			})
		),
		extractTerms: t.Optional(
			t.Object({
				tokenBudget: t.Optional(t.Integer({ minimum: 1 })),
				charsPerToken: t.Optional(t.Number({ minimum: 0.1 }))
			})
		),
		subtitles: t.Optional(
			t.Object({
				constraints: t.Optional(t.Record(t.String(), constraintSchema)),
				style: t.Optional(styleSchema)
			})
		),
		dubPlan: t.Optional(
			t.Object({
				minUnitDur: t.Optional(t.Number({ minimum: 0.1 })),
				maxMergeGap: t.Optional(t.Number({ minimum: 0 })),
				cpsTTS: t.Optional(t.Record(t.String(), t.Number({ minimum: 1 })))
			})
		),
		dubFit: t.Optional(
			t.Object({
				chunkGap: t.Optional(t.Number({ minimum: 0 })),
				speedTolerance: t.Optional(t.Number({ minimum: 0 })),
				acceptSpeed: t.Optional(t.Number({ minimum: 1 })),
				maxSpeed: t.Optional(t.Number({ minimum: 1 }))
			})
		),
		mux: t.Optional(
			t.Object({
				volumeVocal: t.Optional(t.Number({ minimum: 0 })),
				// ≤ 1 — background là bed; > 1 qua duck expression là boost TRONG vùng
				// nói (ngược semantics — dub-quality 09). volumeVocal được boost tự do.
				backgroundVolume: t.Optional(t.Number({ minimum: 0, maximum: 1 }))
			})
		)
	},
	{ additionalProperties: false }
)

// PATCH /api/projects/:id/config — chỉ fields định sẵn (pipeline-step-spec §3),
// key lạ → 400 (route tự check keys vì Elysia strip im lặng)
export const projectConfigPatchSchema = t.Object(
	{
		sourceLanguage: t.Optional(t.String({ minLength: 1 })),
		targetLanguage: t.Optional(t.String({ minLength: 1 })),
		providerName: t.Optional(t.Union([t.String({ minLength: 1 }), t.Null()])),
		modelName: t.Optional(t.Union([t.String({ minLength: 1 }), t.Null()])),
		asrProviderName: t.Optional(t.Union([t.String({ minLength: 1 }), t.Null()])),
		voice: t.Optional(t.Union([t.String({ minLength: 1 }), t.Null()])),
		stylePrompt: t.Optional(t.Union([t.String(), t.Null()])),
		outputs: t.Optional(
			t.Object({
				subtitles: t.Optional(t.Boolean()),
				dub: t.Optional(t.Boolean())
			})
		),
		volumeVocal: t.Optional(t.Union([t.Number({ minimum: 0 }), t.Null()])),
		backgroundVolume: t.Optional(t.Union([t.Number({ minimum: 0 }), t.Null()]))
	},
	{ additionalProperties: false }
)

// Keys hợp lệ của PATCH project config (check thủ công — xem note schemas trên).
// Dùng Set<string> để check 1 cấp; `outputs` check con riêng.
export const PROJECT_CONFIG_PATCH_KEYS: ReadonlySet<string> = new Set(
	Object.keys((projectConfigPatchSchema as unknown as { properties: Record<string, TSchema> }).properties)
)

// ── Validate thủ công (routes dùng — lý do xem project-config.ts cạnh file
// này: Elysia 1.4 Clean/lenient trước handler nên schema pipeline không thể 400
// chính xác) ───

type ValidateResult<T> = { ok: true; value: T } | { ok: false; error: string }

function fail(key: string, expectation: string): { ok: false; error: string } {
	return { ok: false, error: `${key} ${expectation}` }
}

function checkNumber(key: string, v: unknown, min: number, max = Number.POSITIVE_INFINITY): string | null {
	if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
		return `${key} phải là số trong khoảng [${min}, ${max === Number.POSITIVE_INFINITY ? '∞' : max}]`
	}
	return null
}

function checkInteger(key: string, v: unknown, min: number): string | null {
	if (typeof v !== 'number' || !Number.isInteger(v) || v < min) return `${key} phải là integer ≥ ${min}`
	return null
}

function checkString(key: string, v: unknown, min = 1): string | null {
	if (typeof v !== 'string' || v.length < min) return `${key} phải là string dài ≥ ${min}`
	return null
}

// Validate partial global config (PUT /api/config) — đúng shape
// globalConfigPutSchema; key lạ ở mọi cấp → error; sai kiểu → error.
export function validateGlobalConfigPatch(raw: unknown): ValidateResult<Record<string, unknown>> {
	if (!isPlainObject(raw)) return { ok: false, error: 'body phải là JSON object' }
	const out: Record<string, unknown> = {}

	for (const [key, v] of Object.entries(raw)) {
		if (!isPlainObject(v)) return fail(key, 'phải là object')
		switch (key) {
			case 'demux': {
				const o: Record<string, unknown> = {}
				for (const [k2, v2] of Object.entries(v)) {
					if (k2 !== 'maxDuration') return fail(`demux.${k2}`, 'là key lạ')
					const e = checkNumber(`demux.maxDuration`, v2, 1)
					if (e) return { ok: false, error: e }
					o[k2] = v2
				}
				out.demux = o
				break
			}
			case 'separate': {
				const o: Record<string, unknown> = {}
				for (const [k2, v2] of Object.entries(v)) {
					if (k2 !== 'model' && k2 !== 'device') return fail(`separate.${k2}`, 'là key lạ')
					const e = checkString(`separate.${k2}`, v2)
					if (e) return { ok: false, error: e }
					o[k2] = v2
				}
				out.separate = o
				break
			}
			case 'transcribe': {
				const o: Record<string, unknown> = {}
				for (const [k2, v2] of Object.entries(v)) {
					let e: string | null = null
					if (k2 === 'pollIntervalMs') e = checkInteger('transcribe.pollIntervalMs', v2, 100)
					else if (k2 === 'timeoutMs') e = checkInteger('transcribe.timeoutMs', v2, 1000)
					else return fail(`transcribe.${k2}`, 'là key lạ (credentials/model thuộc asrProviders)')
					if (e) return { ok: false, error: e }
					o[k2] = v2
				}
				out.transcribe = o
				break
			}
			case 'llmProviders': {
				const o: Record<string, unknown> = {}
				for (const [k2, v2] of Object.entries(v)) {
					if (k2 === 'entries') {
						if (!Array.isArray(v2)) return fail('llmProviders.entries', 'phải là array')
						const entries: unknown[] = []
						for (const entry of v2) {
							if (!isPlainObject(entry)) return fail('llmProviders.entries[i]', 'phải là object')
							if (!Array.isArray(entry.models) || entry.models.length === 0 || !entry.models.every((m) => typeof m === 'string' && m.length > 0)) {
								return fail('llmProviders.entry.models', 'phải là array string không rỗng, ít nhất 1 model')
							}
							const e =
								checkString('llmProviders.entry.name', entry.name) ??
								checkString('llmProviders.entry.baseUrl', entry.baseUrl) ??
								checkString('llmProviders.entry.apiKey', entry.apiKey, 0) ??
								checkInteger('llmProviders.entry.concurrency', entry.concurrency, 1)
							if (e) return { ok: false, error: e }
							entries.push(entry)
						}
						o.entries = entries
					} else if (k2 === 'defaultName' || k2 === 'defaultModel') {
						if (v2 !== null && (typeof v2 !== 'string' || v2.length === 0)) {
							return fail(`llmProviders.${k2}`, 'phải là string không rỗng hoặc null')
						}
						o[k2] = v2
					} else return fail(`llmProviders.${k2}`, 'là key lạ')
				}
				out.llmProviders = o
				break
			}
			case 'asrProviders': {
				const o: Record<string, unknown> = {}
				for (const [k2, v2] of Object.entries(v)) {
					if (k2 === 'entries') {
						if (!Array.isArray(v2)) return fail('asrProviders.entries', 'phải là array')
						const entries: unknown[] = []
						for (const entry of v2) {
							if (!isPlainObject(entry)) return fail('asrProviders.entries[i]', 'phải là object')
							const e =
								checkString('asrProviders.entry.name', entry.name) ??
								// kind quyết adapter code — chỉ kinds đã có adapter được nhận
								(!['dashscope'].includes(entry.kind as string) ? fail('asrProviders.entry.kind', 'chưa có adapter (kinds hỗ trợ: dashscope)').error : null) ??
								checkString('asrProviders.entry.apiKey', entry.apiKey, 0) ??
								checkString('asrProviders.entry.model', entry.model)
							if (e) return { ok: false, error: e }
							if (entry.gateway !== undefined && (typeof entry.gateway !== 'string' || entry.gateway.length === 0)) {
								return fail('asrProviders.entry.gateway', 'phải là string không rỗng')
							}
							entries.push(entry)
						}
						o.entries = entries
					} else if (k2 === 'defaultName') {
						if (v2 !== null && (typeof v2 !== 'string' || v2.length === 0)) {
							return fail('asrProviders.defaultName', 'phải là string không rỗng hoặc null')
						}
						o.defaultName = v2
					} else return fail(`asrProviders.${k2}`, 'là key lạ')
				}
				out.asrProviders = o
				break
			}
			case 'voices': {
				const o: Record<string, unknown> = {}
				for (const [k2, v2] of Object.entries(v)) {
					if (k2 === 'entries') {
						if (!Array.isArray(v2)) return fail('voices.entries', 'phải là array')
						const entries: unknown[] = []
						for (const entry of v2) {
							if (!isPlainObject(entry)) return fail('voices.entries[i]', 'phải là object')
							const e = checkString('voices.entry.name', entry.name) ?? checkString('voices.entry.id', entry.id)
							if (e) return { ok: false, error: e }
							entries.push(entry)
						}
						o.entries = entries
					} else if (k2 === 'defaultVoice') {
						const e = checkString('voices.defaultVoice', v2)
						if (e) return { ok: false, error: e }
						o.defaultVoice = v2
					} else return fail(`voices.${k2}`, 'là key lạ')
				}
				out.voices = o
				break
			}
			case 'extractTerms': {
				const o: Record<string, unknown> = {}
				for (const [k2, v2] of Object.entries(v)) {
					let e: string | null = null
					if (k2 === 'tokenBudget') e = checkInteger('extractTerms.tokenBudget', v2, 1)
					else if (k2 === 'charsPerToken') e = checkNumber('extractTerms.charsPerToken', v2, 0.1)
					else return fail(`extractTerms.${k2}`, 'là key lạ')
					if (e) return { ok: false, error: e }
					o[k2] = v2
				}
				out.extractTerms = o
				break
			}
			case 'subtitles': {
				const o: Record<string, unknown> = {}
				for (const [k2, v2] of Object.entries(v)) {
					if (k2 === 'constraints') {
						if (!isPlainObject(v2)) return fail('subtitles.constraints', 'phải là object (map theo lang)')
						const constraints: Record<string, unknown> = {}
						for (const [lang, c] of Object.entries(v2)) {
							if (!isPlainObject(c)) return fail(`subtitles.constraints.${lang}`, 'phải là object')
							const merged: Record<string, unknown> = {}
							const numberKeys = [
								'maxCharsPerLine',
								'cps',
								'cpsFlagThreshold',
								'minCueDuration',
								'maxCueDuration',
								'extensionMin',
								'extensionMax'
							] as const
							for (const [ck, cv] of Object.entries(c)) {
								if (!(numberKeys as readonly string[]).includes(ck)) return fail(`subtitles.constraints.${lang}.${ck}`, 'là key lạ')
								const e = checkNumber(`subtitles.constraints.${lang}.${ck}`, cv, 0)
								if (e) return { ok: false, error: e }
								merged[ck] = cv
							}
							constraints[lang] = merged
						}
						o.constraints = constraints
					} else if (k2 === 'style') {
						if (!isPlainObject(v2)) return fail('subtitles.style', 'phải là object')
						const merged: Record<string, unknown> = {}
						for (const [sk, sv] of Object.entries(v2)) {
							if (sk === 'fontName' || sk === 'primaryColour' || sk === 'outlineColour') {
								const e = checkString(`subtitles.style.${sk}`, sv, 0)
								if (e) return { ok: false, error: e }
							} else if (sk === 'fontSize' || sk === 'outline' || sk === 'blur' || sk === 'marginH' || sk === 'marginV' || sk === 'backdropBlur') {
								const min = sk === 'fontSize' ? 1 : 0
								// backdropBlur cap 25 — sigma quá lớn là mờ nát khung hình
								const max = sk === 'backdropBlur' ? 25 : Number.POSITIVE_INFINITY
								const e = checkNumber(`subtitles.style.${sk}`, sv, min, max)
								if (e) return { ok: false, error: e }
							} else return fail(`subtitles.style.${sk}`, 'là key lạ')
							merged[sk] = sv
						}
						o.style = merged
					} else return fail(`subtitles.${k2}`, 'là key lạ')
				}
				out.subtitles = o
				break
			}
			case 'dubPlan': {
				const o: Record<string, unknown> = {}
				for (const [k2, v2] of Object.entries(v)) {
					let e: string | null = null
					if (k2 === 'minUnitDur') e = checkNumber('dubPlan.minUnitDur', v2, 0.1)
					else if (k2 === 'maxMergeGap') e = checkNumber('dubPlan.maxMergeGap', v2, 0)
					else if (k2 === 'cpsTTS') {
						if (!isPlainObject(v2)) return fail('dubPlan.cpsTTS', 'phải là object (map theo lang)')
						const map: Record<string, unknown> = {}
						for (const [lang, value] of Object.entries(v2)) {
							const le = checkNumber(`dubPlan.cpsTTS.${lang}`, value, 1)
							if (le) return { ok: false, error: le }
							map[lang] = value
						}
						o.cpsTTS = map
						continue
					} else return fail(`dubPlan.${k2}`, 'là key lạ')
					if (e) return { ok: false, error: e }
					o[k2] = v2
				}
				out.dubPlan = o
				break
			}
			case 'dubFit': {
				const o: Record<string, unknown> = {}
				const ranges: Record<string, [number, number]> = {
					absorbRatio: [0, 1],
					gapFloor: [0, Number.POSITIVE_INFINITY],
					speedTolerance: [0, Number.POSITIVE_INFINITY],
					maxSpeed: [1, Number.POSITIVE_INFINITY]
				}
				for (const [k2, v2] of Object.entries(v)) {
					const range = ranges[k2]
					if (!range) return fail(`dubFit.${k2}`, 'là key lạ')
					const e = checkNumber(`dubFit.${k2}`, v2, range[0], range[1])
					if (e) return { ok: false, error: e }
					o[k2] = v2
				}
				out.dubFit = o
				break
			}
			case 'mux': {
				const o: Record<string, unknown> = {}
				for (const [k2, v2] of Object.entries(v)) {
					if (k2 !== 'volumeVocal' && k2 !== 'backgroundVolume') return fail(`mux.${k2}`, 'là key lạ')
					const e = checkNumber(`mux.${k2}`, v2, 0)
					if (e) return { ok: false, error: e }
					o[k2] = v2
				}
				out.mux = o
				break
			}
			default:
				return fail(key, 'là key lạ (section không tồn tại)')
		}
	}
	return { ok: true, value: out }
}
