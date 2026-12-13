// Tests executor dub_fit (ticket 07 + dub-rhythm 02 — spec §4.10): decisions từ
// pure module (pipeline/dub-fit.ts — test riêng); executor chạy FFMPEG THẬT:
// per-line process (atempo/atrim/afade 50ms) cho line cần, mix 1 pass
// filter_complex (adelay per line + amix base silence) → dub/vocal-fitted.wav
// FULL-LENGTH bằng duration metadata.json (44.1k mono s16le — ffprobe thật) +
// fit-report.json (placed intervals + fittedDur đo từ wav thật). HALT chỉ khi
// ffmpeg fail. Placement kiểm bằng RMS: silence trước delay đầu, audio ở placed
// intervals.
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { DEFAULT_GLOBAL_CONFIG, resolveProjectConfig, type ResolvedProjectConfig } from '@api/config/global-config'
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
import { lineWavFileName } from '@api/pipeline/pure/dub-tts'
import { makeSineWav } from '@api/__tests__/pipeline/wav-fixture.test-helper'
import { probeMediaJson } from '@api/pipeline/stages/demux'
import { dubFitStage } from '@api/pipeline/stages/dub-fit'
import type { StageContext } from '@api/pipeline/engine'
import type { DubPlan, DubTtsManifest, MetadataFile } from '@api/pipeline/types'

const PROJECT_ID = '44444444-4444-4444-8444-444444444444'
const VOICE = 'test-voice'

// Fixture resolve thật (ticket 05 — sections đầy đủ từ CODE defaults)
const CONFIG: ResolvedProjectConfig = {
	...resolveProjectConfig(DEFAULT_GLOBAL_CONFIG, { config: null }),
	voice: VOICE
}

// 2 unit cách nhau gap 2.0 ≥ chunkGap 1.5 → 2 chunk độc lập:
// - u-001 window [0.1, 1.6], line cue-001 realDur 1.5 ≤ deadline 1.8 → speed 1
// - u-002 window [3.6, 5.0], line cue-002 realDur 4.5: anchored/sequential đều
//   cần > 1.4 (room = 5.2 − 3.6 = 1.6) → seq @1.4, truncate keep = 1.6
const PLAN: DubPlan = {
	units: [
		{
			unitId: 'u-001',
			segmentIds: ['seg-001'],
			text: 'qua đây',
			window: { start: 0.1, end: 1.6 },
			cueIds: ['cue-001'],
			lines: [{ cueId: 'cue-001', text: 'qua đây', window: { start: 0.1, end: 1.6 } }],
			estDur: 0.5,
			flags: []
		},
		{
			unitId: 'u-002',
			segmentIds: ['seg-002'],
			text: 'kết thúc',
			window: { start: 3.6, end: 5.0 },
			cueIds: ['cue-002'],
			lines: [{ cueId: 'cue-002', text: 'kết thúc', window: { start: 3.6, end: 5.0 } }],
			estDur: 0.6,
			flags: []
		}
	]
}

const METADATA: MetadataFile = {
	input: { filename: 'input.mp4', sizeBytes: 1, container: 'mp4' },
	duration: 5.5,
	video: { codec: 'h264', width: 854, height: 480, fps: 30, pixFmt: 'yuv420p' },
	audio: { codec: 'aac', sampleRate: 44100, channels: 2, streamIndex: 0 }
}

function manifestEntry(unitId: string, lineIndex: number, cueId: string, text: string, realDur: number): DubTtsManifest['units'][number] {
	return {
		unitId,
		lineIndex,
		cueId,
		file: lineWavFileName(unitId, lineIndex, text, VOICE, VOICE),
		realDur,
		voice: VOICE,
		model: VOICE
	}
}

