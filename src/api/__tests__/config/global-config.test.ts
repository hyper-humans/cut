import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { db } from '../../../db'
import { appConfig, type Project } from '../../../db/schema'
import {
	DEFAULT_GLOBAL_CONFIG,
	cpsTTSFor,
	deepMergeConfig,
	getGlobalConfig,
	resolveAsrProvider,
	resolveProjectConfig,
	saveGlobalConfig,
	subtitleConstraintsFor
} from '@api/config/global-config'

// Test đụng bảng app_config singleton (DB dev dùng chung) — save & restore row
// cũ theo quy tắc ticket: chỉ dọn đúng thứ mình tạo.
let priorRow: { id: number; data: Record<string, unknown>; updatedAt: Date } | null = null

beforeEach(async () => {
	const [row] = await db.select().from(appConfig).where(eq(appConfig.id, 1))
	priorRow = row ?? null
	if (row) await db.delete(appConfig).where(eq(appConfig.id, 1))
})

afterEach(async () => {
	await db.delete(appConfig).where(eq(appConfig.id, 1))
	if (priorRow) {
		await db.insert(appConfig).values({ id: priorRow.id, data: priorRow.data, updatedAt: priorRow.updatedAt })
		priorRow = null
	}
})

describe('getGlobalConfig', () => {
	test('row chưa tồn tại → trả nguyên defaults', async () => {
		const cfg = await getGlobalConfig()
		expect(cfg).toEqual(DEFAULT_GLOBAL_CONFIG)
	})

	test('đủ 17 keys theo bảng spec pipeline-step-spec §3 (shape reshape: asrProviders + voices)', async () => {
		const cfg = await getGlobalConfig()
		expect(cfg.demux.maxDuration).toBe(14400)
		expect(cfg.separate.model).toBe('htdemucs')
		expect(cfg.separate.device).toBe('auto')
		// Credentials/model ASR chuyển vào asrProviders.entries (seed DashScope
		// key rỗng — fresh install chỉ cần nhập key qua Settings)
		expect(cfg.transcribe).toEqual({ pollIntervalMs: 3000, timeoutMs: 7200000 })
		expect(cfg.asrProviders.entries).toHaveLength(1)
		expect(cfg.asrProviders.defaultName).toBe('DashScope')
		expect(cfg.asrProviders.entries[0]?.kind).toBe('dashscope')
		expect(cfg.asrProviders.entries[0]?.apiKey).toBe('')
		expect(cfg.asrProviders.entries[0]?.model).toBe('qwen-audio-3.1-asr-flash-filetrans')
		expect(cfg.llmProviders.entries).toEqual([])
		expect(cfg.llmProviders.defaultName).toBeNull()
		expect(cfg.llmProviders.defaultModel).toBeNull()
		expect(cfg.voices.defaultVoice).toBe('hub:doanhdoanh-vietnamese-vi-nmh19xx')
		expect(cfg.voices.entries).toEqual([
			{ name: 'Doanh Doanh (vi)', id: 'hub:doanhdoanh-vietnamese-vi-nmh19xx' }
		])
		expect(cfg.extractTerms.tokenBudget).toBe(8000)
		expect(cfg.extractTerms.charsPerToken).toBe(3.5)
		expect(cfg.subtitles.constraints.vi.maxCharsPerLine).toBe(64)
		expect(cfg.subtitles.constraints.vi.cps).toBe(20) // pivot quality-first 07b — budget = ngưỡng flag
		expect(cfg.subtitles.constraints.vi.cpsFlagThreshold).toBe(20)
		expect(cfg.subtitles.constraints.vi.minCueDuration).toBe(0.833)
		expect(cfg.subtitles.style.fontSize).toBe(17)
		expect(cfg.subtitles.style.marginV).toBe(4)
		expect(cfg.dubPlan.minUnitDur).toBe(1.0)
		expect(cfg.dubPlan.maxMergeGap).toBe(0.8)
		expect(cfg.dubPlan.cpsTTS.vi).toBe(13)
		expect(cfg.dubFit.chunkGap).toBe(1.5) // dub-rhythm 02 — creator tolerance boundary
		expect(cfg.dubFit.speedTolerance).toBe(0.2)
		expect(cfg.dubFit.acceptSpeed).toBe(1.2) // creator accept — band chất lượng
		expect(cfg.dubFit.maxSpeed).toBe(1.4)
			expect(cfg.mux.volumeVocal).toBe(1.0)
			expect(cfg.mux.backgroundVolume).toBe(0.35) // dub-sync: 0.5 để SFX lớn đè giọng (SNR < 0dB); 0.35 duck sâu ~9dB vùng nói
	})

	test('legacy normalize: row shape cũ (entry.model, transcribe.model/apiKey, tts.defaultVoice) → shape mới lúc đọc', async () => {
		await db.insert(appConfig).values({
			id: 1,
			data: {
				transcribe: { model: 'legacy-asr-model', apiKey: 'sk-legacy', pollIntervalMs: 5000 },
				llmProviders: {
					entries: [{ name: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'k1', model: 'gpt-4o', concurrency: 2 }],
					defaultName: 'openai'
				},
				tts: { defaultVoice: 'hub:legacy-voice' }
			}
		})
		const cfg = await getGlobalConfig()
		// transcribe keys legacy strip — còn poll runtime
		expect(cfg.transcribe).toEqual({ pollIntervalMs: 5000, timeoutMs: 7200000 })
		// transcribe.apiKey/model → entry asrProviders DashScope
		expect(cfg.asrProviders.entries).toEqual([
			{ name: 'DashScope', kind: 'dashscope', apiKey: 'sk-legacy', model: 'legacy-asr-model' }
		])
		expect(cfg.asrProviders.defaultName).toBe('DashScope')
		// entry LLM model (string) → models [model]
		expect(cfg.llmProviders.entries[0]?.models).toEqual(['gpt-4o'])
		// 'model' key legacy không còn trên entry
		expect('model' in (cfg.llmProviders.entries[0] ?? {})).toBe(false)
		// tts → voices
		expect(cfg.voices.defaultVoice).toBe('hub:legacy-voice')
		expect(cfg.voices.entries).toEqual([{ name: 'hub:legacy-voice', id: 'hub:legacy-voice' }])
		expect('tts' in cfg).toBe(false)
	})

	test('row tồn tại nhưng thiếu key → merge với defaults (thiếu key → default)', async () => {
		await db.insert(appConfig).values({ id: 1, data: { demux: { maxDuration: 60 } } })
		const cfg = await getGlobalConfig()
		expect(cfg.demux.maxDuration).toBe(60) // override thắng
		expect(cfg.separate.model).toBe('htdemucs') // thiếu → default
		expect(cfg.subtitles.constraints.vi.cps).toBe(20)
	})

	test('getGlobalConfig không cache in-memory: save xong đọc lại thấy ngay', async () => {
		await saveGlobalConfig({ separate: { model: 'custom-model' } })
		const cfg = await getGlobalConfig()
		expect(cfg.separate.model).toBe('custom-model')
	})
})

