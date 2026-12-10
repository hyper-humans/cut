// Re-entry scenario suite (ticket 09 — pipeline-step-spec §7 "Scenarios re-entry"
// + §6 fail semantics). Engine THẬT (evaluate, dispatch, gate plumbing, cache
// keys, error files) + seam `STAGE_EXECUTORS` (registry mutable có chủ ý):
// executor giả ghi đúng output artifacts của stage, content theo số lần chạy —
// stage re-run → content đổi → fingerprint downstream đổi tự nhiên đúng §7.
// Mỗi scenario assert đúng cache key behavior: cái gì re-run, cái gì không,
// gate có quay lại awaiting-review hay không. KHÔNG spawn thật (ffmpeg/demucs/
// LLM/TTS) — fixtures tối thiểu, suite chạy nhanh cho CI.
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { eq, like } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { db } from '../../../db'
import { projects, stageStates, type GateState, type ProjectConfigData, type StageStatus } from '../../../db/schema'
import { readSubtitles, readTerms, writeTerms, writeViSrt } from '@api/pipeline/artifacts'
import { clearProjectBusForTests } from '@api/pipeline/events'
import { stageOutputs, STAGE_IDS, type StageId } from '@api/pipeline/graph'
import {
	activeRunExists,
	evaluate,
	evaluateAndDispatchAfter,
	resetEngineForTests,
	runStage,
	setGateState,
	startPipeline,
	waitForIdle,
	type StageExecutor
} from '@api/pipeline/engine'
import { STAGE_EXECUTORS } from '@api/pipeline/stages/registry'
import { serializeViSrt } from '@api/pipeline/pure/serialize-srt'
import { themeJsonContent } from '@api/__tests__/pipeline/theme-fixture.test-helper'

// ── Setup: temp project dir + DB rows riêng (cleanup theo id — không TRUNCATE) ─

let tempDir: string
let runPrefix: string
const projectRowIds: string[] = []

beforeEach(async () => {
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-reentry-'))
	process.env.PROJECTS_DIR = tempDir
	runPrefix = `hypercut-re-${crypto.randomUUID().slice(0, 8)}-`
	resetEngineForTests()
	clearProjectBusForTests()
})

afterEach(async () => {
	restoreExecutors()
	for (const id of projectRowIds) await db.delete(projects).where(eq(projects.id, id))
	await db.delete(projects).where(like(projects.name, `${runPrefix}%`))
	projectRowIds.length = 0
	delete process.env.PROJECTS_DIR
	await rm(tempDir, { recursive: true, force: true })
	resetEngineForTests()
	clearProjectBusForTests()
})

// ── Fake executors qua seam registry ──────────────────────────────────────────

// Lần chạy của từng stage — content artifact `${stage}#run-${n}` → re-run ghi
// content mới (fingerprint downstream đổi), không chạy thì giữ nguyên.
type CallState = { calls: Record<StageId, number> }

const executorOriginals = new Map<StageId, StageExecutor>()

function fakeExecutor(stage: StageId, state: CallState, fail?: { phase: string; message: string }): StageExecutor {
	return {
		run: async (ctx) => {
			state.calls[stage] = (state.calls[stage] ?? 0) + 1
			const n = state.calls[stage]
			if (fail) throw Object.assign(new Error(fail.message), { phase: fail.phase })
			for (const rel of stageOutputs(stage)) {
				const abs = path.join(ctx.projectDir, rel)
				await mkdir(path.dirname(abs), { recursive: true })
				// build_subtitles ghi subtitles.json ĐÚNG SHAPE (approve subs helper
				// serialize cues từ nó — như route thật); text mang marker run để
				// vi.srt regenerate đổi theo lần chạy (mux_sub key đổi như thật).
				if (stage === 'build_subtitles' && rel === 'subtitles.json') {
					const subs = {
						segments: [{ id: 'seg-001', textFinal: `textFinal lần ${n}` }],
						cues: [
							{
								id: 'cue-001',
								segmentId: 'seg-001',
								text: `phụ đề lần ${n}`,
								lines: [`phụ đề lần ${n}`],
								start: 0,
								end: 1,
								cps: 5,
								flags: []
							}
						]
					}
					await writeFile(abs, JSON.stringify(subs))
					continue
				}
				// theme.json JSON hợp lệ + content theo run — cache key translate
				// (translate-quality 04) + build_subtitles (translate-quality 05)
				// fingerprintJson(theme.json): re-run → Theme đổi → downstream
				// re-run như thật
				if (stage === 'extract_terms' && rel === 'theme.json') {
					await writeFile(abs, themeJsonContent(`Theme lần ${n}`))
					continue
				}
				await writeFile(abs, `${stage}#run-${n}`)
			}
		}
	}
}