const MANIFEST: DubTtsManifest = {
	units: [
		manifestEntry('u-001', 0, 'cue-001', 'qua đây', 1.5),
		manifestEntry('u-002', 0, 'cue-002', 'kết thúc', 4.5)
	]
}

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
	test('happy path: mix 1 pass → vocal-fitted full-length + fit-report placed intervals đúng', async () => {
		await seedAll()
		await dubFitStage.run(makeCtx())

		expect(phases).toEqual(['fit'])

		// vocal-fitted.wav — full-length 5.5s, pcm_s16le mono 44100 (ffprobe thật)
		const probe = await probeMediaJson(dubVocalFittedPath(PROJECT_ID))
		expect(probe.exitCode).toBe(0)
		expect(probe.json?.streams?.[0]).toMatchObject({ codec_name: 'pcm_s16le', sample_rate: '44100', channels: 1 })
		const fittedDur = parseFloat(probe.json?.streams?.[0]?.duration ?? '0')
		expect(fittedDur).toBeCloseTo(5.5, 1)

		// fit-report — per unit, speed/fast là quyết định chunk; placed intervals
		// là nguồn duck regions
		const report = await readDubFitReport(PROJECT_ID)
		expect(report!.units).toHaveLength(2)
		expect(report!.units[0]).toMatchObject({
			unitId: 'u-001',
			chunkIndex: 0,
			speed: 1,
			fast: false,
			flags: []
		})
		expect(report!.units[0].lines[0]).toMatchObject({
			cueId: 'cue-001',
			start: 0.1,
			end: 1.6,
			realDur: 1.5,
			fittedDur: 1.5,
			truncated: false
		})
		expect(report!.units[1]).toMatchObject({
			unitId: 'u-002',
			chunkIndex: 1,
			speed: 1.4,
			fast: true
		})
		expect(report!.units[1].flags).toEqual(['FAST', 'TRUNCATED', 'OVER_WINDOW'])
		// shift-left repair: line bắt đầu sớm δ 0.3 so anchor (3.6 → 3.3), tràn còn
		// lại cắt tại deadline → fittedDur = 5.2 − 3.3 = 1.9
		expect(report!.units[1].lines[0]).toMatchObject({ cueId: 'cue-002', truncated: true })
		expect(report!.units[1].lines[0].start).toBeCloseTo(3.3, 6) // 3.6 − δ 0.3 (float — so sát 6 chữ số)
		expect(report!.units[1].lines[0].fittedDur).toBeCloseTo(1.9, 6)
		expect(report!.units[1].lines[0].end).toBeCloseTo(5.2, 6)

		// progress (ghép filter_complex) + log stderr ffmpeg per line + log chunk
		expect(progress.length).toBeGreaterThanOrEqual(1)
		expect(progress[progress.length - 1]).toBe(100)
		expect(logs.some((l) => l.includes('chunk 1/2'))).toBe(true)
		expect(logs.some((l) => l.includes('chunk 2/2') && l.includes('FAST'))).toBe(true)
	}, 60_000)

	test('placement: silence trước delay đầu, audio đúng placed interval, gap giữa chunks câm', async () => {
		await seedAll()
		await dubFitStage.run(makeCtx())
		const out = dubVocalFittedPath(PROJECT_ID)
		// trước line đầu (delay 100ms) — câm
		expect(await rmsOf(out, 0.0, 0.08)).toBeLessThan(100)
		// trong placed [0.1, 1.6] — có audio
		expect(await rmsOf(out, 0.15, 1.4)).toBeGreaterThan(1000)
		// gap giữa 2 chunk [2.0, 3.2] — câm (line 2 start 3.3 sau shift-left δ)
		expect(await rmsOf(out, 2.0, 3.2)).toBeLessThan(100)
		// trong placed u-002 [3.3, 5.2] (atempo 1.4 + shift-left + truncate) — có audio
		expect(await rmsOf(out, 3.35, 5.1)).toBeGreaterThan(1000)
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

	test('manifest thiếu line của plan → throw phase fit', async () => {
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

	test('bleed tolerance: line tràn window ≤ deadline → speed 1, audio tràn vào nghỉ tự nhiên', async () => {
		// u-001 window [0.1, 2.6], realDur 2.6 → deadline 2.8, placed end 2.7 ≤ 2.8
		// → speed 1.0 — bleed 0.1s qua windowEnd (không speed, không cắt);
		// u-002 xa (gap 3 ≥ chunkGap) → chunk riêng
		const plan: DubPlan = {
			units: [
				{
					unitId: 'u-001',
					segmentIds: ['s1'],
					text: 'a',
					window: { start: 0.1, end: 2.6 },
					cueIds: ['cue-001'],
					lines: [{ cueId: 'cue-001', text: 'a', window: { start: 0.1, end: 2.6 } }],
					estDur: 1,
					flags: []
				},
				{
					unitId: 'u-002',
					segmentIds: ['s2'],
					text: 'b',
					window: { start: 5.6, end: 7.6 },
					cueIds: ['cue-002'],
					lines: [{ cueId: 'cue-002', text: 'b', window: { start: 5.6, end: 7.6 } }],
					estDur: 1,
					flags: []
				}
			]
		}
		const manifest: DubTtsManifest = {
			units: [manifestEntry('u-001', 0, 'cue-001', 'a', 2.6), manifestEntry('u-002', 0, 'cue-002', 'b', 2.0)]
		}
		await writeDubPlan(PROJECT_ID, plan)
		await writeDubTtsManifest(PROJECT_ID, manifest)
		const meta: MetadataFile = { ...METADATA, duration: 9.0 }
		await Bun.write(metadataPath(PROJECT_ID), JSON.stringify(meta))
		const dir = dubTtsDir(PROJECT_ID)
		await mkdir(dir, { recursive: true })
		await Bun.write(path.join(dir, manifest.units[0].file), makeSineWav({ sampleRate: 44100, channels: 1, seconds: 2.6, frequency: 300 }))
		await Bun.write(path.join(dir, manifest.units[1].file), makeSineWav({ sampleRate: 44100, channels: 1, seconds: 2.0, frequency: 400 }))

		await dubFitStage.run(makeCtx())
		const report = await readDubFitReport(PROJECT_ID)
		expect(report!.units[0]).toMatchObject({ speed: 1, fast: false, flags: [] })
		expect(report!.units[0].lines[0]).toMatchObject({ start: 0.1, end: 2.7, fittedDur: 2.6, truncated: false })
		// audio tràn qua windowEnd 2.6 tới 2.7
		const out = dubVocalFittedPath(PROJECT_ID)
		expect(await rmsOf(out, 0.15, 2.65)).toBeGreaterThan(1000)
		// u-002 delay 5.6 — khoảng [3.0, 5.4] câm
		expect(await rmsOf(out, 3.0, 5.4)).toBeLessThan(100)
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
