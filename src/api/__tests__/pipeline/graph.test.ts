import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { DEFAULT_GLOBAL_CONFIG, type GlobalConfig, type ProviderEntry, type ResolvedProjectConfig } from '@api/config/global-config'
import { DEPENDENCY_EDGES, STAGE_IDS, computeCacheKey, gatesRequiredFor, permitsSkip, stageOutputs } from '@api/pipeline/graph'

let tempDir: string
const pid = '22222222-2222-4222-8222-222222222222'

beforeEach(async () => {
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-graph-'))
	process.env.PROJECTS_DIR = tempDir
})

afterEach(async () => {
	delete process.env.PROJECTS_DIR
	await rm(tempDir, { recursive: true, force: true })
})

async function put(relPath: string, content: string): Promise<string> {
	const abs = path.join(tempDir, pid, relPath)
	await mkdir(path.dirname(abs), { recursive: true })
	await writeFile(abs, content)
	return abs
}

// Context cho computeCacheKey: global config (override từng section) + project
// config resolved (override từng field)
function ctx(
	globalOverrides: Partial<GlobalConfig> = {},
	projectOverrides: Partial<ResolvedProjectConfig> = {}
): { config: ResolvedProjectConfig; global: GlobalConfig } {
	return {
		config: {
			sourceLanguage: 'zh',
			targetLanguage: 'vi',
			providerName: null,
			provider: null,
			voice: 'default-voice',
			stylePrompt: null,
			outputs: { subtitles: true, dub: true },
			volumeVocal: 1.0,
			backgroundVolume: 0.25,
			...projectOverrides
		},
		global: { ...DEFAULT_GLOBAL_CONFIG, ...globalOverrides }
	}
}

const provider = (model: string, baseUrl: string): ProviderEntry => ({
	name: 'p',
	baseUrl,
	apiKey: 'k',
	model,
	concurrency: 1
})

describe('STAGE_IDS — 11 stage snake_case (pipeline-step-spec §1)', () => {
	test('đủ 11 stage đúng tên, đúng thứ tự topo', () => {
		expect(STAGE_IDS).toEqual([
			'demux',
			'separate',
			'transcribe',
			'extract_terms',
			'translate',
			'build_subtitles',
			'mux_sub',
			'dub_plan',
			'dub_tts',
			'dub_fit',
			'mux_dub'
		])
	})
})

