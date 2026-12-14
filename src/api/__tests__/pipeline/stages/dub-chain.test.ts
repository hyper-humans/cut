// Integration dub chain plan → tts → fit trên subtitles fixture thật (ticket
// 07): dub_plan (pure) → dub_tts PIPER THẬT (voice default global
// hub:doanhdoanh — model cached OS cache) → dub_fit ffmpeg thật. Assert
// structural end-to-end: plan.json shape → manifest đủ units + realDur > 0 →
// vocal-fitted.wav full-length 44.1k mono s16le + fit-report khớp manifest.
// Behavioral chi tiết đã cover ở test riêng từng stage.
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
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
	writeSubtitles
} from '@api/pipeline/artifacts'
import { probeMediaJson } from '@api/pipeline/stages/demux'
import { dubFitStage } from '@api/pipeline/stages/dub-fit'
import { dubPlanStage } from '@api/pipeline/stages/dub-plan'
import { dubTtsStage } from '@api/pipeline/stages/dub-tts'
import type { StageContext } from '@api/pipeline/engine'
import type { MetadataFile, SubtitlesFile, Transcript } from '@api/pipeline/types'

const PROJECT_ID = '55555555-5555-4555-8555-555555555555'
const VOICE = DEFAULT_GLOBAL_CONFIG.voices.defaultVoice

// Fixture resolve thật (ticket 05 — sections đầy đủ từ CODE defaults)
const CONFIG: ResolvedProjectConfig = {
	...resolveProjectConfig(DEFAULT_GLOBAL_CONFIG, { config: null }),
	voice: VOICE
}

const SUBTITLES: SubtitlesFile = {
	segments: [
		{ id: 'seg-001', textFinal: 'Xin chào mọi người, chúng ta bắt đầu nhé', timeBudget: 2.8 },
		{ id: 'seg-002', textFinal: 'Phần tiếp theo đi vào chi tiết', timeBudget: 3.8 }
	],
	cues: [
		{ id: 'cue-001', segmentId: 'seg-001', text: 'x', lines: ['x'], start: 0.1, end: 1.6, cps: 1, flags: [] },
		{ id: 'cue-002', segmentId: 'seg-001', text: 'y', lines: ['y'], start: 1.6, end: 2.9, cps: 1, flags: [] },
		{ id: 'cue-003', segmentId: 'seg-002', text: 'z', lines: ['z'], start: 3.2, end: 7.0, cps: 1, flags: [] }
	]
}

// Word timestamps — speech window seg-001 [0.1, 2.9], seg-002 [3.2, 7.0]
const TRANSCRIPT: Transcript = {
	language: 'zh',
	duration: 11.0,
	segments: [
		{
			id: 'seg-001',
			start: 0.1,
			end: 2.9,
			text: 'x',
			speakerId: null,
			words: [
				{ text: 'w0', start: 0.1, end: 1.4, punctuation: '', confidence: 1 },
				{ text: 'w1', start: 1.5, end: 2.9, punctuation: '', confidence: 1 }
			]
		},
		{
			id: 'seg-002',
			start: 3.2,
			end: 7.0,
			text: 'y',
			speakerId: null,
			words: [
				{ text: 'w0', start: 3.2, end: 5.0, punctuation: '', confidence: 1 },
				{ text: 'w1', start: 5.1, end: 7.0, punctuation: '', confidence: 1 }
			]
		}
	]
}

const METADATA: MetadataFile = {
	input: { filename: 'input.mp4', sizeBytes: 1, container: 'mp4' },
	duration: 11.0,
	video: { codec: 'h264', width: 854, height: 480, fps: 30, pixFmt: 'yuv420p' },
	audio: { codec: 'aac', sampleRate: 44100, channels: 2, streamIndex: 0 }
}

let tempDir = ''

beforeEach(async () => {
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-dubchain-'))
	process.env.PROJECTS_DIR = tempDir
})

afterEach(async () => {
	delete process.env.PROJECTS_DIR
	await rm(tempDir, { recursive: true, force: true })
})