// Thay cả 11 executor bằng fake (ghi đè entry registry — seam có chủ ý);
// restore trong afterEach. `failAt` dựng 1 stage luôn throw (scenario HALT).
function installFakeExecutors(state: CallState, failAt?: { stage: StageId; phase: string; message: string }): void {
	for (const stage of STAGE_IDS) {
		if (!executorOriginals.has(stage)) executorOriginals.set(stage, STAGE_EXECUTORS[stage])
		const fail = failAt && failAt.stage === stage ? { phase: failAt.phase, message: failAt.message } : undefined
		STAGE_EXECUTORS[stage] = fakeExecutor(stage, state, fail)
	}
}

function restoreExecutors(): void {
	for (const [stage, executor] of executorOriginals) STAGE_EXECUTORS[stage] = executor
	executorOriginals.clear()
}

// ── Helpers DB + disk ──────────────────────────────────────────────────────────

async function createProject(config?: ProjectConfigData): Promise<string> {
	const [row] = await db
		.insert(projects)
		.values({ name: `${runPrefix}${crypto.randomUUID().slice(0, 8)}`, status: 'ready', config: config ?? null })
		.returning()
	projectRowIds.push(row.id)
	const dir = dirOf(row.id)
	await mkdir(dir, { recursive: true })
	await writeFile(path.join(dir, 'input.mp4'), 'video-input')
	return row.id
}

const dirOf = (pid: string) => path.join(tempDir, pid)

async function readStates(
	pid: string
): Promise<Record<string, { status: StageStatus; phase: string | null; cacheKey: string | null }>> {
	const rows = await db.select().from(stageStates).where(eq(stageStates.projectId, pid))
	const map: Record<string, { status: StageStatus; phase: string | null; cacheKey: string | null }> = {}
	for (const r of rows) map[r.stageId] = { status: r.status, phase: r.phase, cacheKey: r.cacheKey }
	return map
}

async function gateStatesOf(pid: string): Promise<{ termbase: GateState | null; subs: GateState | null }> {
	const [row] = await db
		.select({ termbaseGate: projects.termbaseGate, subsGate: projects.subsGate })
		.from(projects)
		.where(eq(projects.id, pid))
	return { termbase: row?.termbaseGate ?? null, subs: row?.subsGate ?? null }
}

// PATCH project config (mô phỏng route PATCH /projects/:id/config — merge 1
// cấp + evaluateAndDispatchAfter; run đang active → dispatch ngay, không
// active → chỉ evaluate, ready chờ run)
async function patchProjectConfig(pid: string, patch: ProjectConfigData): Promise<void> {
	const [row] = await db.select({ config: projects.config }).from(projects).where(eq(projects.id, pid))
	await db
		.update(projects)
		.set({ config: { ...row?.config, ...patch } })
		.where(eq(projects.id, pid))
	await evaluateAndDispatchAfter(pid)
}

// Approve termbase (mô phỏng route POST /gates/termbase/approve: ghi terms.json
// version 1 → gate approved → evaluate; run không active → chỉ evaluate)
async function approveTermbase(pid: string): Promise<void> {
	await writeTerms(pid, { version: 1, entries: [] })
	await setGateState(pid, 'termbase', 'approved')
	await evaluateAndDispatchAfter(pid)
}

// Approve subs (mô phỏng route POST /gates/subs/approve: regenerate vi.srt từ
// cues đã approve → gate approved → evaluate)
async function approveSubs(pid: string): Promise<void> {
	const subs = await readSubtitles(pid)
	expect(subs).not.toBeNull()
	await writeViSrt(pid, serializeViSrt(subs!.cues))
	await setGateState(pid, 'subs', 'approved')
	await evaluateAndDispatchAfter(pid)
}

