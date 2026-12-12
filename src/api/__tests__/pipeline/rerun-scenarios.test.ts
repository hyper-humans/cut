// Re-run v2 scenario suite (pipeline-run-controls 02 — thay reentry-scenarios:
// cơ chế cache key/re-entry đã xoá, re-run là con đường DUY NHẤT chạy lại).
// Engine THẬT (evaluate, dispatch, gate plumbing, reset EAGER, error files) +
// seam `STAGE_EXECUTORS` (registry mutable có chủ ý): executor giả ghi đúng
// output artifacts của stage, content theo số lần chạy — assert đúng cái gì
// chạy lại, cái gì giữ nguyên, gate nào quay lại chờ duyệt. KHÔNG spawn thật
// (ffmpeg/demucs/LLM/TTS) — fixtures tối thiểu, suite chạy nhanh cho CI.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { eq, like } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { db } from '../../../db'
import { projects, stageStates, type GateState, type ProjectConfigData, type StageStatus } from '../../../db/schema'
import { readSubtitles, writeTerms, writeViSrt } from '@api/pipeline/artifacts'
import { clearProjectBusForTests, subscribe, type BusEvent } from '@api/pipeline/events'
import { stageOutputs, STAGE_IDS, type StageId } from '@api/pipeline/graph'
import {
	activeRunExists,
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
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-rerun-'))
	process.env.PROJECTS_DIR = tempDir
	runPrefix = `hypercut-rr-${crypto.randomUUID().slice(0, 8)}-`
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
// content mới (assert in-place overwrite), không chạy thì giữ nguyên.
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
				// serialize cues từ nó — như route thật); text mang marker run.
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
				// theme.json JSON hợp lệ — executor translate/build_subtitles đọc shape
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
): Promise<Record<string, { status: StageStatus; phase: string | null }>> {
	const rows = await db.select().from(stageStates).where(eq(stageStates.projectId, pid))
	const map: Record<string, { status: StageStatus; phase: string | null }> = {}
	for (const r of rows) map[r.stageId] = { status: r.status, phase: r.phase }
	return map
}

async function gateStatesOf(pid: string): Promise<{ termbase: GateState | null; subs: GateState | null }> {
	const [row] = await db
		.select({ termbaseGate: projects.termbaseGate, subsGate: projects.subsGate })
		.from(projects)
		.where(eq(projects.id, pid))
	return { termbase: row?.termbaseGate ?? null, subs: row?.subsGate ?? null }
}

// PATCH project config (mô phỏng route PATCH /projects/:id/config — v2: chỉ
// evaluate lại, KHÔNG tự re-run gì)
async function patchProjectConfig(pid: string, patch: ProjectConfigData): Promise<void> {
	const [row] = await db.select({ config: projects.config }).from(projects).where(eq(projects.id, pid))
	await db
		.update(projects)
		.set({ config: { ...row?.config, ...patch } })
		.where(eq(projects.id, pid))
	await evaluateAndDispatchAfter(pid)
}

// Approve termbase (mô phỏng route POST /gates/termbase/approve: ghi terms.json
// version 1 → gate approved → resume ngầm nếu có stage đủ điều kiện)
async function approveTermbase(pid: string): Promise<void> {
	await writeTerms(pid, { version: 1, entries: [] })
	await setGateState(pid, 'termbase', 'approved')
	await evaluateAndDispatchAfter(pid, { resume: true })
}

// Approve subs (mô phỏng route POST /gates/subs/approve: regenerate vi.srt từ
// cues đã approve → gate approved → resume ngầm)
async function approveSubs(pid: string): Promise<void> {
	const subs = await readSubtitles(pid)
	expect(subs).not.toBeNull()
	await writeViSrt(pid, serializeViSrt(subs!.cues))
	await setGateState(pid, 'subs', 'approved')
	await evaluateAndDispatchAfter(pid, { resume: true })
}

// Đến lượt gate thì approve — resume ngầm tự chạy tiếp tới gate kế (v2: approve
// = resume, không cần startPipeline tay)
async function runFullPipeline(pid: string): Promise<void> {
	expect((await startPipeline(pid)).ok).toBe(true)
	await waitForIdle(pid) // đợt 1: tới termbase gate
	expect((await gateStatesOf(pid)).termbase).toBe('awaiting-review')
	await approveTermbase(pid)
	await waitForIdle(pid) // resume: translate + build_subtitles tới subs gate
	expect((await gateStatesOf(pid)).subs).toBe('awaiting-review')
	await approveSubs(pid)
	await waitForIdle(pid) // resume: fan-out chạy tới hết
}

