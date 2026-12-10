import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { db } from '../../../db'
import { appConfig, type Project } from '../../../db/schema'
import {
	DEFAULT_GLOBAL_CONFIG,
	cpsTTSFor,
	deepMergeConfig,
	getGlobalConfig,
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

	test('đủ 17 keys theo bảng spec pipeline-step-spec §3', async () => {
		const cfg = await getGlobalConfig()
		expect(cfg.demux.maxDuration).toBe(14400)
		expect(cfg.separate.model).toBe('htdemucs')
		expect(cfg.separate.device).toBe('auto')
		expect(cfg.transcribe.model).toBe('qwen-audio-3.1-asr-flash-filetrans')
		expect(cfg.transcribe.pollIntervalMs).toBe(3000)
		expect(cfg.transcribe.timeoutMs).toBe(7200000)
		expect(cfg.llmProviders.entries).toEqual([])
		expect(cfg.llmProviders.defaultName).toBeNull()
		expect(cfg.extractTerms.tokenBudget).toBe(8000)
		expect(cfg.extractTerms.charsPerToken).toBe(3.5)
		expect(cfg.subtitles.constraints.vi.maxCharsPerLine).toBe(42)
		expect(cfg.subtitles.constraints.vi.cps).toBe(17)
		expect(cfg.subtitles.style.fontSize).toBe(24)
		expect(cfg.dubPlan.minUnitDur).toBe(1.0)
		expect(cfg.dubPlan.maxMergeGap).toBe(0.8)
		expect(cfg.dubPlan.cpsTTS.vi).toBe(13)
		expect(cfg.dubFit.absorbRatio).toBe(0.6)
		expect(cfg.dubFit.gapFloor).toBe(1.2)
		expect(cfg.dubFit.speedTolerance).toBe(0.2)
		expect(cfg.dubFit.maxSpeed).toBe(1.4)
		expect(cfg.tts.defaultVoice).toBe('hub:doanhdoanh-vietnamese-vi-nmh19xx')
		expect(cfg.mux.volumeVocal).toBe(1.0)
		expect(cfg.mux.backgroundVolume).toBe(0.25)
	})

	test('row tồn tại nhưng thiếu key → merge với defaults (thiếu key → default)', async () => {
		await db.insert(appConfig).values({ id: 1, data: { demux: { maxDuration: 60 } } })
		const cfg = await getGlobalConfig()
		expect(cfg.demux.maxDuration).toBe(60) // override thắng
		expect(cfg.separate.model).toBe('htdemucs') // thiếu → default
		expect(cfg.subtitles.constraints.vi.cps).toBe(17)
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
		expect(cfg.mux.backgroundVolume).toBe(0.25) // key không đụng → default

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
					en: { ...DEFAULT_GLOBAL_CONFIG.subtitles.constraints.vi, cps: 20 }
				}
			}
		}
		expect(subtitleConstraintsFor(cfg, 'en').cps).toBe(20)
		expect(subtitleConstraintsFor(cfg, 'ja').cps).toBe(17) // fallback vi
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

describe('resolveProjectConfig', () => {
	const row = (config: Project['config']): Pick<Project, 'config'> => ({ config })

	test('config null → toàn bộ default global', async () => {
		const global = await getGlobalConfig()
		const resolved = resolveProjectConfig(global, row(null))
		expect(resolved.sourceLanguage).toBe('zh')
		expect(resolved.targetLanguage).toBe('vi')
		expect(resolved.providerName).toBeNull()
		expect(resolved.provider).toBeNull()
		expect(resolved.voice).toBe(DEFAULT_GLOBAL_CONFIG.tts.defaultVoice)
		expect(resolved.stylePrompt).toBeNull()
		expect(resolved.outputs).toEqual({ subtitles: true, dub: true })
		expect(resolved.volumeVocal).toBe(1.0)
		expect(resolved.backgroundVolume).toBe(0.25)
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

	test('volumes override từ project đè global', async () => {
		await saveGlobalConfig({ mux: { volumeVocal: 2.0, backgroundVolume: 0.5 } })
		const global = await getGlobalConfig()
		const def = resolveProjectConfig(global, row(null))
		expect(def.volumeVocal).toBe(2.0)
		const overridden = resolveProjectConfig(global, row({ backgroundVolume: 0.1 }))
		expect(overridden.volumeVocal).toBe(2.0) // global
		expect(overridden.backgroundVolume).toBe(0.1) // project
	})

	test('providerName trỏ entry tồn tại → provider entry đó; null → default entry', async () => {
		await saveGlobalConfig({
			llmProviders: {
				entries: [
					{ name: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'k1', model: 'gpt-4o', concurrency: 2 },
					{ name: 'gemini', baseUrl: 'https://x/v1', apiKey: 'k2', model: 'gemini', concurrency: 4 }
				],
				defaultName: 'openai'
			}
		})
		const global = await getGlobalConfig()
		// project chọn gemini → entry gemini
		const byName = resolveProjectConfig(global, row({ providerName: 'gemini' }))
		expect(byName.provider?.name).toBe('gemini')
		expect(byName.provider?.baseUrl).toBe('https://x/v1')
		// không chọn (null) → default entry openai (đúng spec)
		const byDefault = resolveProjectConfig(global, row(null))
		expect(byDefault.provider?.name).toBe('openai')
		expect(byDefault.providerName).toBe('openai')
	})

	test('providerName lạ → throw lỗi cấu hình tường minh, KHÔNG fallback default (strict)', async () => {
		await saveGlobalConfig({
			llmProviders: {
				entries: [{ name: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'k1', model: 'gpt-4o', concurrency: 2 }],
				defaultName: 'openai'
			}
		})
		const global = await getGlobalConfig()
		// strict (mặc định): tên lạ throw — cache key LLM không được đổi âm thầm
		expect(() => resolveProjectConfig(global, row({ providerName: 'nope' }))).toThrow(/nope/)
		// lenient (evaluate pass — engine): tên lạ → provider null, KHÔNG dịch
		// bằng default; providerName giữ nguyên để error file nêu rõ
		const lenient = resolveProjectConfig(global, row({ providerName: 'nope' }), { lenientProvider: true })
		expect(lenient.provider).toBeNull()
		expect(lenient.providerName).toBe('nope')
		// lenient với providerName null vẫn default entry (đúng spec)
		const lenientNull = resolveProjectConfig(global, row(null), { lenientProvider: true })
		expect(lenientNull.provider?.name).toBe('openai')
	})

	test('voice project null (explicit) → vẫn default global', async () => {
		const global = await getGlobalConfig()
		const resolved = resolveProjectConfig(global, row({ voice: null }))
		expect(resolved.voice).toBe(DEFAULT_GLOBAL_CONFIG.tts.defaultVoice)
	})
})
