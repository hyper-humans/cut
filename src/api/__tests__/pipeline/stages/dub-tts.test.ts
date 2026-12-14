// Tests executor dub_tts (ticket 07 + dub-rhythm 01 — spec §4.9): sequential
// synth PER LINE (1 cue = 1 lần synth — session warm — createSynth đúng 1 lần
// khi có line cần synth), per-line cache = chính filename hash8 (file tồn tại
// → skip, KHÔNG load session), line text rỗng → silence 0.1s không synth,
// retry 3 attempt/line → vẫn hỏng → throw phase 'synthesize', ffmpeg normalize
// mono s16le 44.1 kHz (verify bằng ffprobe thật), manifest đủ mọi line mọi
// unit trong plan + realDur đo từ wav thật (decode header), progress i/N,
// log per line. Live smoke cuối file chạy Piper thật (model cached OS cache —
// lần đầu mạng).
import { mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { DEFAULT_GLOBAL_CONFIG, resolveProjectConfig, type ResolvedProjectConfig } from '@api/config/global-config'
import {
	dubTtsDir,
	dubTtsManifestPath,
	readDubTtsManifest,
	writeDubPlan
} from '@api/pipeline/artifacts'
import { dubHash8, lineWavFileName, SILENCE_FALLBACK_SECONDS } from '@api/pipeline/pure/dub-tts'
import { makeSineWav } from '@api/__tests__/pipeline/wav-fixture.test-helper'
import { probeMediaJson } from '@api/pipeline/stages/demux'
import { dubTtsStage, type DubTtsDeps, type PiperSynthSession } from '@api/pipeline/stages/dub-tts'
import type { StageContext } from '@api/pipeline/engine'
import type { DubLine, DubPlan, DubUnit } from '@api/pipeline/types'

const PROJECT_ID = '33333333-3333-4333-8333-333333333333'
const VOICE = 'test-voice'

// Fixture resolve thật (ticket 05 — sections đầy đủ từ CODE defaults)
const CONFIG: ResolvedProjectConfig = {
	...resolveProjectConfig(DEFAULT_GLOBAL_CONFIG, { config: null }),
	voice: VOICE
}

const lineOf = (cueId: string, text: string, start: number, end: number): DubLine => ({
	cueId,
	text,
	window: { start, end }
})

const unitOf = (unitId: string, text: string, lines: DubLine[]): DubUnit => ({
	unitId,
	segmentIds: [`seg-${unitId.slice(-1).padStart(3, '0')}`],
	text,
	window: { start: lines[0]?.window.start ?? 0, end: lines[lines.length - 1]?.window.end ?? 1 },
	cueIds: lines.map((l) => l.cueId),
	lines,
	estDur: 0.5,
	flags: []
})

const planOf3: DubPlan = {
	units: [
		unitOf('u-001', 'qua đây', [lineOf('cue-001', 'qua đây', 0, 1.5)]),
		unitOf('u-002', 'tiếp theo nào', [lineOf('cue-002', 'tiếp theo nào', 2, 3.5)]),
		unitOf('u-003', 'kết thúc', [lineOf('cue-003', 'kết thúc', 4, 5.5)])
	]
}

const fakeModelPath = '/models/fake.onnx'
const wav22050 = () => makeSineWav({ sampleRate: 22050, channels: 1, seconds: 0.3, frequency: 300 })

// ── Regression (dub thiếu tiếng — lồng tiếng chỉ còn vài mệnh đề) ────────────
// Native espeak bridge của pipertts 1.3.0 cần espeak_TextToPhonemesWithTerminator
// (API espeak-ng mà Homebrew 1.52 lẫn prebuild linux-x64 của package đều không
// export) → dlsym fail → fallback single-clause: chỉ phonemize mệnh đề TRƯỚC
// dấu phẩy ĐẦU TIÊN, phần còn lại của line bị drop lặng lẽ. Module phải ép
// PIPER_ESPEAK_BRIDGE=0 (CLI phonemizer đọc đủ mọi clause) ngay lúc import —
// loader đọc env đúng MỘT lần lúc getEspeakBridge() đầu rồi cache.
describe('phonemizer guard — ép CLI thay native bridge', () => {
	test('import dub-tts set PIPER_ESPEAK_BRIDGE=0 (trước getEspeakBridge đầu)', () => {
		expect(process.env.PIPER_ESPEAK_BRIDGE).toBe('0')
	})
})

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

const fileNameOf = (unitId: string, lineIndex: number, text: string) => lineWavFileName(unitId, lineIndex, text, VOICE, VOICE)

describe('dub_tts executor', () => {
	test('happy path: 3 units × 1 line → 3 wav 44.1k mono s16le + manifest per line + progress i/N', async () => {
		await writeDubPlan(PROJECT_ID, planOf3)
		const deps = fakeDeps(async () => wav22050())
		await dubTtsStage.run(makeCtx(), deps)

		expect(phases).toEqual(['synthesize'])
		const manifest = await readDubTtsManifest(PROJECT_ID)
		expect(manifest!.units).toHaveLength(3)
		for (const unit of planOf3.units) {
			const entry = manifest!.units.find((e) => e.unitId === unit.unitId)!
			expect(entry.lineIndex).toBe(0)
			expect(entry.cueId).toBe(unit.lines[0].cueId)
			expect(entry.file).toBe(fileNameOf(unit.unitId, 0, unit.lines[0].text))
			expect(entry.voice).toBe(VOICE)
			expect(entry.model).toBe(VOICE) // voice ↔ model 1:1 (§4.9) — manifest deterministic
			expect(entry.realDur).toBeCloseTo(0.3, 1) // normalize giữ duration
			// normalize chuẩn: pcm_s16le mono 44100 (ffprobe thật)
			const probe = await probeMediaJson(path.join(dubTtsDir(PROJECT_ID), entry.file))
			expect(probe.exitCode).toBe(0)
			expect(probe.json?.streams?.[0]).toMatchObject({ codec_name: 'pcm_s16le', sample_rate: '44100', channels: 1 })
		}
		// progress i/N — 3 lines
		expect(progress).toEqual([33, 67, 100])
		// log per line (synth per line — taxonomy §7)
		expect(logs.some((l) => l.includes('u-001#1 [1/3]'))).toBe(true)
		expect(logs.some((l) => l.includes('[3/3]'))).toBe(true)
	}, 30_000)

	test('1 unit nhiều lines → N synth calls, manifest lineIndex 0..N-1, file -1-/-2-', async () => {
		const plan: DubPlan = {
			units: [
				unitOf('u-001', 'câu một câu hai', [
					lineOf('cue-001', 'câu một', 0, 1.4),
					lineOf('cue-002', 'câu hai', 1.5, 3.0)
				])
			]
		}
		await writeDubPlan(PROJECT_ID, plan)
		const deps = fakeDeps(async () => wav22050())
		await dubTtsStage.run(makeCtx(), deps)

		expect(deps.state.synthCalls).toEqual(['câu một', 'câu hai'])
		const manifest = await readDubTtsManifest(PROJECT_ID)
		expect(manifest!.units).toHaveLength(2)
		expect(manifest!.units[0]).toMatchObject({ unitId: 'u-001', lineIndex: 0, cueId: 'cue-001' })
		expect(manifest!.units[0].file).toMatch(/^u-001-1-[0-9a-f]{8}\.wav$/)
		expect(manifest!.units[1]).toMatchObject({ unitId: 'u-001', lineIndex: 1, cueId: 'cue-002' })
		expect(manifest!.units[1].file).toMatch(/^u-001-2-[0-9a-f]{8}\.wav$/)
		expect(progress).toEqual([50, 100])
	}, 30_000)

	test('line text rỗng → silence 0.1s (không synth, không fail)', async () => {
		const plan: DubPlan = {
			units: [
				unitOf('u-001', 'gồm câu rỗng', [
					lineOf('cue-001', 'có nội dung', 0, 1.4),
					lineOf('cue-002', '   ', 1.5, 3.0)
				])
			]
		}
		await writeDubPlan(PROJECT_ID, plan)
		const deps = fakeDeps(async () => wav22050())
		await dubTtsStage.run(makeCtx(), deps)

		expect(deps.state.synthCalls).toEqual(['có nội dung']) // line rỗng không synth
		const manifest = await readDubTtsManifest(PROJECT_ID)
		expect(manifest!.units).toHaveLength(2)
		const silent = manifest!.units[1]
		expect(silent.cueId).toBe('cue-002')
		expect(silent.realDur).toBeCloseTo(SILENCE_FALLBACK_SECONDS, 3)
		// silence file tồn tại đúng tên cache (text rỗng → hash của '   ' trimmed = '')
		const exists = await stat(path.join(dubTtsDir(PROJECT_ID), silent.file))
		expect(exists.isFile()).toBe(true)
		expect(logs.some((l) => l.includes('text rỗng → silence'))).toBe(true)
	}, 30_000)

	test('cache hit: file tồn tại đúng hash → skip synth line đó, realDur đo từ file có sẵn', async () => {
		await writeDubPlan(PROJECT_ID, planOf3)
		// u-001 đã synth từ run trước (44.1k, dài hơn — 0.5s)
		const cachedDir = dubTtsDir(PROJECT_ID)
		await mkdir(cachedDir, { recursive: true })
		const cachedName = fileNameOf('u-001', 0, 'qua đây')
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
			await Bun.write(path.join(cachedDir, fileNameOf(u.unitId, 0, u.lines[0].text)), makeSineWav({ sampleRate: 44100, channels: 1, seconds: 0.3, frequency: 200 }))
		}
		const deps = fakeDeps(async () => wav22050())
		await dubTtsStage.run(makeCtx(), deps)
		expect(deps.state.voices).toEqual([])
		expect(deps.state.synthCalls).toEqual([])
		const manifest = await readDubTtsManifest(PROJECT_ID)
		expect(manifest!.units).toHaveLength(3)
	})

	test('retry: synth hỏng 2 lần rồi ok → line vẫn xong (tối đa 3 attempt)', async () => {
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

		test('regression dub-sync: WAV Piper có 250ms silence đầu/đuôi → dub_tts cắt silence biên, realDur phản ánh sau cắt', async () => {
			await writeDubPlan(PROJECT_ID, { units: [planOf3.units[0]] })
			// Dựng WAV 22050Hz mono có 0.25s im lặng đầu + 0.3s tiếng + 0.25s im lặng đuôi (tổng 0.8s)
			const sr = 22050
			const pad = Math.round(0.25 * sr)
			const tone = Math.round(0.3 * sr)
			const total = pad + tone + pad
			const dataSize = total * 2
			const paddedWav = Buffer.alloc(44 + dataSize)
			paddedWav.write('RIFF', 0)
			paddedWav.writeUInt32LE(36 + dataSize, 4)
			paddedWav.write('WAVE', 8)
			paddedWav.write('fmt ', 12)
			paddedWav.writeUInt32LE(16, 16)
			paddedWav.writeUInt16LE(1, 20)
			paddedWav.writeUInt16LE(1, 22)
			paddedWav.writeUInt32LE(sr, 24)
			paddedWav.writeUInt32LE(sr * 2, 28)
			paddedWav.writeUInt16LE(2, 32)
			paddedWav.writeUInt16LE(16, 34)
			paddedWav.write('data', 36)
			paddedWav.writeUInt32LE(dataSize, 40)
			for (let i = 0; i < tone; i++) {
				const sample = Math.round(0.4 * 32767 * Math.sin((2 * Math.PI * 300 * i) / sr))
				paddedWav.writeInt16LE(sample, 44 + (pad + i) * 2)
			}
			const deps = fakeDeps(async () => paddedWav)
			await dubTtsStage.run(makeCtx(), deps)

			const manifest = await readDubTtsManifest(PROJECT_ID)
			expect(manifest!.units).toHaveLength(1)
			// 0.3s speech + 0.03s lead + 0.04s trail ≈ 0.37s (nhỏ hơn nhiều so với 0.80s chưa trim)
			expect(manifest!.units[0].realDur).toBeLessThan(0.45)
			expect(manifest!.units[0].realDur).toBeGreaterThan(0.32)
		}, 30_000)

	test('orphan wav cũ (hash lệch sau đổi voice/text) → dọn sạch, dir == manifest', async () => {
		await writeDubPlan(PROJECT_ID, { units: [planOf3.units[0]] })
		const cachedDir = dubTtsDir(PROJECT_ID)
		await mkdir(cachedDir, { recursive: true })
		await Bun.write(path.join(cachedDir, 'u-001-1-deadbeef.wav'), 'orphan cũ') // hash cũ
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
	test('synth 1 line ngắn thật → wav 44.1k mono s16le + realDur hợp lệ', async () => {
		const plan: DubPlan = {
			units: [
				unitOf('u-001', 'Xin chào, đây là bài kiểm tra giọng đọc.', [
					lineOf('cue-001', 'Xin chào, đây là bài kiểm tra giọng đọc.', 0, 3)
				])
			]
		}
		await writeDubPlan(PROJECT_ID, plan)
		// voice default global (hub:doanhdoanh-vietnamese-vi-nmh19xx) — deps mặc định (Piper thật)
		const ctx = makeCtx()
		// config.voice resolved không bao giờ null — dùng defaultVoice global trực tiếp:
		ctx.config = { ...CONFIG, voice: DEFAULT_GLOBAL_CONFIG.voices.defaultVoice }
		await dubTtsStage.run(ctx)

		const manifest = await readDubTtsManifest(PROJECT_ID)
		expect(manifest!.units).toHaveLength(1)
		const entry = manifest!.units[0]
		// Threshold regression comma: text 40ch có 1 dấu phẩy — đọc đủ ≈ 1.7–2.0s
		// (đo thật 1.985s với sentenceSilence 0.25 — dub-quality 09); bridge native
		// hỏng (fallback single-clause) chỉ còn "Xin chào," ≈ 0.8s (bug lồng tiếng
		// thiếu tiếng) → 1.4 phân cách 2 trạng thái an toàn 2 chiều.
		expect(entry.realDur).toBeGreaterThan(1.4)
		expect(entry.voice).toBe('hub:doanhdoanh-vietnamese-vi-nmh19xx')
		const probe = await probeMediaJson(path.join(dubTtsDir(PROJECT_ID), entry.file))
		expect(probe.json?.streams?.[0]).toMatchObject({ codec_name: 'pcm_s16le', sample_rate: '44100', channels: 1 })
	}, 180_000)
})
