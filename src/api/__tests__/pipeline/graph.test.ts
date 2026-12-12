import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { DEFAULT_GLOBAL_CONFIG, resolveProjectConfig, type ResolvedProjectConfig } from '@api/config/global-config'
import {
	DEPENDENCY_EDGES,
	STAGE_IDS,
	activeDependenciesOf,
	downstreamOf,
	gatesRequiredFor,
	permitsSkip,
	stageOutputs,
	type StageId
} from '@api/pipeline/graph'

// PROJECTS_DIR không còn được đọc bởi graph (v2 bỏ fingerprint/cache key) —
// beforeEach/afterEach env guard giữ lại chỉ để phòng hàm fs lạc vào.

beforeEach(() => {
	process.env.PROJECTS_DIR = '/tmp/hypercut-graph-nonexistent'
})

afterEach(() => {
	delete process.env.PROJECTS_DIR
})

// Fixture resolve thật (ticket 05 — sections đầy đủ từ CODE defaults), override
// từng field theo need của từng case.
const config = (overrides: Partial<ResolvedProjectConfig> = {}): ResolvedProjectConfig => ({
	...resolveProjectConfig(DEFAULT_GLOBAL_CONFIG, { config: null }),
	voice: 'default-voice',
	...overrides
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

// v2 (pipeline-run-controls 02): đường đi active theo config + subtree walk cho
// re-run reset EAGER downstream.
describe('đường đi active + downstreamOf (re-run v2 subtree walk)', () => {
	test('activeDependenciesOf: edge điều kiện ON — mux_dub cần cả dub_fit lẫn mux_sub', () => {
		expect(activeDependenciesOf('mux_dub', config())).toEqual(['dub_fit', 'mux_sub'])
	})

	test('activeDependenciesOf: edge điều kiện OFF (subtitles tắt) — mux_dub chỉ cần dub_fit', () => {
		expect(activeDependenciesOf('mux_dub', config({ outputs: { subtitles: false, dub: true } }))).toEqual(['dub_fit'])
	})

	test('downstreamOf: transitive theo edge active, thứ tự topo STAGE_IDS', () => {
		expect(downstreamOf('demux', config())).toEqual(STAGE_IDS.filter((s) => s !== 'demux'))
		expect(downstreamOf('translate', config())).toEqual([
			'build_subtitles',
			'mux_sub',
			'dub_plan',
			'dub_tts',
			'dub_fit',
			'mux_dub'
		])
		expect(downstreamOf('mux_dub', config())).toEqual([])
	})

	test('downstreamOf: edge mux_sub → mux_dub CHỈ active khi subtitles bật', () => {
		expect(downstreamOf('mux_sub', config())).toEqual(['mux_dub'])
		// subtitles tắt → mux_sub cô lập (mux_dub vẫn nối dub_fit qua nhánh khác)
		expect(downstreamOf('mux_sub', config({ outputs: { subtitles: false, dub: true } }))).toEqual([])
	})

	test('downstreamOf không đếm chính stage (kể cả stage gốc) — subtree walk tự thêm', () => {
		expect(downstreamOf('dub_plan', config())).toEqual(['dub_tts', 'dub_fit', 'mux_dub'])
	})

	test('downstreamOf: downstream của stage có nhánh hội tụ — mux_dub chỉ xuất hiện 1 lần', () => {
		const result = downstreamOf('build_subtitles', config())
		expect(new Set(result).size).toBe(result.length)
		expect(result).toEqual(['mux_sub', 'dub_plan', 'dub_tts', 'dub_fit', 'mux_dub'])
	})
})