async function callsDelta(before: CallState['calls'], after: CallState['calls']): Promise<Record<string, number>> {
	const delta: Record<string, number> = {}
	for (const stage of STAGE_IDS) delta[stage] = (after[stage] ?? 0) - (before[stage] ?? 0)
	return delta
}

function resetEventsOf(events: BusEvent[]): Array<Extract<BusEvent, { type: 'reset' }>> {
	return events.filter((e): e is Extract<BusEvent, { type: 'reset' }> => e.type === 'reset')
}

// ── Scenario 1 — Full pipeline v2: 11 stage chạy đúng 1 lần qua 2 gate ────────

describe('scenario: full pipeline v2 (2 gate, resume ngầm)', () => {
	test('start → gate1 → approve → gate2 → approve → all done, mỗi stage đúng 1 attempt', async () => {
		const state: CallState = { calls: {} as Record<StageId, number> }
		installFakeExecutors(state)
		const pid = await createProject()
		await runFullPipeline(pid)

		const states = await readStates(pid)
		for (const stage of STAGE_IDS) expect(states[stage]?.status, stage).toBe('done')
		for (const stage of STAGE_IDS) expect(state.calls[stage], stage).toBe(1)
		expect(await gateStatesOf(pid)).toEqual({ termbase: 'approved', subs: 'approved' })
		expect(await Bun.file(path.join(dirOf(pid), 'dub.mp4')).exists()).toBe(true)
		expect(activeRunExists(pid)).toBe(false)
	})
})

// ── Scenario 2 — Re-run giữa cây (translate): reset EAGER đúng subtree, gate
//    termbase giữ, subs gate re-await, fan-out re-run sau approve ──────────────

describe('scenario: re-run translate giữa cây → reset EAGER subtree + gate re-await', () => {
	test('upstream không đụng; subtree xoá sạch + chạy lại thật; ĐÚNG 1 event reset đúng stageIds', async () => {
		const state: CallState = { calls: {} as Record<StageId, number> }
		installFakeExecutors(state)
		const pid = await createProject()
		await runFullPipeline(pid)
		const before = { calls: { ...state.calls } }
		const translationBefore = await readFile(path.join(dirOf(pid), 'translation.json'), 'utf8')

		const events: BusEvent[] = []
		const unsubscribe = subscribe(pid, undefined, (e) => events.push(e))
		expect((await runStage(pid, 'translate')).ok).toBe(true)
		await waitForIdle(pid)
		unsubscribe()

		// ĐÚNG 1 event reset — subtree của translate (topo order)
		const resets = resetEventsOf(events)
		expect(resets).toHaveLength(1)
		expect(resets[0].payload).toEqual({
			stageIds: ['translate', 'build_subtitles', 'mux_sub', 'dub_plan', 'dub_tts', 'dub_fit', 'mux_dub']
		})

		// cascade: translate + build_subtitles chạy lại → subs gate re-await → dừng
		let delta = await callsDelta(before.calls, state.calls)
		expect(delta.translate).toBe(1)
		expect(delta.build_subtitles).toBe(1)
		for (const stage of ['demux', 'separate', 'transcribe', 'extract_terms'] as StageId[]) {
			expect(delta[stage], `không redo ${stage}`).toBe(0)
		}
		expect(await gateStatesOf(pid)).toEqual({ termbase: 'approved', subs: 'awaiting-review' })
		// in-place overwrite: translation.json mới
		const translationAfter = await readFile(path.join(dirOf(pid), 'translation.json'), 'utf8')
		expect(translationAfter).not.toBe(translationBefore)

		// approve subs → fan-out re-run tới hết (mux_sub 2, dub chain 2)
		await approveSubs(pid)
		await waitForIdle(pid)
		delta = await callsDelta(before.calls, state.calls)
		expect(delta.mux_sub).toBe(1)
		for (const stage of ['dub_plan', 'dub_tts', 'dub_fit', 'mux_dub'] as StageId[]) {
			expect(delta[stage], `${stage} re-run`).toBe(1)
		}
		const states = await readStates(pid)
		for (const stage of STAGE_IDS) expect(states[stage]?.status, stage).toBe('done')
		expect(await gateStatesOf(pid)).toEqual({ termbase: 'approved', subs: 'approved' })
		expect(activeRunExists(pid)).toBe(false)
	})
})