describe('edges + gates + skip (spec §1)', () => {
	test('edges đủ đường chính + edge mux_sub → mux_dub có điều kiện outputs.subtitles', () => {
		const pairs = DEPENDENCY_EDGES.map((e) => `${e.from}->${e.to}`)
		expect(pairs).toContain('demux->separate')
		expect(pairs).toContain('separate->transcribe')
		expect(pairs).toContain('transcribe->extract_terms')
		expect(pairs).toContain('extract_terms->translate')
		expect(pairs).toContain('translate->build_subtitles')
		expect(pairs).toContain('build_subtitles->mux_sub')
		expect(pairs).toContain('build_subtitles->dub_plan')
		expect(pairs).toContain('dub_plan->dub_tts')
		expect(pairs).toContain('dub_tts->dub_fit')
		expect(pairs).toContain('dub_fit->mux_dub')
		const cond = DEPENDENCY_EDGES.find((e) => e.from === 'mux_sub' && e.to === 'mux_dub')
		expect(cond?.conditionalOn).toBe('outputs.subtitles')
	})

	test('gates phía trên đường đi: translate/build_subtitles cần termbase; fan-out cần cả subs', () => {
		expect(gatesRequiredFor('demux')).toEqual([])
		expect(gatesRequiredFor('extract_terms')).toEqual([])
		expect(gatesRequiredFor('translate')).toEqual(['termbase'])
		expect(gatesRequiredFor('build_subtitles')).toEqual(['termbase'])
		expect(gatesRequiredFor('mux_sub')).toEqual(['termbase', 'subs'])
		expect(gatesRequiredFor('dub_plan')).toEqual(['termbase', 'subs'])
		expect(gatesRequiredFor('dub_fit')).toEqual(['termbase', 'subs'])
		expect(gatesRequiredFor('mux_dub')).toEqual(['termbase', 'subs'])
	})

	test('skip theo outputs: mux_sub ← subtitles; dub chain + mux_dub ← dub', () => {
		expect(permitsSkip('mux_sub')).toBe('outputs.subtitles')
		expect(permitsSkip('dub_plan')).toBe('outputs.dub')
		expect(permitsSkip('dub_tts')).toBe('outputs.dub')
		expect(permitsSkip('dub_fit')).toBe('outputs.dub')
		expect(permitsSkip('mux_dub')).toBe('outputs.dub')
		expect(permitsSkip('demux')).toBeNull()
		expect(permitsSkip('translate')).toBeNull()
	})

	test('outputs per stage — done ⟺ đủ artifacts (pipeline-step-spec §1 layout)', () => {
		expect(stageOutputs('demux')).toEqual(['metadata.json', 'original.wav', 'muted.mp4'])
		expect(stageOutputs('separate')).toEqual(['vocal.wav', 'background.wav'])
		expect(stageOutputs('transcribe')).toEqual(['transcript.json'])
		// extract_terms done ⟺ đủ terms-candidates.json + theme.json (spec §4.4
		// revise — project cũ thiếu theme.json tự rơi khỏi done)
		expect(stageOutputs('extract_terms')).toEqual(['terms-candidates.json', 'theme.json'])
		expect(stageOutputs('translate')).toEqual(['translation.json'])
		expect(stageOutputs('build_subtitles')).toEqual(['subtitles.json', 'vi.srt'])
		expect(stageOutputs('mux_sub')).toEqual(['sub.mp4'])
		expect(stageOutputs('dub_plan')).toEqual(['dub/plan.json'])
		expect(stageOutputs('dub_tts')).toEqual(['dub/tts/manifest.json'])
		expect(stageOutputs('dub_fit')).toEqual(['dub/vocal-fitted.wav', 'dub/fit-report.json'])
		expect(stageOutputs('mux_dub')).toEqual(['dub.mp4'])
	})
})