// PATCH terms sau approval (mô phỏng route PATCH /projects/:id/terms —
// version++ một bước, KHÔNG duyệt lại gate)
async function patchTermsAppendEntry(pid: string): Promise<number> {
	const existing = await readTerms(pid)
	expect(existing).not.toBeNull()
	const version = existing!.version + 1
	await writeTerms(pid, { version, entries: [...existing!.entries, { word: '江湖', vi: 'giang hồ' }] })
	await evaluateAndDispatchAfter(pid)
	return version
}

// Đến lượt gate thì approve + chạy tiếp — đủ 3 đợt run như user thật điều khiển
async function runFullPipeline(pid: string): Promise<void> {
	expect((await startPipeline(pid)).ok).toBe(true)
	await waitForIdle(pid) // đợt 1: tới termbase gate
	expect((await gateStatesOf(pid)).termbase).toBe('awaiting-review')
	await approveTermbase(pid)
	expect((await startPipeline(pid)).ok).toBe(true)
	await waitForIdle(pid) // đợt 2: tới subs gate
	expect((await gateStatesOf(pid)).subs).toBe('awaiting-review')
	await approveSubs(pid)
	expect((await startPipeline(pid)).ok).toBe(true)
	await waitForIdle(pid) // đợt 3: fan-out chạy tới hết
}

async function callsDelta(before: CallState['calls'], after: CallState['calls']): Promise<Record<string, number>> {
	const delta: Record<string, number> = {}
	for (const stage of STAGE_IDS) delta[stage] = (after[stage] ?? 0) - (before[stage] ?? 0)
	return delta
}

async function mtimeNs(pid: string, rel: string): Promise<string> {
	const s = await stat(path.join(dirOf(pid), rel), { bigint: true })
	return s.mtimeNs.toString()
}

// ── Scenario 1 — Bật dub sau (spec §7): chỉ dub chain + mux_dub chạy, không ────
// redo stage trước, không duyệt lại gate (subs gate vẫn approved).

describe('scenario: bật dub sau (subs-only → outputs.dub = true)', () => {
	test('không redo gì — chỉ dub_plan → dub_tts → dub_fit → mux_dub chạy; gate vẫn approved', async () => {
		const state: CallState = { calls: {} as Record<StageId, number> }
		installFakeExecutors(state)
		const pid = await createProject({ outputs: { subtitles: true, dub: false } })
		await runFullPipeline(pid)

		const afterSubsOnly = await readStates(pid)
		expect(afterSubsOnly.mux_sub?.status).toBe('done')
		for (const stage of ['dub_plan', 'dub_tts', 'dub_fit', 'mux_dub'] as StageId[]) {
			expect(afterSubsOnly[stage]?.status, stage).toBe('skipped')
		}
		expect((await gateStatesOf(pid)).subs).toBe('approved')
		const before = { calls: { ...state.calls } }

		// PATCH outputs.dub = true (run không active → chỉ evaluate — ready chờ run)
		await patchProjectConfig(pid, { outputs: { dub: true } })
		let states = await readStates(pid)
		// dub_plan đủ điều kiện ngay; dub_tts/dub_fit/mux_dub chờ dep chạy xong
		expect(states.dub_plan?.status).toBe('ready')
		expect(states.dub_tts?.status).toBe('blocked')
		expect(states.dub_fit?.status).toBe('blocked')
		expect(states.mux_dub?.status).toBe('blocked')
		// subs gate KHÔNG quay lại awaiting — gate vẫn approved trên cùng bộ cue
		expect((await gateStatesOf(pid)).subs).toBe('approved')

		expect((await startPipeline(pid)).ok).toBe(true)
		await waitForIdle(pid)

		const delta = await callsDelta(before.calls, state.calls)
		for (const stage of ['demux', 'separate', 'transcribe', 'extract_terms', 'translate', 'build_subtitles', 'mux_sub'] as StageId[]) {
			expect(delta[stage], `không redo ${stage}`).toBe(0)
		}
		for (const stage of ['dub_plan', 'dub_tts', 'dub_fit', 'mux_dub'] as StageId[]) {
			expect(delta[stage], `${stage} chạy đúng 1 lần`).toBe(1)
		}
		states = await readStates(pid)
		for (const stage of STAGE_IDS) expect(states[stage]?.status, stage).toBe('done')
		expect((await gateStatesOf(pid)).subs).toBe('approved')
		expect((await gateStatesOf(pid)).termbase).toBe('approved')
		expect(await Bun.file(path.join(dirOf(pid), 'dub.mp4')).exists()).toBe(true)
		expect(activeRunExists(pid)).toBe(false)
	})
})

