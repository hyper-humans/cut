// Tests executor dub_tts (ticket 07 — spec §4.9): sequential synth per unit
// (session warm — createSynth đúng 1 lần khi có unit cần synth), per-unit
// cache = chính filename hash8 (file tồn tại → skip, KHÔNG load session),
// retry 3 attempt/unit → vẫn hỏng → throw phase 'synthesize', ffmpeg normalize
// mono s16le 44.1 kHz (verify bằng ffprobe thật), manifest đủ mọi unit trong
// plan + realDur đo từ wav thật (decode header), progress i/N, log per unit.
// Live smoke cuối file chạy Piper thật (model cached OS cache — lần đầu mạng).
import { mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { DEFAULT_GLOBAL_CONFIG, type ResolvedProjectConfig } from '@api/config/global-config'
import {
	dubTtsDir,
	dubTtsManifestPath,
	readDubPlan,
	readDubTtsManifest,
	writeDubPlan
} from '@api/pipeline/artifacts'
import { dubHash8, unitWavFileName } from '@api/pipeline/pure/dub-tts'
import { makeSineWav } from '@api/__tests__/pipeline/wav-fixture.test-helper'
import { probeMediaJson } from '@api/pipeline/stages/demux'
import { dubTtsStage, type DubTtsDeps, type PiperSynthSession } from '@api/pipeline/stages/dub-tts'
import type { StageContext } from '@api/pipeline/engine'
import type { DubPlan } from '@api/pipeline/types'

const PROJECT_ID = '33333333-3333-4333-8333-333333333333'
const VOICE = 'test-voice'

const CONFIG: ResolvedProjectConfig = {
	sourceLanguage: 'zh',
	targetLanguage: 'vi',
	providerName: null,
	provider: null,
	voice: VOICE,
	stylePrompt: null,
	outputs: { subtitles: true, dub: true },
	volumeVocal: 1,
	backgroundVolume: 0.25
}

const planOf3: DubPlan = {
	units: [
		{ unitId: 'u-001', segmentIds: ['seg-001'], text: 'qua đây', window: { start: 0, end: 1.5 }, cueIds: [], estDur: 0.5, flags: [] },
		{ unitId: 'u-002', segmentIds: ['seg-002'], text: 'tiếp theo nào', window: { start: 2, end: 3.5 }, cueIds: [], estDur: 1.0, flags: [] },
		{ unitId: 'u-003', segmentIds: ['seg-003'], text: 'kết thúc', window: { start: 4, end: 5.5 }, cueIds: [], estDur: 0.6, flags: [] }
	]
}

const fakeModelPath = '/models/fake.onnx'
const wav22050 = () => makeSineWav({ sampleRate: 22050, channels: 1, seconds: 0.3, frequency: 300 })

interface FakeState {
	voices: string[]
	synthCalls: string[]
}

function fakeDeps(synthImpl: (text: string) => Promise<Buffer>, state: FakeState = { voices: [], synthCalls: [] }): DubTtsDeps & { state: FakeState } {
	return {
		state,
		createSynth: async (voice) => {
			state.voices.push(voice)
			const session: PiperSynthSession = {
				modelPath: fakeModelPath,
				synth: async (text) => {
					state.synthCalls.push(text)
					return synthImpl(text)
				}
			}
			return session
		}
	}
}

let tempDir = ''
let phases: string[]
let logs: string[]
let progress: number[]

beforeEach(async () => {
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-dubtts-'))
	process.env.PROJECTS_DIR = tempDir
	phases = []
	logs = []
	progress = []
})

afterEach(async () => {
	delete process.env.PROJECTS_DIR
	await rm(tempDir, { recursive: true, force: true })
})

function makeCtx(): StageContext {
	return {
		projectId: PROJECT_ID,
		stageId: 'dub_tts',
		projectDir: path.join(tempDir, PROJECT_ID),
		global: structuredClone(DEFAULT_GLOBAL_CONFIG),
		config: CONFIG,
		publishLog: (l) => logs.push(l),
		publishProgress: (p) => progress.push(p),
		setPhase: async (p) => {
			phases.push(p)
		},
		setPid: async () => {}
	}
}

const fileNameOf = (unitId: string, text: string) => unitWavFileName(unitId, text, VOICE, VOICE)

describe('dub_tts executor', () => {
	test('happy path: 3 units → 3 wav 44.1k mono s16le + manifest đủ + progress i/N + log per unit', async () => {
		await writeDubPlan(PROJECT_ID, planOf3)
		const deps = fakeDeps(async () => wav22050())
		await dubTtsStage.run(makeCtx(), deps)

		expect(phases).toEqual(['synthesize'])
		const manifest = await readDubTtsManifest(PROJECT_ID)
		expect(manifest!.units).toHaveLength(3)
		for (const unit of planOf3.units) {
			const entry = manifest!.units.find((e) => e.unitId === unit.unitId)!
			expect(entry.file).toBe(fileNameOf(unit.unitId, unit.text))
			expect(entry.voice).toBe(VOICE)
			expect(entry.model).toBe(VOICE) // voice ↔ model 1:1 (§4.9) — manifest deterministic
			expect(entry.realDur).toBeCloseTo(0.3, 1) // normalize giữ duration
			// normalize chuẩn: pcm_s16le mono 44100 (ffprobe thật)
			const probe = await probeMediaJson(path.join(dubTtsDir(PROJECT_ID), entry.file))
			expect(probe.exitCode).toBe(0)
			expect(probe.json?.streams?.[0]).toMatchObject({ codec_name: 'pcm_s16le', sample_rate: '44100', channels: 1 })
		}
		// progress i/N — 3 units
		expect(progress).toEqual([33, 67, 100])
		// log per unit (synth per unit — taxonomy §7)
		expect(logs.some((l) => l.includes('[1/3]') && l.includes('u-001'))).toBe(true)
		expect(logs.some((l) => l.includes('[3/3]'))).toBe(true)
	}, 30_000)

	test('cache hit: file tồn tại đúng hash → skip synth unit đó, realDur đo từ file có sẵn', async () => {
		await writeDubPlan(PROJECT_ID, planOf3)
		// u-001 đã synth từ run trước (44.1k, dài hơn — 0.5s)
		const cachedDir = dubTtsDir(PROJECT_ID)
		await mkdir(cachedDir, { recursive: true })
		const cachedName = fileNameOf('u-001', 'qua đây')
		await Bun.write(path.join(cachedDir, cachedName), makeSineWav({ sampleRate: 44100, channels: 1, seconds: 0.5, frequency: 250 }))

		const deps = fakeDeps(async () => wav22050())
		await dubTtsStage.run(makeCtx(), deps)

		expect(deps.state.synthCalls).toEqual(['tiếp theo nào', 'kết thúc']) // u-001 skip
		const manifest = await readDubTtsManifest(PROJECT_ID)
		expect(manifest!.units.find((e) => e.unitId === 'u-001')!.realDur).toBeCloseTo(0.5, 1)
		expect(manifest!.units).toHaveLength(3)
	}, 30_000)

	test('all cached → KHÔNG load session (createSynth không được gọi — re-run nhanh)', async () => {
		await writeDubPlan(PROJECT_ID, planOf3)
		const cachedDir = dubTtsDir(PROJECT_ID)
		await mkdir(cachedDir, { recursive: true })
		for (const u of planOf3.units) {
			await Bun.write(path.join(cachedDir, fileNameOf(u.unitId, u.text)), makeSineWav({ sampleRate: 44100, channels: 1, seconds: 0.3, frequency: 200 }))
		}
		const deps = fakeDeps(async () => wav22050())
		await dubTtsStage.run(makeCtx(), deps)
		expect(deps.state.voices).toEqual([])
		expect(deps.state.synthCalls).toEqual([])
		const manifest = await readDubTtsManifest(PROJECT_ID)
		expect(manifest!.units).toHaveLength(3)
	})

	test('retry: synth hỏng 2 lần rồi ok → unit vẫn xong (tối đa 3 attempt)', async () => {
		await writeDubPlan(PROJECT_ID, { units: [planOf3.units[0]] })
		let attempts = 0
		const deps = fakeDeps(async () => {
			attempts++
			if (attempts < 3) throw new Error('onnx hiccup')
			return wav22050()
		})
		await dubTtsStage.run(makeCtx(), deps)
		expect(attempts).toBe(3)
		const manifest = await readDubTtsManifest(PROJECT_ID)
		expect(manifest!.units).toHaveLength(1)
	})

	test('retry cạn kiệt: 3 attempt đều hỏng → throw phase synthesize + manifest chưa ghi', async () => {
		await writeDubPlan(PROJECT_ID, { units: [planOf3.units[0]] })
		const deps = fakeDeps(async () => {
			throw new Error('onnx crash')
		})
		expect(dubTtsStage.run(makeCtx(), deps)).rejects.toMatchObject({
			phase: 'synthesize',
			message: expect.stringContaining('u-001')
		})
		await expect(readDubTtsManifest(PROJECT_ID)).resolves.toBeNull()
	})

	test('plan thiếu → throw phase synthesize', async () => {
		expect(dubTtsStage.run(makeCtx(), fakeDeps(async () => wav22050()))).rejects.toMatchObject({
			phase: 'synthesize'
		})
	})

	test('plan 0 units → manifest rỗng, không synth', async () => {
		await writeDubPlan(PROJECT_ID, { units: [] })
		const deps = fakeDeps(async () => wav22050())
		await dubTtsStage.run(makeCtx(), deps)
		expect(deps.state.voices).toEqual([])
		const manifest = await readDubTtsManifest(PROJECT_ID)
		expect(manifest!.units).toEqual([])
	})

	test('orphan wav cũ (hash lệch sau đổi voice/text) → dọn sạch, dir == manifest', async () => {
		await writeDubPlan(PROJECT_ID, { units: [planOf3.units[0]] })
		const cachedDir = dubTtsDir(PROJECT_ID)
		await mkdir(cachedDir, { recursive: true })
		await Bun.write(path.join(cachedDir, 'u-001-deadbeef.wav'), 'orphan cũ') // hash cũ
		await Bun.write(path.join(cachedDir, 'rác.txt'), 'không phải wav')

		const deps = fakeDeps(async () => wav22050())
		await dubTtsStage.run(makeCtx(), deps)

		const entries = await readdir(cachedDir)
		const manifest = await readDubTtsManifest(PROJECT_ID)
		const expected = new Set([...manifest!.units.map((e) => e.file), 'manifest.json'])
		for (const e of entries) {
			if (e === '.tmp') continue
			expect(expected.has(e)).toBe(true)
		}
	})

	test('manifest ghi đè in-place khi re-run (không tích kênh cũ)', async () => {
		await writeDubPlan(PROJECT_ID, { units: [planOf3.units[0]] })
		const deps = fakeDeps(async () => wav22050())
		await dubTtsStage.run(makeCtx(), deps)
		const first = await Bun.file(dubTtsManifestPath(PROJECT_ID)).text()
		await dubTtsStage.run(makeCtx(), deps) // re-run — all cached
		const second = await Bun.file(dubTtsManifestPath(PROJECT_ID)).text()
		expect(second).toBe(first) // deterministic — cache key dub_fit ổn định
	})
})

// ── Live smoke — Piper thật (bắt buộc ticket 07; model cached OS cache) ──────

describe('live smoke — Piper thật (doanhdoanh vi)', () => {
	test('synth 1 unit ngắn thật → wav 44.1k mono s16le + realDur hợp lệ', async () => {
		const plan: DubPlan = {
			units: [
				{
					unitId: 'u-001',
					segmentIds: ['seg-001'],
					text: 'Xin chào, đây là bài kiểm tra giọng đọc.',
					window: { start: 0, end: 3 },
					cueIds: [],
					estDur: 1,
					flags: []
				}
			]
		}
		await writeDubPlan(PROJECT_ID, plan)
		// voice default global (hub:doanhdoanh-vietnamese-vi-nmh19xx) — deps mặc định (Piper thật)
		const ctx = makeCtx()
		ctx.config = { ...CONFIG, voice: null as unknown as string } // resolve thực tế: defaultVoice global
		// config.voice resolved không bao giờ null — dùng defaultVoice global trực tiếp:
		ctx.config = { ...CONFIG, voice: DEFAULT_GLOBAL_CONFIG.tts.defaultVoice }
		await dubTtsStage.run(ctx)

		const manifest = await readDubTtsManifest(PROJECT_ID)
		expect(manifest!.units).toHaveLength(1)
		const entry = manifest!.units[0]
		expect(entry.realDur).toBeGreaterThan(0.3)
		expect(entry.voice).toBe('hub:doanhdoanh-vietnamese-vi-nmh19xx')
		const probe = await probeMediaJson(path.join(dubTtsDir(PROJECT_ID), entry.file))
		expect(probe.json?.streams?.[0]).toMatchObject({ codec_name: 'pcm_s16le', sample_rate: '44100', channels: 1 })
	}, 180_000)
})