function makeCtx(stageId: StageContext['stageId']): StageContext {
	return {
		projectId: PROJECT_ID,
		stageId,
		projectDir: path.join(tempDir, PROJECT_ID),
		global: structuredClone(DEFAULT_GLOBAL_CONFIG),
		config: CONFIG,
		publishLog: () => {},
		publishProgress: () => {},
		setPhase: async () => {},
		setPid: async () => {}
	}
}

describe('integration dub chain plan → tts → fit (Piper thật)', () => {
	test('subtitles fixture thật → 3 artifacts dub khớp nhau end-to-end', async () => {
		await writeSubtitles(PROJECT_ID, SUBTITLES)
		await Bun.write(path.join(tempDir, PROJECT_ID, 'transcript.json'), JSON.stringify(TRANSCRIPT))
		await Bun.write(metadataPath(PROJECT_ID), JSON.stringify(METADATA))

		// ── dub_plan — pure compute
		await dubPlanStage.run(makeCtx('dub_plan'))
		const plan = await readDubPlan(PROJECT_ID)
		expect(plan!.units).toHaveLength(2)
		expect(plan!.units[0].window).toEqual({ start: 0.1, end: 2.9 })
		expect(plan!.units[0].cueIds).toEqual(['cue-001', 'cue-002'])
		expect(plan!.units[1].cueIds).toEqual(['cue-003'])
		// lines per cue (dub-rhythm 01) — 1 cue = 1 line đọc
		expect(plan!.units[0].lines.map((l) => l.cueId)).toEqual(['cue-001', 'cue-002'])
		expect(plan!.units[1].lines.map((l) => l.cueId)).toEqual(['cue-003'])

		// ── dub_tts — Piper thật (model cached OS cache)
		await dubTtsStage.run(makeCtx('dub_tts'))
		const manifest = await readDubTtsManifest(PROJECT_ID)
		expect(manifest!.units).toHaveLength(3) // PER LINE — 3 cue = 3 line
		for (const entry of manifest!.units) {
			expect(entry.file).toMatch(/^u-00[12]-[12]-[0-9a-f]{8}\.wav$/)
			// giọng đọc thật sau trim silence biên (dub-sync): text 1 ký tự + margin trim
			expect(entry.realDur).toBeGreaterThan(0.15)
			expect(entry.voice).toBe(VOICE)
		}

		// ── dub_fit — ffmpeg thật
		await dubFitStage.run(makeCtx('dub_fit'))
		const report = await readDubFitReport(PROJECT_ID)
		expect(report!.units).toHaveLength(2) // per unit — lines con nằm trong entry
		for (let i = 0; i < 2; i++) {
			expect(report!.units[i].unitId).toBe(plan!.units[i].unitId)
			expect(report!.units[i].lines).toHaveLength(plan!.units[i].lines.length)
			for (const line of report!.units[i].lines) {
				const manifestEntry = manifest!.units.find((m) => m.cueId === line.cueId)!
				expect(line.realDur).toBeCloseTo(manifestEntry.realDur, 6)
				expect(line.fittedDur).toBeGreaterThan(0)
				expect(line.fittedDur).toBeLessThanOrEqual(line.realDur + 0.001)
				// placed interval hợp lệ trên timeline (không overlap line trước trong unit)
				expect(line.start).toBeGreaterThanOrEqual(0)
				expect(line.end).toBeCloseTo(line.start + line.fittedDur, 6)
			}
		}

		// vocal-fitted.wav — full-length bằng duration video, chuẩn mono s16le 44.1k
		const probe = await probeMediaJson(dubVocalFittedPath(PROJECT_ID))
		expect(probe.exitCode).toBe(0)
		expect(probe.json?.streams?.[0]).toMatchObject({ codec_name: 'pcm_s16le', sample_rate: '44100', channels: 1 })
		expect(parseFloat(probe.json?.streams?.[0]?.duration ?? '0')).toBeCloseTo(11.0, 1)

		// dub/tts dir == manifest (không rác)
		const dirEntries = await readdir(dubTtsDir(PROJECT_ID))
		expect(dirEntries.sort()).toEqual(['manifest.json', ...manifest!.units.map((e) => e.file)].sort())
	}, 240_000)
})