// ── Scenario 3 — Đổi input/config KHÔNG tự invalidate (v2): evaluate + start
//    lại → 0 attempt mới, statuses giữ done ────────────────────────────────────

describe('scenario: đổi input + config KHÔNG tự invalidate (re-run là con đường duy nhất)', () => {
	test('đổi nội dung input + PATCH stylePrompt → mọi stage giữ done, 0 executor call', async () => {
		const state: CallState = { calls: {} as Record<StageId, number> }
		installFakeExecutors(state)
		const pid = await createProject()
		await runFullPipeline(pid)
		const before = { calls: { ...state.calls } }

		// đổi input trên disk + PATCH config (stylePrompt) — evaluate lại
		await writeFile(path.join(dirOf(pid), 'input.mp4'), 'video-NỘI-DUNG-MỚI')
		await patchProjectConfig(pid, { stylePrompt: 'văn phong trẻ trung' })
		await startPipeline(pid)
		await waitForIdle(pid)

		const delta = await callsDelta(before.calls, state.calls)
		for (const stage of STAGE_IDS) expect(delta[stage], `không tự re-run ${stage}`).toBe(0)
		const states = await readStates(pid)
		for (const stage of STAGE_IDS) expect(states[stage]?.status, stage).toBe('done')
		expect(await gateStatesOf(pid)).toEqual({ termbase: 'approved', subs: 'approved' })
	})
})

// ── Scenario 4 — Outputs toggles (story 19): tắt → skipped; bật lại → done
//    lại (outputs còn trên disk), KHÔNG attempt mới nào ────────────────────────

describe('scenario: bật/tắt outputs — chỉ recompute skipped, bật lại không mất done', () => {
	test('dub off → dub chain skipped; dub on → done lại, 0 call mới, artifacts còn', async () => {
		const state: CallState = { calls: {} as Record<StageId, number> }
		installFakeExecutors(state)
		const pid = await createProject({ outputs: { subtitles: true, dub: true } })
		await runFullPipeline(pid)
		const before = { calls: { ...state.calls } }

		await patchProjectConfig(pid, { outputs: { dub: false } })
		let states = await readStates(pid)
		for (const stage of ['dub_plan', 'dub_tts', 'dub_fit', 'mux_dub'] as StageId[]) {
			expect(states[stage]?.status, stage).toBe('skipped')
		}
		expect(states.mux_sub?.status).toBe('done')

		// artifact dub còn trên disk (skipped không xoá)
		expect(await Bun.file(path.join(dirOf(pid), 'dub.mp4')).exists()).toBe(true)

		await patchProjectConfig(pid, { outputs: { dub: true } })
		states = await readStates(pid)
		for (const stage of ['dub_plan', 'dub_tts', 'dub_fit', 'mux_dub'] as StageId[]) {
			expect(states[stage]?.status, stage).toBe('done')
		}
		const delta = await callsDelta(before.calls, state.calls)
		for (const stage of STAGE_IDS) expect(delta[stage], `không attempt mới ${stage}`).toBe(0)
		expect(await gateStatesOf(pid)).toEqual({ termbase: 'approved', subs: 'approved' })
	})

	test('subtitles off → mux_sub skipped; mux_dub giữ done (integrity, không fingerprint)', async () => {
		const state: CallState = { calls: {} as Record<StageId, number> }
		installFakeExecutors(state)
		const pid = await createProject({ outputs: { subtitles: true, dub: true } })
		await runFullPipeline(pid)
		const before = { calls: { ...state.calls } }

		await patchProjectConfig(pid, { outputs: { subtitles: false } })
		const states = await readStates(pid)
		expect(states.mux_sub?.status).toBe('skipped')
		expect(states.dub_plan?.status).toBe('done')
		expect(states.mux_dub?.status).toBe('done')
		const delta = await callsDelta(before.calls, state.calls)
		for (const stage of STAGE_IDS) expect(delta[stage]).toBe(0)
	})
})