// ── Scenario 2 — Đổi stylePrompt (spec §7): build_subtitles re-run → subs ──────
// gate quay lại awaiting-review → approve → vi.srt regenerate → mux_sub re-run;
// dub chain re-run theo cache key riêng (subtitles.json approved đổi).

describe('scenario: đổi stylePrompt → build_subtitles re-run + subs gate lại', () => {
	test('chỉ build_subtitles chạy trước gate; approve → fan-out + dub chain re-run theo key riêng', async () => {
		const state: CallState = { calls: {} as Record<StageId, number> }
		installFakeExecutors(state)
		const pid = await createProject() // outputs mặc định cả 2 bật
		await runFullPipeline(pid)
		const before = { calls: { ...state.calls } }
		const srtBefore = await readFile(path.join(dirOf(pid), 'vi.srt'), 'utf8')
		const subMp4Before = await mtimeNs(pid, 'sub.mp4')

		// PATCH stylePrompt (nằm trong cache key build_subtitles, KHÔNG nằm trong
		// key mux_sub/dub_plan — downstream chỉ re-run khi artifact đầu vào đổi)
		await patchProjectConfig(pid, { stylePrompt: 'văn phong trẻ trung' })
		let states = await readStates(pid)
		expect(states.build_subtitles?.status).toBe('ready') // key lệch → ready
		expect(states.mux_sub?.status).toBe('done') // vi.srt chưa đổi → key còn khớp
		expect(states.dub_plan?.status).toBe('done')
		expect((await gateStatesOf(pid)).subs).toBe('approved') // chưa re-run → gate chưa quay lại

		expect((await startPipeline(pid)).ok).toBe(true)
		await waitForIdle(pid)

		let delta = await callsDelta(before.calls, state.calls)
		expect(delta.build_subtitles).toBe(1)
		for (const stage of STAGE_IDS) {
			if (stage === 'build_subtitles') continue
			expect(delta[stage], `chưa tới lượt ${stage}`).toBe(0)
		}
		// build_subtitles re-run done → gate plumbing quay subs gate về awaiting
		expect((await gateStatesOf(pid)).subs).toBe('awaiting-review')
		states = await readStates(pid)
		expect(states.mux_sub?.status).toBe('blocked') // gate dominance — dù key đã lệch
		expect(states.dub_plan?.status).toBe('blocked')

		// approve → vi.srt regenerate từ cues mới → fan-out + dub chain re-run
		await approveSubs(pid)
		expect((await startPipeline(pid)).ok).toBe(true)
		await waitForIdle(pid)

		delta = await callsDelta(before.calls, state.calls)
		expect(delta.translate).toBe(0) // translation không đổi — key khớp
		expect(delta.mux_sub).toBe(1) // vi.srt mới → key đổi
		for (const stage of ['dub_plan', 'dub_tts', 'dub_fit', 'mux_dub'] as StageId[]) {
			expect(delta[stage], `${stage} re-run theo key riêng`).toBe(1)
		}
		for (const stage of ['demux', 'separate', 'transcribe', 'extract_terms', 'translate'] as StageId[]) {
			expect(delta[stage], `không redo ${stage}`).toBe(0)
		}
		const srtAfter = await readFile(path.join(dirOf(pid), 'vi.srt'), 'utf8')
		expect(srtAfter).not.toBe(srtBefore) // derivation regenerate đúng nội dung mới
		expect(await mtimeNs(pid, 'sub.mp4')).not.toBe(subMp4Before) // mux_sub ghi đè in-place
		const states2 = await readStates(pid)
		for (const stage of STAGE_IDS) expect(states2[stage]?.status, stage).toBe('done')
	})
})

// ── Scenario 3 — Sửa termbase sau approval (spec §7): terms.version++ → ────────
// translate re-run → build_subtitles → subs gate lại → downstream theo cache key.

