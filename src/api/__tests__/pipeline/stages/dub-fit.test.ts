// Tests executor dub_fit (ticket 07 — spec §4.10): decisions từ pure module
// (pipeline/dub-fit.ts — test riêng); executor chạy FFMPEG THẬT: per-unit
// process (atempo/atrim/afade 50ms) cho unit cần, mix 1 pass filter_complex
// (adelay + amix base silence) → dub/vocal-fitted.wav FULL-LENGTH bằng
// duration metadata.json (44.1k mono s16le — ffprobe thật) + fit-report.json
// (fittedDur đo từ wav thật). HALT chỉ khi ffmpeg fail. Placement kiểm bằng
// RMS: silence trước delay đầu, audio ở window units.
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { DEFAULT_GLOBAL_CONFIG, type ResolvedProjectConfig } from '@api/config/global-config'
import {
	dubTtsDir,
	dubVocalFittedPath,
	metadataPath,
	readDubFitReport,
	readDubPlan,
	readDubTtsManifest,
	writeDubPlan,
	writeDubTtsManifest
} from '@api/pipeline/artifacts'
import { dubHash8 } from '@api/pipeline/pure/dub-tts'
import { makeSineWav } from '@api/__tests__/pipeline/wav-fixture.test-helper'
import { probeMediaJson } from '@api/pipeline/stages/demux'
import { dubFitStage } from '@api/pipeline/stages/dub-fit'
import type { StageContext } from '@api/pipeline/engine'
import type { DubPlan, DubTtsManifest, MetadataFile } from '@api/pipeline/types'

const PROJECT_ID = '44444444-4444-4444-8444-444444444444'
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

// u-001 window [0.1, 1.6] (dur 1.5) — fits; u-002 window [2, 5] (dur 3, cuối)
// realDur 4.5 → speed clamp 1.4 → fitted 3.214 > 3.2 → TRUNCATED + OVER_WINDOW
const PLAN: DubPlan = {
	units: [
		{ unitId: 'u-001', segmentIds: ['seg-001'], text: 'qua đây', window: { start: 0.1, end: 1.6 }, cueIds: [], estDur: 0.5, flags: [] },
		{ unitId: 'u-002', segmentIds: ['seg-002'], text: 'kết thúc', window: { start: 2.0, end: 5.0 }, cueIds: [], estDur: 0.6, flags: [] }
	]
}

const METADATA: MetadataFile = {
	input: { filename: 'input.mp4', sizeBytes: 1, container: 'mp4' },
	duration: 5.5,
	video: { codec: 'h264', width: 854, height: 480, fps: 30, pixFmt: 'yuv420p' },
	audio: { codec: 'aac', sampleRate: 44100, channels: 2, streamIndex: 0 }
}

function manifestEntry(unitId: string, realDur: number): { unitId: string; file: string; realDur: number; voice: string; model: string } {
	return { unitId, file: `${unitId}-${dubHash8(unitId, VOICE, VOICE)}.wav`, realDur, voice: VOICE, model: VOICE }
}

const MANIFEST: DubTtsManifest = { units: [manifestEntry('u-001', 1.5), manifestEntry('u-002', 4.5)] }

let tempDir = ''
let phases: string[]
let logs: string[]
let progress: number[]