describe('deepMergeConfig', () => {
	test('object lồng nhau merge từng nhánh, scalar thay thế', () => {
		const merged = deepMergeConfig(
			{ a: { b: 1, c: 2 }, d: 3 },
			{ a: { b: 9 }, d: 4 }
		)
		expect(merged).toEqual({ a: { b: 9, c: 2 }, d: 4 })
	})

	test('array thay toàn bộ (không merge phần tử)', () => {
		const merged = deepMergeConfig({ list: [1, 2, 3] }, { list: [9] })
		expect(merged).toEqual({ list: [9] })
	})

	test('null ghi đè giá trị cũ', () => {
		const merged = deepMergeConfig<unknown>({ x: 'old' }, { x: null })
		expect(merged).toEqual({ x: null })
	})

	test('không mutate input', () => {
		const base = { a: { b: 1 } }
		deepMergeConfig(base, { a: { b: 2 } })
		expect(base.a.b).toBe(1)
	})
})

describe('saveGlobalConfig', () => {
	test('partial → deep-merge vào data hiện có + upsert singleton', async () => {
		await saveGlobalConfig({ demux: { maxDuration: 100 } })
		await saveGlobalConfig({ demux: { maxDuration: 200 }, mux: { volumeVocal: 0.5 } })

		const cfg = await getGlobalConfig()
		expect(cfg.demux.maxDuration).toBe(200) // lần sau đè lần trước
		expect(cfg.mux.volumeVocal).toBe(0.5) // merge cross-section giữ nhau
		expect(cfg.mux.backgroundVolume).toBe(0.35) // key không đụng → default (dub-sync)

		// Chỉ đúng 1 row singleton trong DB
		const rows = await db.select().from(appConfig)
		expect(rows).toHaveLength(1)
		expect(rows[0].id).toBe(1)
	})
})