describe('scenario: sửa termbase sau approval → cascade theo terms.version', () => {
	test('translate + build_subtitles re-run tới gate; approve → fan-out re-run; upstream không đụng', async () => {
		const state: CallState = { calls: {} as Record<StageId, number> }
		installFakeExecutors(state)
		const pid = await createProject()
		await runFullPipeline(pid)
		const before = { calls: { ...state.calls } }

		const version = await patchTermsAppendEntry(pid) // version++ + evaluate
		expect(version).toBe(2)
		let states = await readStates(pid)
		expect(states.translate?.status).toBe('ready') // key hash(transcript, version, entry) đổi
		expect(states.build_subtitles?.status).toBe('done') // translation.json chưa đổi → key khớp
		expect((await gateStatesOf(pid)).termbase).toBe('approved') // edit KHÔNG duyệt lại gate

		expect((await startPipeline(pid)).ok).toBe(true)
		await waitForIdle(pid)

		let delta = await callsDelta(before.calls, state.calls)
		expect(delta.translate).toBe(1)
		expect(delta.build_subtitles).toBe(1) // translation mới → key build_subtitles đổi
		for (const stage of ['demux', 'separate', 'transcribe', 'extract_terms', 'mux_sub', 'dub_plan', 'dub_tts', 'dub_fit', 'mux_dub'] as StageId[]) {
			expect(delta[stage], `chưa tới lượt ${stage}`).toBe(0)
		}
		expect((await gateStatesOf(pid)).subs).toBe('awaiting-review') // gate lại
		expect((await gateStatesOf(pid)).termbase).toBe('approved') // termbase KHÔNG quay lại

		await approveSubs(pid)
		expect((await startPipeline(pid)).ok).toBe(true)
		await waitForIdle(pid)

		delta = await callsDelta(before.calls, state.calls)
		expect(delta.mux_sub).toBe(1) // vi.srt mới
		for (const stage of ['dub_plan', 'dub_tts', 'dub_fit', 'mux_dub'] as StageId[]) {
			expect(delta[stage], `${stage} re-run`).toBe(1)
		}
		const states2 = await readStates(pid)
		for (const stage of STAGE_IDS) expect(states2[stage]?.status, stage).toBe('done')
	})
})

// ── Scenario 4 — Re-run stage ghi đè artifact in-place (không version cũ) + ────
// error file xoá khi re-run thành công (spec §2.1 + §7).

describe('scenario: re-run ghi đè in-place + error file xoá khi thành công', () => {
	test('demux fail → error file; re-run thành công → artifact ghi đè, errors/ rỗng, không file version cũ', async () => {
		const state: CallState = { calls: {} as Record<StageId, number> }
		installFakeExecutors(state, { stage: 'demux', phase: 'extract', message: 'ffmpeg thoát mã 1' })
		const pid = await createProject()
		expect((await startPipeline(pid)).ok).toBe(true)
		await waitForIdle(pid)

		let states = await readStates(pid)
		expect(states.demux?.status).toBe('failed')
		expect(states.demux?.phase).toBe('extract')
		expect(await Bun.file(path.join(dirOf(pid), 'errors', 'demux.json')).exists()).toBe(true)
		expect(states.separate?.status).toBe('blocked') // HALT — thiếu input

		// executor "sửa xong" (user re-run sau khi khắc phục) — demux thành công
		installFakeExecutors(state)
		expect((await runStage(pid, 'demux')).ok).toBe(true)
		await waitForIdle(pid)

		states = await readStates(pid)
		expect(states.demux?.status).toBe('done')
		// Error log xoá khi re-run thành công — không giữ history (§2.1)
		expect(await Bun.file(path.join(dirOf(pid), 'errors', 'demux.json')).exists()).toBe(false)
		// Ghi đè in-place: đúng path chuẩn, content lần 2, không file version cũ.
		// Cascade vẫn chạy tiếp như thường (downstream artifact xuất hiện thêm —
		// đề phòng: assert không có file mang tên version/backup nào).
		for (const rel of stageOutputs('demux')) {
			expect(await readFile(path.join(dirOf(pid), rel), 'utf8')).toBe(`demux#run-2`)
		}
		const top = await readdir(dirOf(pid))
		expect(top.filter((f) => /(~|\.old|\.bak|\.v\d+|version)/.test(f))).toEqual([])
		expect((await readdir(path.join(dirOf(pid), 'errors'))).sort()).toEqual([])
		// cascade vẫn chạy tiếp như thường — tới termbase gate rồi dừng
		expect(states.extract_terms?.status).toBe('done')
		expect((await gateStatesOf(pid)).termbase).toBe('awaiting-review')
	})
})