beforeEach(async () => {
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-dubfit-'))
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
		stageId: 'dub_fit',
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

async function seedAll(): Promise<void> {
	await writeDubPlan(PROJECT_ID, PLAN)
	await writeDubTtsManifest(PROJECT_ID, MANIFEST)
	await Bun.write(metadataPath(PROJECT_ID), JSON.stringify(METADATA))
	const dir = dubTtsDir(PROJECT_ID)
	await mkdir(dir, { recursive: true })
	await Bun.write(path.join(dir, MANIFEST.units[0].file), makeSineWav({ sampleRate: 44100, channels: 1, seconds: 1.5, frequency: 300 }))
	await Bun.write(path.join(dir, MANIFEST.units[1].file), makeSineWav({ sampleRate: 44100, channels: 1, seconds: 4.5, frequency: 400 }))
}

// RMS của khoảng [fromSec, toSec] trong wav mono s16le 44100 — data chunk KHÔNG
// nhất định nằm ở byte 44: ffmpeg ghi thêm chunk LIST (INFOISFT) giữa fmt và
// data → phải walk chunk như wavDurationSeconds
async function rmsOf(absPath: string, fromSec: number, toSec: number): Promise<number> {
	const buf = Buffer.from(await Bun.file(absPath).arrayBuffer())
	const ascii = (o: number): string => buf.toString('ascii', o, o + 4)
	if (ascii(0) !== 'RIFF' || ascii(8) !== 'WAVE') return 0
	const u32 = (o: number): number => buf.readUInt32LE(o)
	let rate = 44100
	let dataStart = -1
	let dataEnd = buf.length
	let off = 12
	while (off + 8 <= buf.length) {
		const id = ascii(off)
		const size = u32(off + 4)
		if (id === 'fmt ') rate = u32(off + 12)
		if (id === 'data') {
			dataStart = off + 8
			dataEnd = Math.min(dataStart + size, buf.length)
			break
		}
		off += 8 + size + (size % 2)
	}
	if (dataStart < 0) return 0
	const i0 = dataStart + Math.floor(fromSec * rate) * 2
	const i1 = dataStart + Math.floor(toSec * rate) * 2
	let sum = 0
	let count = 0
	for (let i = i0; i + 1 < Math.min(i1, dataEnd); i += 2) {
		const v = buf.readInt16LE(i)
		sum += v * v
		count++
	}
	return count === 0 ? 0 : Math.sqrt(sum / count)
}

describe('dub_fit executor', () => {
	test('happy path: mix 1 pass → vocal-fitted full-length + fit-report decisions đúng', async () => {
		await seedAll()
		await dubFitStage.run(makeCtx())

		expect(phases).toEqual(['fit'])

		// vocal-fitted.wav — full-length 5.5s, pcm_s16le mono 44100 (ffprobe thật)
		const probe = await probeMediaJson(dubVocalFittedPath(PROJECT_ID))
		expect(probe.exitCode).toBe(0)
		expect(probe.json?.streams?.[0]).toMatchObject({ codec_name: 'pcm_s16le', sample_rate: '44100', channels: 1 })
		const fittedDur = parseFloat(probe.json?.streams?.[0]?.duration ?? '0')
		expect(fittedDur).toBeCloseTo(5.5, 1)

		// fit-report — fittedDur unit xử lý đo từ wav thật (truncate về 3.0)
		const report = await readDubFitReport(PROJECT_ID)
		expect(report!.units).toHaveLength(2)
		expect(report!.units[0]).toMatchObject({
			unitId: 'u-001',
			realDur: 1.5,
			speed: 1,
			truncated: false,
			flags: [],
			absorbedMs: 0
		})
		expect(report!.units[0].fittedDur).toBeCloseTo(1.5, 1)
		expect(report!.units[1]).toMatchObject({
			unitId: 'u-002',
			realDur: 4.5,
			speed: 1.4,
			truncated: true,
			absorbedMs: 0
		})
		expect(report!.units[1].fittedDur).toBeCloseTo(3.0, 1)
		expect(report!.units[1].flags).toEqual(['TRUNCATED', 'OVER_WINDOW'])

		// progress (ghép filter_complex) + log stderr ffmpeg per line
		expect(progress.length).toBeGreaterThanOrEqual(1)
		expect(progress[progress.length - 1]).toBe(100)
		expect(logs.length).toBeGreaterThan(0)
	}, 60_000)

	test('placement: silence trước delay đầu, audio đúng window, gap giữa units câm', async () => {
		await seedAll()
		await dubFitStage.run(makeCtx())
		const out = dubVocalFittedPath(PROJECT_ID)
		// trước unit đầu (delay 100ms) — câm
		expect(await rmsOf(out, 0.0, 0.08)).toBeLessThan(100)
		// trong window u-001 [0.1, 1.6] — có audio
		expect(await rmsOf(out, 0.15, 1.4)).toBeGreaterThan(1000)
		// gap [1.62, 1.98] giữa units — câm (u-001 không vượt window)
		expect(await rmsOf(out, 1.62, 1.98)).toBeLessThan(100)
		// trong window u-002 [2.0, 5.0] — có audio (sau atempo 1.4 + truncate 3.0)
		expect(await rmsOf(out, 2.05, 4.9)).toBeGreaterThan(1000)
	}, 60_000)

	test('plan thiếu → throw phase fit', async () => {
		await Bun.write(metadataPath(PROJECT_ID), JSON.stringify(METADATA))
		expect(dubFitStage.run(makeCtx())).rejects.toMatchObject({ phase: 'fit' })
	})

	test('manifest thiếu → throw phase fit', async () => {
		await writeDubPlan(PROJECT_ID, PLAN)
		await Bun.write(metadataPath(PROJECT_ID), JSON.stringify(METADATA))
		expect(dubFitStage.run(makeCtx())).rejects.toMatchObject({ phase: 'fit' })
	})

	test('metadata thiếu / duration vô dụng → throw phase fit (contract §4.10)', async () => {
		await writeDubPlan(PROJECT_ID, PLAN)
		await writeDubTtsManifest(PROJECT_ID, MANIFEST)
		expect(dubFitStage.run(makeCtx())).rejects.toMatchObject({ phase: 'fit' })
		const bad = { ...METADATA, duration: 0 }
		await Bun.write(metadataPath(PROJECT_ID), JSON.stringify(bad))
		expect(dubFitStage.run(makeCtx())).rejects.toMatchObject({ phase: 'fit' })
	})

	test('manifest thiếu unit của plan → throw phase fit', async () => {
		await writeDubPlan(PROJECT_ID, PLAN)
		await writeDubTtsManifest(PROJECT_ID, { units: [MANIFEST.units[0]] })
		await Bun.write(metadataPath(PROJECT_ID), JSON.stringify(METADATA))
		await expect(dubFitStage.run(makeCtx())).rejects.toMatchObject({ phase: 'fit' })
	})

	test('plan 0 units → vocal-fitted full-length silence + report rỗng', async () => {
		await writeDubPlan(PROJECT_ID, { units: [] })
		await writeDubTtsManifest(PROJECT_ID, { units: [] })
		await Bun.write(metadataPath(PROJECT_ID), JSON.stringify(METADATA))
		await dubFitStage.run(makeCtx())

		const probe = await probeMediaJson(dubVocalFittedPath(PROJECT_ID))
		expect(probe.exitCode).toBe(0)
		expect(parseFloat(probe.json?.streams?.[0]?.duration ?? '0')).toBeCloseTo(5.5, 1)
		expect(await rmsOf(dubVocalFittedPath(PROJECT_ID), 0.5, 2.5)).toBeLessThan(50)
		expect((await readDubFitReport(PROJECT_ID))!.units).toEqual([])
	}, 60_000)

	test('absorb: unit 1 vượt nhẹ, gap đủ → đặt tại window.start tràn vào gap (không speed)', async () => {
		// u-001 window [0.1, 1.6] dur 1.5, gap tới u-002 = 0.4 → absorbable
		// min(0.24, −0.8) = 0 — gapFloor 1.2 chặn hết → dùng gap lớn hơn:
		const plan: DubPlan = {
			units: [
				{ unitId: 'u-001', segmentIds: ['s1'], text: 'a', window: { start: 0.1, end: 1.6 }, cueIds: [], estDur: 1, flags: [] },
				{ unitId: 'u-002', segmentIds: ['s2'], text: 'b', window: { start: 4.6, end: 6.6 }, cueIds: [], estDur: 1, flags: [] }
			]
		}
		// gap 3.0 → absorbable = min(1.8, 1.8) = 1.8; realDur 2.2 ≤ available 3.3 → ABSORBED, speed 1
		const manifest: DubTtsManifest = { units: [manifestEntry('u-001', 2.2), manifestEntry('u-002', 2.0)] }
		await writeDubPlan(PROJECT_ID, plan)
		await writeDubTtsManifest(PROJECT_ID, manifest)
		const meta: MetadataFile = { ...METADATA, duration: 8.0 }
		await Bun.write(metadataPath(PROJECT_ID), JSON.stringify(meta))
		const dir = dubTtsDir(PROJECT_ID)
		await mkdir(dir, { recursive: true })
		await Bun.write(path.join(dir, manifest.units[0].file), makeSineWav({ sampleRate: 44100, channels: 1, seconds: 2.2, frequency: 300 }))
		await Bun.write(path.join(dir, manifest.units[1].file), makeSineWav({ sampleRate: 44100, channels: 1, seconds: 2.0, frequency: 400 }))

		await dubFitStage.run(makeCtx())
		const report = await readDubFitReport(PROJECT_ID)
		expect(report!.units[0]).toMatchObject({ speed: 1, truncated: false, absorbedMs: 1800, flags: ['ABSORBED'] })
		// placement vẫn window.start 0.1, audio dài 2.2 → tràn vào gap tới 2.3
		const out = dubVocalFittedPath(PROJECT_ID)
		expect(await rmsOf(out, 0.15, 2.2)).toBeGreaterThan(1000)
		// u-002 delay 4.6 — khoảng [3.0, 4.5] câm
		expect(await rmsOf(out, 3.0, 4.5)).toBeLessThan(100)
	}, 60_000)

	test('re-run: ghi đè in-place vocal-fitted + fit-report (idempotent)', async () => {
		await seedAll()
		await dubFitStage.run(makeCtx())
		const first = await Bun.file(dubVocalFittedPath(PROJECT_ID)).arrayBuffer().then((b) => b.byteLength)
		const report1 = await Bun.file(path.join(path.dirname(dubVocalFittedPath(PROJECT_ID)), 'fit-report.json')).text()
		await dubFitStage.run(makeCtx())
		const second = await Bun.file(dubVocalFittedPath(PROJECT_ID)).arrayBuffer().then((b) => b.byteLength)
		const report2 = await Bun.file(path.join(path.dirname(dubVocalFittedPath(PROJECT_ID)), 'fit-report.json')).text()
		expect(second).toBe(first)
		expect(report2).toBe(report1)
	}, 60_000)
})