// ── Scenario 5 — Fail HALT đúng nhánh + re-run cả step: dub_fit fail → mux_dub
//    pending; re-run dub_fit → dub_fit + mux_dub chạy, mux_sub không đụng ─────

describe('scenario: fail dub_fit → mux_dub chờ; re-run dub_fit → cascade nối tiếp', () => {
	test('nhánh độc lập vẫn ra file; re-run cả step là con đường revive duy nhất', async () => {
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
		expect(states.mux_dub?.status).toBe('pending') // dep failed — chờ
		expect(await Bun.file(path.join(dirOf(pid), 'dub.mp4')).exists()).toBe(false)
		const error = JSON.parse(await readFile(path.join(dirOf(pid), 'errors', 'dub_fit.json'), 'utf8')) as {
			stage: string
			phase: string
			message: string
		}
		expect(error.stage).toBe('dub_fit')
		expect(error.phase).toBe('fit')
		expect(activeRunExists(pid)).toBe(false)

		// "khắc phục xong" → re-run dub_fit: reset subtree (dub_fit + mux_dub) →
		// dub_fit chạy thật → mux_dub nối tiếp; mux_sub không đụng
		const before = { calls: { ...state.calls } }
		installFakeExecutors(state)
		expect((await runStage(pid, 'dub_fit')).ok).toBe(true)
		await waitForIdle(pid)
		const delta = await callsDelta(before.calls, state.calls)
		expect(delta.dub_fit).toBe(1)
		expect(delta.mux_dub).toBe(1) // cascade — dep vừa fulfilled
		expect(delta.mux_sub).toBe(0)
		expect(await Bun.file(path.join(dirOf(pid), 'dub.mp4')).exists()).toBe(true)
		expect(await Bun.file(path.join(dirOf(pid), 'errors', 'dub_fit.json')).exists()).toBe(false)
		const end = await readStates(pid)
		for (const stage of STAGE_IDS) expect(end[stage]?.status, stage).toBe('done')
	})
})

// ── Scenario 6 — Re-run đầu cây (demux): toàn đồ thị reset EAGER, cả 2 gate
//    re-await, chạy lại trọn vẹn qua duyệt — mỗi stage đúng 2 attempt tổng ────

describe('scenario: re-run demux → cả pipeline chạy lại qua 2 gate (mọi stage 2 attempt)', () => {
	test('reset toàn đồ thị → gate1/gate2 re-await → approve → all done lần 2', async () => {
		const state: CallState = { calls: {} as Record<StageId, number> }
		installFakeExecutors(state)
		const pid = await createProject()
		await runFullPipeline(pid)
		const before = { calls: { ...state.calls } }

		// re-run demux — subtree = mọi stage khác; cả 2 gate owner trong subtree
		const events: BusEvent[] = []
		const unsubscribe = subscribe(pid, undefined, (e) => events.push(e))
		expect((await runStage(pid, 'demux')).ok).toBe(true)
		await waitForIdle(pid)
		unsubscribe()
		const resets = resetEventsOf(events)
		expect(resets).toHaveLength(1)
		expect((resets[0].payload as { stageIds: string[] }).stageIds).toHaveLength(11)

		// cascade dừng ở termbase gate (extract_terms done → re-await)
		expect(await gateStatesOf(pid).then((g) => g.termbase)).toBe('awaiting-review')
		expect((await gateStatesOf(pid)).subs).toBeNull() // build_subtitles chưa chạy lại

		await approveTermbase(pid)
		await waitForIdle(pid) // resume: translate + build_subtitles → subs gate
		expect((await gateStatesOf(pid)).subs).toBe('awaiting-review')

		await approveSubs(pid)
		await waitForIdle(pid) // resume: fan-out tới hết

		const delta = await callsDelta(before.calls, state.calls)
		for (const stage of STAGE_IDS) expect(delta[stage], `${stage} chạy lại đúng 1 lần`).toBe(1)
		const states = await readStates(pid)
		for (const stage of STAGE_IDS) expect(states[stage]?.status, stage).toBe('done')
		expect(await gateStatesOf(pid)).toEqual({ termbase: 'approved', subs: 'approved' })
		expect(activeRunExists(pid)).toBe(false)
	})
})
