// Tests executor dub_plan (ticket 07 — spec §4.8): phase 'plan', pure compute
// — fail chỉ khi input thiếu (subtitles.json / transcript.json) → HALT + error
// phase 'plan'. Artifact dub/plan.json đúng shape chốt. Phần thuật toán nằm ở
// pipeline/dub-plan.ts (test riêng) — ở đây test IO + contract executor.
import { mkdtemp, rm } from 'node:fs/promises'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { DEFAULT_GLOBAL_CONFIG, resolveProjectConfig, type ResolvedProjectConfig } from '@api/config/global-config'
import { dubPlanPath, readDubPlan, readTranscript, subtitlesPath, transcriptPath, writeSubtitles } from '@api/pipeline/artifacts'
import type { StageContext } from '@api/pipeline/engine'
import type { SubtitlesFile, Transcript } from '@api/pipeline/types'
import { dubPlanStage } from '@api/pipeline/stages/dub-plan'

const PROJECT_ID = '22222222-2222-4222-8222-222222222222'

// Fixture resolve thật (ticket 05 — sections đầy đủ từ CODE defaults)
const CONFIG: ResolvedProjectConfig = resolveProjectConfig(DEFAULT_GLOBAL_CONFIG, { config: null })

const SUBTITLES: SubtitlesFile = {
	segments: [
		{ id: 'seg-001', textFinal: 'Câu đầu đủ dài', timeBudget: 3.0 },
		{ id: 'seg-002', textFinal: 'ngắn cuối', timeBudget: 0.4 }
	],
	cues: [
		{ id: 'cue-001', segmentId: 'seg-001', text: 'x', lines: ['x'], start: 0, end: 3, cps: 1, flags: [] },
		{ id: 'cue-002', segmentId: 'seg-002', text: 'y', lines: ['y'], start: 3.1, end: 3.5, cps: 1, flags: [] }
	]
}

const TRANSCRIPT: Transcript = {
	language: 'zh',
	duration: 3.5,
	segments: [
		{
			id: 'seg-001',
			start: 0,
			end: 3,
			text: 'x',
			speakerId: null,
			words: [
				{ text: 'a', start: 0.1, end: 1.4, punctuation: '', confidence: 1 },
				{ text: 'b', start: 1.6, end: 2.9, punctuation: '', confidence: 1 }
			]
		},
		{
			id: 'seg-002',
			start: 3.1,
			end: 3.5,
			text: 'y',
			speakerId: null,
			words: [{ text: 'c', start: 3.1, end: 3.5, punctuation: '', confidence: 1 }]
		}
	]
}

let tempDir = ''
let phases: string[]

beforeEach(async () => {
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-dubplan-'))
	process.env.PROJECTS_DIR = tempDir
	phases = []
})

afterEach(async () => {
	delete process.env.PROJECTS_DIR
	await rm(tempDir, { recursive: true, force: true })
})

function makeCtx(): StageContext {
	return {
		projectId: PROJECT_ID,
		stageId: 'dub_plan',
		projectDir: path.join(tempDir, PROJECT_ID),
		global: structuredClone(DEFAULT_GLOBAL_CONFIG),
		config: CONFIG,
		publishLog: () => {},
		publishProgress: () => {},
		setPhase: async (p) => {
			phases.push(p)
		},
		setPid: async () => {}
	}
}

async function seedInputs(subtitles: SubtitlesFile | null, transcript: Transcript | null): Promise<void> {
	if (subtitles) await writeSubtitles(PROJECT_ID, subtitles)
	if (transcript) await Bun.write(transcriptPath(PROJECT_ID), JSON.stringify(transcript))
}

describe('dub_plan executor', () => {
	test('happy path → dub/plan.json đúng shape; phase plan; merge cuối giữ nguyên', async () => {
		await seedInputs(SUBTITLES, TRANSCRIPT)
		await dubPlanStage.run(makeCtx())

		expect(phases).toEqual(['plan'])
		const plan = await readDubPlan(PROJECT_ID)
		expect(plan).not.toBeNull()
		expect(plan!.units).toHaveLength(2) // unit cuối ngắn, không có kế → giữ nguyên
		expect(plan!.units[0]).toMatchObject({
			unitId: 'u-001',
			segmentIds: ['seg-001'],
			text: 'Câu đầu đủ dài',
			window: { start: 0.1, end: 2.9 },
			cueIds: ['cue-001']
		})
		expect(typeof plan!.units[0].estDur).toBe('number')
		expect(plan!.units[1].unitId).toBe('u-002')
		// JSON trên disk parse đúng shape chốt (không field lạ)
		const raw = JSON.parse(await Bun.file(dubPlanPath(PROJECT_ID)).text())
		expect(Object.keys(raw.units[0]).sort()).toEqual([
			'cueIds',
			'estDur',
			'flags',
			'lines',
			'segmentIds',
			'text',
			'unitId',
			'window'
		])
		// lines per cue (dub-rhythm 01) — text = cue.text, window = cue timing
		expect(plan!.units[0].lines).toEqual([{ cueId: 'cue-001', text: 'x', window: { start: 0, end: 3 } }])
	})

	test('subtitles.json thiếu → throw phase plan (HALT — engine ghi errors/dub_plan.json)', async () => {
		await seedInputs(null, TRANSCRIPT)
		expect(dubPlanStage.run(makeCtx())).rejects.toMatchObject({ phase: 'plan' })
		await expect(readDubPlan(PROJECT_ID)).resolves.toBeNull()
	})

	test('transcript.json thiếu → throw phase plan', async () => {
		await seedInputs(SUBTITLES, null)
		expect(dubPlanStage.run(makeCtx())).rejects.toMatchObject({ phase: 'plan' })
	})

	test('segment có trong subtitles nhưng thiếu trong transcript → throw (không thể đặt audio)', async () => {
		const truncated: Transcript = { ...TRANSCRIPT, segments: [TRANSCRIPT.segments[0]] }
		await seedInputs(SUBTITLES, truncated)
		expect(dubPlanStage.run(makeCtx())).rejects.toMatchObject({ phase: 'plan' })
	})

	test('subtitles rỗng → plan 0 units — done hợp lệ (precedent ticket 05/06)', async () => {
		const empty: SubtitlesFile = { segments: [], cues: [] }
		const emptyTranscript: Transcript = { language: 'zh', duration: 0, segments: [] }
		await seedInputs(empty, emptyTranscript)
		await dubPlanStage.run(makeCtx())
		const plan = await readDubPlan(PROJECT_ID)
		expect(plan!.units).toEqual([])
	})
})