// ── Scenario 5 — Fail HALT đúng nhánh (spec §6): dub_fit fail → mux_dub ────────
// blocked, nhưng nhánh độc lập mux_sub vẫn chạy ra sub.mp4.

describe('scenario: fail dub_fit → mux_dub blocked, mux_sub vẫn ra sub.mp4', () => {
	test('nhánh độc lập không phụ thuộc vẫn chạy; downstream của failed không bao giờ ready', async () => {
		const state: CallState = { calls: {} as Record<StageId, number> }
		installFakeExecutors(state, {
			stage: 'dub_fit',
			phase: 'fit',
			message: 'ffmpeg filter_complex thất bại'
		})
		const pid = await createProject()
		await runFullPipeline(pid) // dub_fit fail trong đợt fan-out — không cản mux_sub

		const states = await readStates(pid)
		expect(states.dub_plan?.status).toBe('done')
		expect(states.dub_tts?.status).toBe('done')
		expect(states.dub_fit?.status).toBe('failed')
		expect(states.dub_fit?.phase).toBe('fit')
		expect(states.mux_sub?.status).toBe('done') // nhánh độc lập vẫn ra file
		expect(await Bun.file(path.join(dirOf(pid), 'sub.mp4')).exists()).toBe(true)
		expect(states.mux_dub?.status).toBe('blocked') // thiếu vocal-fitted — không bao giờ ready
		expect(await Bun.file(path.join(dirOf(pid), 'dub.mp4')).exists()).toBe(false)
		const error = JSON.parse(await readFile(path.join(dirOf(pid), 'errors', 'dub_fit.json'), 'utf8')) as {
			stage: string
			phase: string
			message: string
		}
		expect(error.stage).toBe('dub_fit')
		expect(error.phase).toBe('fit')
		expect(activeRunExists(pid)).toBe(false)

		// "khắc phục xong" → re-run đúng dub_fit → chỉ nó + mux_dub chạy
		const before = { calls: { ...state.calls } }
		installFakeExecutors(state)
		expect((await runStage(pid, 'dub_fit')).ok).toBe(true)
		await waitForIdle(pid)
		const delta = await callsDelta(before.calls, state.calls)
		expect(delta.dub_fit).toBe(1)
		expect(delta.mux_dub).toBe(1) // cascade — dep vừa fulfilled + edge mux_sub done
		expect(delta.mux_sub).toBe(0)
		expect(await Bun.file(path.join(dirOf(pid), 'dub.mp4')).exists()).toBe(true)
		expect(await Bun.file(path.join(dirOf(pid), 'errors', 'dub_fit.json')).exists()).toBe(false)
	})
})

// ── Scenario 6 — Key khớp → không re-run (spec §7): evaluate lại + start lại ───
// → spy executor 0 call, artifact mtime giữ nguyên.

describe('scenario: key khớp → không re-run (spy calls + mtime giữ nguyên)', () => {
	test('evaluate lại không đụng gì; startPipeline khi mọi key khớp → 0 executor call', async () => {
		const state: CallState = { calls: {} as Record<StageId, number> }
		installFakeExecutors(state)
		const pid = await createProject()
		await runFullPipeline(pid)

		const watched = [
			...stageOutputs('demux'),
			...stageOutputs('separate'),
			...stageOutputs('transcribe'),
			...stageOutputs('extract_terms'),
			...stageOutputs('translate'),
			...stageOutputs('build_subtitles'),
			...stageOutputs('mux_sub'),
			...stageOutputs('dub_plan'),
			'dub/tts/manifest.json',
			...stageOutputs('dub_fit'),
			...stageOutputs('mux_dub')
		]
		const mtimesBefore: Record<string, string> = {}
		for (const rel of watched) mtimesBefore[rel] = await mtimeNs(pid, rel)
		const before = { calls: { ...state.calls } }

		// evaluate lại thuần (không run): statuses giữ done, không artifact đổi
		const result = await evaluate(pid)
		expect(result).not.toBeNull()
		for (const stage of STAGE_IDS) expect(result!.statuses.get(stage)?.status, stage).toBe('done')
		expect(await callsDelta(before.calls, state.calls)).toEqual(
			Object.fromEntries(STAGE_IDS.map((s) => [s, 0]))
		)

		// startPipeline khi mọi key khớp → không dispatch gì, run kết thúc ngay
		expect((await startPipeline(pid)).ok).toBe(true)
		await waitForIdle(pid)
		const delta = await callsDelta(before.calls, state.calls)
		for (const stage of STAGE_IDS) expect(delta[stage], `không re-run ${stage}`).toBe(0)
		for (const rel of watched) {
			expect(await mtimeNs(pid, rel), `mtime giữ nguyên: ${rel}`).toBe(mtimesBefore[rel])
		}
		expect(activeRunExists(pid)).toBe(false)
		const states = await readStates(pid)
		for (const stage of STAGE_IDS) expect(states[stage]?.status, stage).toBe('done')
	})
})