describe('computeCacheKey — semantics: input đổi → key đổi; giữ nguyên → key giữ nguyên', () => {
	test('input vắng → key null (chưa thể done)', async () => {
		expect(await computeCacheKey(pid, 'demux', ctx())).toBeNull()
	})

	test('demux: key ổn định khi nội dung giữ nguyên (touch không đổi); nội dung đổi → key đổi', async () => {
		await put('input.mp4', 'video-v1')
		const k1 = await computeCacheKey(pid, 'demux', ctx())
		expect(k1).not.toBeNull()

		// touch — file nhỏ content-hash nên key giữ nguyên
		const later = new Date(Date.now() + 5000)
		await utimes(path.join(tempDir, pid, 'input.mp4'), later, later)
		expect(await computeCacheKey(pid, 'demux', ctx())).toBe(k1)

		// nội dung input đổi → key đổi
		await put('input.mp4', 'video-v2')
		expect(await computeCacheKey(pid, 'demux', ctx())).not.toBe(k1)
	})

	test('demux: đổi param config (maxDuration) → key đổi dù input giữ nguyên', async () => {
		await put('input.mp4', 'video')
		const a = await computeCacheKey(pid, 'demux', ctx({ demux: { maxDuration: 100 } }))
		const b = await computeCacheKey(pid, 'demux', ctx({ demux: { maxDuration: 200 } }))
		expect(a).not.toBe(b)
	})

	test('separate: đổi model/device → key đổi', async () => {
		await put('original.wav', 'wav')
		const base = await computeCacheKey(pid, 'separate', ctx({ separate: { model: 'htdemucs', device: 'auto' } }))
		const other = await computeCacheKey(pid, 'separate', ctx({ separate: { model: 'htdemucs_ft', device: 'cpu' } }))
		expect(base).not.toBe(other)
	})

	test('transcribe: key chứa vocal + model + sourceLanguage', async () => {
		await put('vocal.wav', 'voc')
		const base = await computeCacheKey(pid, 'transcribe', ctx({}, { sourceLanguage: 'zh' }))
		const lang = await computeCacheKey(pid, 'transcribe', ctx({}, { sourceLanguage: 'en' }))
		expect(base).not.toBe(lang)
	})

	test('translate: key chứa transcript + terms.version + LLM entry (baseUrl + model)', async () => {
		await put('transcript.json', '{"segments":[]}')
		await put('terms.json', '{"version":1,"entries":[]}')
		await put('theme.json', '{"text":"Thế giới võ hiệp"}') // Theme vào key (§4.5 revise)
		const ctxP = ctx({}, { provider: provider('m1', 'https://a/v1'), providerName: 'p' })
		const k1 = await computeCacheKey(pid, 'translate', ctxP)
		// version đổi → key đổi
		await put('terms.json', '{"version":2,"entries":[]}')
		const k2 = await computeCacheKey(pid, 'translate', ctxP)
		expect(k1).not.toBe(k2)
		// entry model đổi → key đổi (cùng version)
		const k3 = await computeCacheKey(pid, 'translate', ctx({}, { provider: provider('m2', 'https://a/v1'), providerName: 'p' }))
		expect(k2).not.toBe(k3)
		// baseUrl đổi → key đổi
		const k4 = await computeCacheKey(pid, 'translate', ctx({}, { provider: provider('m2', 'https://b/v1'), providerName: 'p' }))
		expect(k3).not.toBe(k4)
		// transcript đổi → key đổi
		await put('transcript.json', '{"segments":[1]}')
		const k5 = await computeCacheKey(pid, 'translate', ctx({}, { provider: provider('m2', 'https://b/v1'), providerName: 'p' }))
		expect(k4).not.toBe(k5)
	})

	// translate-quality 04 — Theme đổi → translation.json invalidate (§4.5 revise)
	test('translate: theme.json đổi → key đổi; thiếu/hỏng JSON → key null', async () => {
		await put('transcript.json', '{}')
		await put('terms.json', '{"version":1,"entries":[]}')
		await put('theme.json', '{"text":"Theme cũ"}')
		const k1 = await computeCacheKey(pid, 'translate', ctx())
		expect(k1).not.toBeNull()
		// nội dung Theme đổi → key đổi
		await put('theme.json', '{"text":"Theme mới — thể loại khác"}')
		expect(await computeCacheKey(pid, 'translate', ctx())).not.toBe(k1)
		// theme.json thiếu hẳn → key null (chưa thể done/ready)
		await rm(path.join(tempDir, pid, 'theme.json'))
		expect(await computeCacheKey(pid, 'translate', ctx())).toBeNull()
		// theme.json có mặt nhưng không parse được → key null (executor vẫn fail
		// rõ ở phase load cho case JSON parse được nhưng shape sai)
		await put('theme.json', 'không phải json')
		expect(await computeCacheKey(pid, 'translate', ctx())).toBeNull()
	})

	test('translate: terms.json thiếu version → coi version 0, key vẫn tính được', async () => {
		await put('transcript.json', '{}')
		await put('terms.json', '{"entries":[]}')
		await put('theme.json', '{"text":"t"}')
		expect(await computeCacheKey(pid, 'translate', ctx())).not.toBeNull()
	})

	test('extract_terms: key chứa extractTerms params + LLM entry', async () => {
		await put('transcript.json', '{}')
		const withProvider = ctx({}, { provider: provider('m1', 'https://a/v1'), providerName: 'p' })
		const a = await computeCacheKey(pid, 'extract_terms', ctx({ extractTerms: { tokenBudget: 8000, charsPerToken: 3.5 } }))
		const b = await computeCacheKey(pid, 'extract_terms', ctx({ extractTerms: { tokenBudget: 4000, charsPerToken: 3.5 } }))
		expect(a).not.toBe(b)
		expect(await computeCacheKey(pid, 'extract_terms', withProvider)).not.toBe(a)
	})

	test('build_subtitles: key chứa translation + stylePrompt + constraints(theo targetLanguage) + theme + entry', async () => {
		await put('translation.json', '{}')
		await put('theme.json', JSON.stringify({ text: 'võ hiệp cổ trang' }))
		const base = await computeCacheKey(pid, 'build_subtitles', ctx({}, { stylePrompt: 'formal' }))
		const otherStyle = await computeCacheKey(pid, 'build_subtitles', ctx({}, { stylePrompt: 'casual' }))
		expect(base).not.toBe(otherStyle)
		// constraint của targetLanguage rơi vào key (override cps vi)
		const gOverride: GlobalConfig = structuredClone(DEFAULT_GLOBAL_CONFIG)
		gOverride.subtitles.constraints.vi = { ...gOverride.subtitles.constraints.vi, cps: 20 }
		const otherConstraint = await computeCacheKey(pid, 'build_subtitles', { config: ctx().config, global: gOverride })
		expect(base).not.toBe(otherConstraint)
		// Theme đổi → key đổi (translate-quality 05 — §4.6 revise, textFinal re-polish)
		await put('theme.json', JSON.stringify({ text: 'tình cảm học đường' }))
		expect(await computeCacheKey(pid, 'build_subtitles', ctx({}, { stylePrompt: 'formal' }))).not.toBe(base)
		// theme.json thiếu → key null (stage không thể done — Theme bắt buộc mọi polish call)
		await rm(path.join(tempDir, pid, 'theme.json'), { force: true })
		expect(await computeCacheKey(pid, 'build_subtitles', ctx({}, { stylePrompt: 'formal' }))).toBeNull()
	})

	test('mux_sub: key chứa muted.mp4 + vi.srt + style', async () => {
		await put('muted.mp4', 'm')
		await put('vi.srt', 's')
		const base = await computeCacheKey(pid, 'mux_sub', ctx())
		await put('vi.srt', 's2')
		expect(await computeCacheKey(pid, 'mux_sub', ctx())).not.toBe(base)
		const style: GlobalConfig = structuredClone(DEFAULT_GLOBAL_CONFIG)
		style.subtitles.style = { ...style.subtitles.style, fontSize: 30 }
		expect(await computeCacheKey(pid, 'mux_sub', { config: ctx().config, global: style })).not.toBe(base)
	})

	test('dub chain keys: dub_plan ← subtitles + dubPlan; dub_tts ← plan + voice; dub_fit ← manifest + plan + dubFit', async () => {
		await put('subtitles.json', 'subs')
		const planA = await computeCacheKey(pid, 'dub_plan', ctx({ dubPlan: { minUnitDur: 1.0, maxMergeGap: 0.8, cpsTTS: { vi: 13 } } }))
		await put('subtitles.json', 'subs2')
		const planB = await computeCacheKey(pid, 'dub_plan', ctx({ dubPlan: { minUnitDur: 1.0, maxMergeGap: 0.8, cpsTTS: { vi: 13 } } }))
		expect(planA).not.toBe(planB)
		const planC = await computeCacheKey(pid, 'dub_plan', ctx({ dubPlan: { minUnitDur: 1.2, maxMergeGap: 0.8, cpsTTS: { vi: 13 } } }))
		expect(planB).not.toBe(planC)
		// cpsTTS nằm trong key (§7 "dubPlan config" — estDur/flags phụ thuộc)
		const planD = await computeCacheKey(pid, 'dub_plan', ctx({ dubPlan: { minUnitDur: 1.2, maxMergeGap: 0.8, cpsTTS: { vi: 12 } } }))
		expect(planC).not.toBe(planD)

		await put('dub/plan.json', 'plan')
		const ttsA = await computeCacheKey(pid, 'dub_tts', ctx({}, { voice: 'v1' }))
		const ttsB = await computeCacheKey(pid, 'dub_tts', ctx({}, { voice: 'v2' }))
		expect(ttsA).not.toBe(ttsB)

		await put('dub/tts/manifest.json', 'manifest')
		const fitA = await computeCacheKey(pid, 'dub_fit', ctx({ dubFit: { absorbRatio: 0.6, gapFloor: 1.2, speedTolerance: 0.2, maxSpeed: 1.4 } }))
		const fitB = await computeCacheKey(pid, 'dub_fit', ctx({ dubFit: { absorbRatio: 0.6, gapFloor: 1.2, speedTolerance: 0.2, maxSpeed: 1.5 } }))
		expect(fitA).not.toBe(fitB)
	})

	test('mux_dub: video nguồn theo outputs.subtitles; vi.srt + style chỉ nằm trong key khi tự burn', async () => {
		await put('sub.mp4', 'subvideo')
		await put('muted.mp4', 'mutedvideo')
		await put('dub/vocal-fitted.wav', 'fitted')
		await put('background.wav', 'bg')
		await put('vi.srt', 'srt') // sidecar luôn sinh trong build_subtitles

		const withSub = ctx({}, { outputs: { subtitles: true, dub: true } })
		const withoutSub = ctx({}, { outputs: { subtitles: false, dub: true } })

		const kSub = await computeCacheKey(pid, 'mux_dub', withSub)
		const kNoSub = await computeCacheKey(pid, 'mux_dub', withoutSub)
		// nguồn video khác nhau (sub.mp4 vs muted.mp4) → key khác
		expect(kSub).not.toBe(kNoSub)

		// style đổi: tự burn (outputs.subtitles tắt) → key đổi; copy từ sub.mp4 → key giữ
		const styleChanged: GlobalConfig = structuredClone(DEFAULT_GLOBAL_CONFIG)
		styleChanged.subtitles.style = { ...styleChanged.subtitles.style, fontSize: 40 }
		expect(await computeCacheKey(pid, 'mux_dub', { config: withoutSub.config, global: styleChanged })).not.toBe(kNoSub)
		expect(await computeCacheKey(pid, 'mux_dub', { config: withSub.config, global: styleChanged })).toBe(kSub)

		// vi.srt đổi nội dung: bật subtitles (burn đã nằm trong sub.mp4, mux_dub
		// copy video) → key GIỮ (srt không ảnh hưởng output — §7); tắt (tự burn)
		// → key đổi
		await put('vi.srt', 'srt-edited')
		expect(await computeCacheKey(pid, 'mux_dub', withSub)).toBe(kSub)
		expect(await computeCacheKey(pid, 'mux_dub', withoutSub)).not.toBe(kNoSub)

		// vi.srt vắng hoàn toàn: bật subtitles → key vẫn tính được (mux_dub không
		// đọc srt trong combo này); tắt → null (thiếu input burn)
		await rm(path.join(tempDir, pid, 'vi.srt'))
		expect(await computeCacheKey(pid, 'mux_dub', withSub)).not.toBeNull()
		expect(await computeCacheKey(pid, 'mux_dub', withoutSub)).toBeNull()
	})

	test('mux_dub: đổi volumeVocal/backgroundVolume → key đổi', async () => {
		await put('sub.mp4', 'sv')
		await put('dub/vocal-fitted.wav', 'f')
		await put('background.wav', 'bg')
		await put('vi.srt', 'srt')
		const a = await computeCacheKey(pid, 'mux_dub', ctx({}, { volumeVocal: 1.0, backgroundVolume: 0.25 }))
		const b = await computeCacheKey(pid, 'mux_dub', ctx({}, { volumeVocal: 1.0, backgroundVolume: 0.5 }))
		expect(a).not.toBe(b)
	})
})