describe('lookup theo ngôn ngữ (fallback vi)', () => {
	test('subtitleConstraintsFor: lang thiếu → fallback vi; lang có → dùng của nó', () => {
		const cfg = {
			...DEFAULT_GLOBAL_CONFIG,
			subtitles: {
				...DEFAULT_GLOBAL_CONFIG.subtitles,
				constraints: {
					...DEFAULT_GLOBAL_CONFIG.subtitles.constraints,
					en: { ...DEFAULT_GLOBAL_CONFIG.subtitles.constraints.vi, cps: 22 }
				}
			}
		}
		expect(subtitleConstraintsFor(cfg, 'en').cps).toBe(22)
		expect(subtitleConstraintsFor(cfg, 'ja').cps).toBe(20) // fallback vi (không phải của en)
	})

	test('cpsTTSFor: lang thiếu → fallback vi', () => {
		const cfg = {
			...DEFAULT_GLOBAL_CONFIG,
			dubPlan: { ...DEFAULT_GLOBAL_CONFIG.dubPlan, cpsTTS: { vi: 13, th: 11 } }
		}
		expect(cpsTTSFor(cfg, 'th')).toBe(11)
		expect(cpsTTSFor(cfg, 'ko')).toBe(13)
	})
})

describe('resolveProjectConfig — ticket 05: CHỈ project row, credentials từ global', () => {
	const row = (config: Project['config']): Pick<Project, 'config'> => ({ config })

	test('config null (row legacy) → CODE defaults — KHÔNG merge global lúc đọc', async () => {
		// Global có custom values — resolve project field KHÔNG được nhìn thấy
		// (đổi global sau tạo không được đụng project đã tồn tại — ticket 05).
		// global param chỉ còn một nhiệm vụ: provider credentials.
		await saveGlobalConfig({
			voices: { defaultVoice: 'hub:global-voice' },
			mux: { volumeVocal: 2.0, backgroundVolume: 0.5 },
			separate: { model: 'from-global' },
			subtitles: { style: { fontSize: 99 } }
		})
		const global = await getGlobalConfig()
		const resolved = resolveProjectConfig(global, row(null))
		expect(resolved.sourceLanguage).toBe('zh')
		expect(resolved.targetLanguage).toBe('vi')
		expect(resolved.providerName).toBeNull()
		expect(resolved.modelName).toBeNull()
		expect(resolved.provider).toBeNull()
		expect(resolved.asrProviderName).toBe('DashScope') // default ASR seeded
		expect(resolved.voice).toBe(DEFAULT_GLOBAL_CONFIG.voices.defaultVoice) // KHÔNG 'hub:global-voice'
		expect(resolved.stylePrompt).toBeNull()
		expect(resolved.outputs).toEqual({ subtitles: true, dub: true })
		expect(resolved.volumeVocal).toBe(1.0) // KHÔNG 2.0 từ global
		expect(resolved.backgroundVolume).toBe(0.35) // KHÔNG 0.5 từ global (dub-sync)
		expect(resolved.separate.model).toBe('htdemucs') // KHÔNG 'from-global'
		expect(resolved.subtitles.style.fontSize).toBe(17) // KHÔNG 99
	})

	test('config null → sections resolve đủ theo defaults (worked example)', async () => {
		const global = await getGlobalConfig()
		const resolved = resolveProjectConfig(global, row(null))
		expect(resolved.demux).toEqual({ maxDuration: 14400 })
		expect(resolved.separate).toEqual({ model: 'htdemucs', device: 'auto' })
		// transcribe resolve KHÔNG BAO GIỜ mang apiKey/model — ASR entry tra từ
		// global asrProviders lúc stage chạy
		expect(resolved.transcribe).toEqual({ pollIntervalMs: 3000, timeoutMs: 7200000 })
		expect('apiKey' in resolved.transcribe).toBe(false)
		expect('model' in resolved.transcribe).toBe(false)
		expect(resolved.extractTerms).toEqual({ tokenBudget: 8000, charsPerToken: 3.5 })
		expect(resolved.subtitles.constraints.vi).toEqual(DEFAULT_GLOBAL_CONFIG.subtitles.constraints.vi)
		expect(resolved.subtitles.style).toEqual(DEFAULT_GLOBAL_CONFIG.subtitles.style)
		expect(resolved.dubPlan).toEqual({ minUnitDur: 1.0, maxMergeGap: 0.8, cpsTTS: { vi: 13 } })
		expect(resolved.dubFit).toEqual({ chunkGap: 1.5, speedTolerance: 0.2, acceptSpeed: 1.2, maxSpeed: 1.4 })
	})

	test('row LEGACY dubFit shape cũ (absorbRatio/gapFloor) → keys mới từ defaults (keys cũ ride-along, consumers bỏ qua — dub-rhythm 02)', () => {
		const legacyDubFit = { absorbRatio: 0.6, gapFloor: 1.2, speedTolerance: 0.2, maxSpeed: 1.4 } as unknown as NonNullable<
			Project['config']
		>['dubFit']
		const resolved = resolveProjectConfig(DEFAULT_GLOBAL_CONFIG, row({ dubFit: legacyDubFit }))
		// deepMergeConfig spread — keys cũ còn trong object nhưng không consumer nào đọc
		expect(resolved.dubFit.chunkGap).toBe(1.5)
		expect(resolved.dubFit.speedTolerance).toBe(0.2)
		expect(resolved.dubFit.acceptSpeed).toBe(1.2)
		expect(resolved.dubFit.maxSpeed).toBe(1.4)
	})

	test('row legacy thiếu 1 section → section đó CODE defaults; section có rồi → project thắng', async () => {
		const global = await getGlobalConfig()
		const resolved = resolveProjectConfig(
			global,
			row({ demux: { maxDuration: 600 }, separate: { model: 'proj-model' }, transcribe: { pollIntervalMs: 9000 } })
		)
		expect(resolved.demux).toEqual({ maxDuration: 600 }) // project override
		expect(resolved.separate.model).toBe('proj-model')
		expect(resolved.separate.device).toBe('auto') // sub-key thiếu → default
		expect(resolved.transcribe.pollIntervalMs).toBe(9000)
		expect(resolved.transcribe.timeoutMs).toBe(7200000) // sub-key thiếu → default
	})

	test('từng field nullable override đúng — field khác vẫn default', async () => {
		const global = await getGlobalConfig()
		const resolved = resolveProjectConfig(global, row({ targetLanguage: 'en', voice: 'custom-voice' }))
		expect(resolved.targetLanguage).toBe('en')
		expect(resolved.voice).toBe('custom-voice')
		expect(resolved.sourceLanguage).toBe('zh') // không đụng → default
		expect(resolved.volumeVocal).toBe(1.0)
	})

	test('outputs chỉ set 1 checkbox — checkbox kia vẫn default true', async () => {
		const global = await getGlobalConfig()
		const resolved = resolveProjectConfig(global, row({ outputs: { dub: false } }))
		expect(resolved.outputs).toEqual({ subtitles: true, dub: false })
	})

	test('volume/voice project thiếu hoặc null → CODE default, dù global đang custom', async () => {
		await saveGlobalConfig({ mux: { volumeVocal: 2.0 }, voices: { defaultVoice: 'hub:global-voice' } })
		const global = await getGlobalConfig()
		const overridden = resolveProjectConfig(global, row({ backgroundVolume: 0.1, voice: null }))
		expect(overridden.volumeVocal).toBe(1.0) // project thiếu → CODE default (ticket 05)
		expect(overridden.backgroundVolume).toBe(0.1) // project override
		expect(overridden.voice).toBe(DEFAULT_GLOBAL_CONFIG.voices.defaultVoice) // KHÔNG 'hub:global-voice'
	})

	test('providerName trỏ entry tồn tại → provider entry đó; null → default entry (credentials giữ global)', async () => {
		await saveGlobalConfig({
			llmProviders: {
				entries: [
					{ name: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'k1', models: ['gpt-4o', 'gpt-4o-mini'], concurrency: 2 },
					{ name: 'gemini', baseUrl: 'https://x/v1', apiKey: 'k2', models: ['gemini'], concurrency: 4 }
				],
				defaultName: 'openai',
				defaultModel: 'gpt-4o-mini'
			}
		})
		const global = await getGlobalConfig()
		// project chọn gemini → entry gemini
		const byName = resolveProjectConfig(global, row({ providerName: 'gemini' }))
		expect(byName.provider?.name).toBe('gemini')
		expect(byName.provider?.baseUrl).toBe('https://x/v1')
		// modelName null → defaultModel 'gpt-4o-mini' KHÔNG áp cho entry gemini
		// (không nằm trong models của nó) → models[0] 'gemini'
		expect(byName.provider?.model).toBe('gemini')
		// modelName tường minh ∈ entry.models → dùng nó
		const withModel = resolveProjectConfig(global, row({ providerName: 'openai', modelName: 'gpt-4o' }))
		expect(withModel.provider?.model).toBe('gpt-4o')
		// modelName null → defaultModel của global (nằm trong models của entry)
		const defaultModel = resolveProjectConfig(global, row(null))
		expect(defaultModel.provider?.model).toBe('gpt-4o-mini')
		expect(defaultModel.modelName).toBe('gpt-4o-mini')
		// modelName null + defaultModel không thuộc entry → models[0]
		const fallbackFirst = resolveProjectConfig(global, row({ providerName: 'gemini', modelName: null }))
		expect(fallbackFirst.provider?.model).toBe('gemini')
		// không chọn provider (null) → default entry openai (key resolution giữ nguyên hành vi)
		const byDefault = resolveProjectConfig(global, row(null))
		expect(byDefault.provider?.name).toBe('openai')
		expect(byDefault.providerName).toBe('openai')
	})

	test('modelName lạ / entry thiếu models → throw strict, null lenient (same pattern providerName)', async () => {
		await saveGlobalConfig({
			llmProviders: {
				entries: [
					{ name: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'k1', models: ['gpt-4o'], concurrency: 2 }
				],
				defaultName: 'openai'
			}
		})
		const global = await getGlobalConfig()
		// modelName không ∈ models → strict throw tường minh
		expect(() => resolveProjectConfig(global, row({ modelName: 'nope-model' }))).toThrow(/nope-model/)
		// entry không có models nào → throw 'không có models nào'
		await saveGlobalConfig({
			llmProviders: {
				entries: [{ name: 'empty', baseUrl: 'https://x/v1', apiKey: 'k', models: [], concurrency: 1 }]
			}
		})
		const refreshed = await getGlobalConfig()
		expect(() => resolveProjectConfig(refreshed, row({ providerName: 'empty' }))).toThrow(/models/)
		// lenient (evaluate pass): modelName lạ → provider null, không văng
		const lenient = resolveProjectConfig(global, row({ modelName: 'nope-model' }), { lenientProvider: true })
		expect(lenient.provider).toBeNull()
	})

	test('asrProviderName trỏ entry tồn tại → resolveAsrProvider entry đó; null → default; lạ → throw', async () => {
		await saveGlobalConfig({
			asrProviders: {
				entries: [
					{ name: 'DashScope', kind: 'dashscope', apiKey: 'k1', model: 'm1' },
					{ name: 'DashScope-CN', kind: 'dashscope', apiKey: 'k2', model: 'm2', gateway: 'https://dashscope.aliyuncs.com' }
				],
				defaultName: 'DashScope'
			}
		})
		const global = await getGlobalConfig()
		// resolveProjectConfig chỉ mang tên — credentials global-only
		const byName = resolveProjectConfig(global, row({ asrProviderName: 'DashScope-CN' }))
		expect(byName.asrProviderName).toBe('DashScope-CN')
		const byDefault = resolveProjectConfig(global, row(null))
		expect(byDefault.asrProviderName).toBe('DashScope')
		// resolve trực tiếp: named → entry (gateway override giữ nguyên)
		const entry = resolveAsrProvider(global, 'DashScope-CN')
		expect(entry?.kind).toBe('dashscope')
		expect(entry?.gateway).toBe('https://dashscope.aliyuncs.com')
		// null → default entry
		expect(resolveAsrProvider(global, null)?.name).toBe('DashScope')
		// tên lạ → throw tường minh (stage surface thành error file)
		expect(() => resolveAsrProvider(global, 'nope')).toThrow(/nope/)
		// không có gì → null
		expect(resolveAsrProvider({ ...global, asrProviders: { entries: [], defaultName: null } }, null)).toBeNull()
	})
})