// ── Scenario 7 — Theme đổi → translate ready lại (spec §4.5 revise, ticket 04):
// cache key translate thêm hash(theme.json) — Theme là OUTPUT của extract_terms
// nên key extract_terms KHÔNG đổi; translate re-run → translation.json mới →
// downstream cascade theo cache key như scenario 3.

describe('scenario: Theme đổi → translate re-run (cache key translate thêm hash Theme)', () => {
	test('ghi theme.json mới → translate ready, extract_terms giữ done; re-run cascade tới subs gate', async () => {
		const state: CallState = { calls: {} as Record<StageId, number> }
		installFakeExecutors(state)
		const pid = await createProject()
		await runFullPipeline(pid)
		const before = { calls: { ...state.calls } }
		const translationBefore = await readFile(path.join(dirOf(pid), 'translation.json'), 'utf8')

		// Theme mới (mô phỏng re-run extract_terms sinh Theme khác — Theme là
		// output nên không có route riêng; test ghi thẳng artifact như pattern
		// cache-key của graph.test.ts)
		await writeFile(path.join(dirOf(pid), 'theme.json'), JSON.stringify({ text: 'Theme lần 2 — thể loại khác' }))
		await evaluateAndDispatchAfter(pid)

		let states = await readStates(pid)
		expect(states.translate?.status).toBe('ready') // key hash(transcript, version, theme, entry) lệch
		expect(states.extract_terms?.status).toBe('done') // Theme là output — key extract_terms không đổi
		// ticket 05: key build_subtitles cũng chứa hash(Theme) → key lệch, nhưng
		// dep translate chưa re-run trong lượt evaluate này → blocked (chạy lại
		// ngay sau translate trong cùng run)
		expect(states.build_subtitles?.status).toBe('blocked')
		expect((await gateStatesOf(pid)).termbase).toBe('approved') // không đụng gate

		expect((await startPipeline(pid)).ok).toBe(true)
		await waitForIdle(pid)

		let delta = await callsDelta(before.calls, state.calls)
		expect(delta.translate).toBe(1) // translation.json invalidate đúng
		expect(delta.build_subtitles).toBe(1) // translation mới → key build_subtitles đổi
		for (const stage of ['demux', 'separate', 'transcribe', 'extract_terms', 'mux_sub', 'dub_plan', 'dub_tts', 'dub_fit', 'mux_dub'] as StageId[]) {
			expect(delta[stage], `chưa tới lượt ${stage}`).toBe(0)
		}
		expect((await gateStatesOf(pid)).subs).toBe('awaiting-review') // gate lại
		const translationAfter = await readFile(path.join(dirOf(pid), 'translation.json'), 'utf8')
		expect(translationAfter).not.toBe(translationBefore) // ghi đè in-place

		await approveSubs(pid)
		expect((await startPipeline(pid)).ok).toBe(true)
		await waitForIdle(pid)

		delta = await callsDelta(before.calls, state.calls)
		expect(delta.mux_sub).toBe(1) // vi.srt mới
		for (const stage of ['dub_plan', 'dub_tts', 'dub_fit', 'mux_dub'] as StageId[]) {
			expect(delta[stage], `${stage} re-run`).toBe(1)
		}
		const states2 = await readStates(pid)
		for (const stage of STAGE_IDS) expect(states2[stage]?.status, stage).toBe('done')
		expect(activeRunExists(pid)).toBe(false)
	})
})
