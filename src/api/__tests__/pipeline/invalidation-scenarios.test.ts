// Explicit invalidation scenarios (pipeline-run-controls 06 — sharing re-run v2
// reset machinery): PATCH terms/cues sau approval → reset EAGER subtree (pending
// + xoá artifacts/logs/error + ĐÚNG 1 event reset) rồi resume ngầm — run active
// → cascade hiện hữu nhặt stage pending khi đủ điều kiện (KHÔNG mở run thứ hai);
// idle → mở run. Engine THẬT + seam STAGE_EXECUTORS (như rerun-scenarios) —
// route-level flow tests nằm ở __tests__/gates/{termbase,subs}-gate.test.ts.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { eq, like } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { db } from '../../../db'
import { projects, stageStates, type GateState, type ProjectConfigData, type StageStatus } from '../../../db/schema'
import { readSubtitles, writeSubtitles, writeTerms, writeViSrt } from '@api/pipeline/artifacts'
import { clearProjectBusForTests, subscribe, type BusEvent } from '@api/pipeline/events'
import { stageOutputs, STAGE_IDS, type StageId } from '@api/pipeline/graph'
import {
	activeRunExists,
	buildSnapshot,
	queueEvaluateAndDispatch,
	resetEngineForTests,
	resetSubtreeAndRun,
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
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-inval-'))
	process.env.PROJECTS_DIR = tempDir
	runPrefix = `hypercut-inval-${crypto.randomUUID().slice(0, 8)}-`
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

// ── Fake executors qua seam registry (như rerun-scenarios) ────────────────────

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
				if (stage === 'extract_terms' && rel === 'theme.json') {
					await writeFile(abs, themeJsonContent(`Theme lần ${n}`))
					continue
				}
				await writeFile(abs, `${stage}#run-${n}`)
			}
		}
	}
}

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

async function approveTermbase(pid: string): Promise<void> {
	await writeTerms(pid, { version: 1, entries: [] })
	await setGateState(pid, 'termbase', 'approved')
	await queueEvaluateAndDispatch(pid, { resume: true })
}

async function approveSubs(pid: string): Promise<void> {
	const subs = await readSubtitles(pid)
	expect(subs).not.toBeNull()
	await writeViSrt(pid, serializeViSrt(subs!.cues))
	await setGateState(pid, 'subs', 'approved')
	await queueEvaluateAndDispatch(pid, { resume: true })
}

// Full pipeline qua 2 gate — mọi stage done đúng 1 lần (như rerun-scenarios)
async function runFullPipeline(pid: string): Promise<void> {
	expect((await startPipeline(pid)).ok).toBe(true)
	await waitForIdle(pid)
	expect((await gateStatesOf(pid)).termbase).toBe('awaiting-review')
	await approveTermbase(pid)
	await waitForIdle(pid)
	expect((await gateStatesOf(pid)).subs).toBe('awaiting-review')
	await approveSubs(pid)
	await waitForIdle(pid)
}

async function callsDelta(before: CallState['calls'], after: CallState['calls']): Promise<Record<string, number>> {
	const delta: Record<string, number> = {}
	for (const stage of STAGE_IDS) delta[stage] = (after[stage] ?? 0) - (before[stage] ?? 0)
	return delta
}

function resetEventsOf(events: BusEvent[]): Array<Extract<BusEvent, { type: 'reset' }>> {
	return events.filter((e): e is Extract<BusEvent, { type: 'reset' }> => e.type === 'reset')
}

// ── Slice 1 — shared export: invalidation idle = reset EAGER + resume mở run ──

describe('resetSubtreeAndRun — invalidation dùng chung routine re-run (idle)', () => {
	test('translate: subtree reset EAGER + xoá artifacts + ĐÚNG 1 event reset; termbase GIỮ approved; resume mở run + re-run thật; fan-out re-run sau approve subs lại', async () => {
		const state: CallState = { calls: {} as Record<StageId, number> }
		installFakeExecutors(state)
		const pid = await createProject()
		await runFullPipeline(pid)
		const before = { calls: { ...state.calls } }
		const translationBefore = await readFile(path.join(dirOf(pid), 'translation.json'), 'utf8')

		// "PATCH terms" phần engine: terms.json version++ (route ghi) + reset subtree
		await writeTerms(pid, { version: 2, entries: [{ word: '小美', vi: 'Tiểu Mỹ (v2)' }] })
		const events: BusEvent[] = []
		const unsubscribe = subscribe(pid, undefined, (e) => events.push(e))
		const result = await resetSubtreeAndRun(pid, 'translate')
		expect(result.ok).toBe(true)
		await waitForIdle(pid)
		unsubscribe()

		// ĐÚNG 1 event reset — subtree của translate (topo order, KHÔNG extract_terms)
		const resets = resetEventsOf(events)
		expect(resets).toHaveLength(1)
		expect(resets[0].payload).toEqual({
			stageIds: ['translate', 'build_subtitles', 'mux_sub', 'dub_plan', 'dub_tts', 'dub_fit', 'mux_dub']
		})

		// cascade: translate + build_subtitles chạy lại thật → subs gate re-await →
		// fan-out đứng chờ duyệt; upstream không đụng
		let delta = await callsDelta(before.calls, state.calls)
		expect(delta.translate).toBe(1)
		expect(delta.build_subtitles).toBe(1)
		for (const stage of ['demux', 'separate', 'transcribe', 'extract_terms'] as StageId[]) {
			expect(delta[stage], `không redo ${stage}`).toBe(0)
		}
		for (const stage of ['mux_sub', 'dub_plan', 'dub_tts', 'dub_fit', 'mux_dub'] as StageId[]) {
			expect(delta[stage], `${stage} chờ duyệt lại`).toBe(0)
		}
		// termbase GIỮ approved — subtree KHÔNG chứa stage giữ gate (extract_terms)
		expect(await gateStatesOf(pid)).toEqual({ termbase: 'approved', subs: 'awaiting-review' })
		// in-place regenerate: translation.json mới
		const translationAfter = await readFile(path.join(dirOf(pid), 'translation.json'), 'utf8')
		expect(translationAfter).not.toBe(translationBefore)

		// approve subs → fan-out re-run tới hết (story 17: downstream regenerated)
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

// ── Slice 3 — belowOnly: PATCH cue reset pure-downstream (build_subtitles
//    KHÔNG chạy lại — subtitles.json vừa được route ghi theo edit; subs gate
//    stays approved vì subtree KHÔNG chứa stage giữ gate) ──────────────────────

describe('resetSubtreeAndRun belowOnly — invalidation cue (story 18)', () => {
	test('build_subtitles belowOnly: CHỈ fan-out (cả 2 nhánh) reset + re-run NGAY; build_subtitles giữ done; subs gate stays approved; 1 event reset đúng 5 stage fan-out', async () => {
		const state: CallState = { calls: {} as Record<StageId, number> }
		installFakeExecutors(state)
		const pid = await createProject()
		await runFullPipeline(pid)
		const before = { calls: { ...state.calls } }
		const dubBefore = await readFile(path.join(dirOf(pid), 'dub.mp4'), 'utf8')

		// "PATCH cue" phần engine: route đã ghi subtitles.json + vi.srt theo edit —
		// engine chỉ reset BELOW build_subtitles
		const subs = await readSubtitles(pid)
		expect(subs).not.toBeNull()
		subs!.cues[0].text = 'cue đã sửa'
		await writeSubtitles(pid, subs!)
		await writeViSrt(pid, serializeViSrt(subs!.cues))

		const events: BusEvent[] = []
		const unsubscribe = subscribe(pid, undefined, (e) => events.push(e))
		const result = await resetSubtreeAndRun(pid, 'build_subtitles', { belowOnly: true })
		expect(result.ok).toBe(true)
		await waitForIdle(pid)
		unsubscribe()

		// ĐÚNG 1 event reset — pure downstream (KHÔNG build_subtitles)
		const resets = resetEventsOf(events)
		expect(resets).toHaveLength(1)
		expect(resets[0].payload).toEqual({
			stageIds: ['mux_sub', 'dub_plan', 'dub_tts', 'dub_fit', 'mux_dub']
		})

		// fan-out re-run NGAY (không qua duyệt lại) — cả 2 nhánh hội tụ; upstream +
		// build_subtitles không đụng
		const delta = await callsDelta(before.calls, state.calls)
		for (const stage of ['mux_sub', 'dub_plan', 'dub_tts', 'dub_fit', 'mux_dub'] as StageId[]) {
			expect(delta[stage], `${stage} re-run`).toBe(1)
		}
		for (const stage of ['demux', 'separate', 'transcribe', 'extract_terms', 'translate', 'build_subtitles'] as StageId[]) {
			expect(delta[stage], `không redo ${stage}`).toBe(0)
		}
		// subs gate stays approved — reset KHÔNG đụng gate (story 18: không bắt
		// duyệt lại vì subtitles.json chính là bản user vừa sửa)
		expect(await gateStatesOf(pid)).toEqual({ termbase: 'approved', subs: 'approved' })
		// subtitles.json giữ nguyên bản edit (build_subtitles re-run sẽ ghi đè mất)
		const subsAfter = await readSubtitles(pid)
		expect(subsAfter?.cues[0]?.text).toBe('cue đã sửa')
		// in-place regenerate: dub.mp4 mới
		expect(await readFile(path.join(dirOf(pid), 'dub.mp4'), 'utf8')).not.toBe(dubBefore)
		const states = await readStates(pid)
		for (const stage of STAGE_IDS) expect(states[stage]?.status, stage).toBe('done')
		expect(activeRunExists(pid)).toBe(false)
	})
})

// ── Slice 4 — invalidation GIỮA CHỪNG (PATCH đè lên attempt đang chạy): ohne
//    409 (guard đó là của re-run) — attempt cũ phải bị invalidated (không nhận
//    done stale) và chạy lại với inputs mới trong CÙNG run ─────────────────────

describe('resetSubtreeAndRun giữa chừng — attempt đang chạy bị invalidated', () => {
	test('PATCH terms trong lúc translate chạy → attempt cũ không thành done stale; translate chạy LẠI với terms mới trong cùng run', async () => {
		const state: CallState = { calls: {} as Record<StageId, number> }
		installFakeExecutors(state)
		const pid = await createProject()
		await runFullPipeline(pid)
		const before = { calls: { ...state.calls } }

		// translate executor "đọc terms LÚC START, ghi outputs rồi mới giữ running"
		// — attempt 1 chốt nội dung terms CŨ kể cả khi PATCH vào giữa chừng
		const originals = new Map<StageId, StageExecutor>()
		const swap = (stage: StageId, exec: StageExecutor) => {
			originals.set(stage, STAGE_EXECUTORS[stage])
			STAGE_EXECUTORS[stage] = exec
		}
		let release: () => void = () => {}
		const held = new Promise<void>((r) => (release = r))
		let translateAttempts = 0
		swap('translate', {
			run: async (ctx) => {
				translateAttempts++
				const attempt = translateAttempts
				const terms = JSON.parse(await readFile(path.join(ctx.projectDir, 'terms.json'), 'utf8')) as {
					version: number
					entries: Array<{ vi: string }>
				}
				const captured = { version: terms.version, vi: terms.entries[0]?.vi ?? null }
				for (const rel of stageOutputs('translate')) {
					const abs = path.join(ctx.projectDir, rel)
					await mkdir(path.dirname(abs), { recursive: true })
					if (rel === 'translation.json') {
						await writeFile(abs, JSON.stringify({ segments: [], captured, attempt }))
						continue
					}
					await writeFile(abs, `translate#run-${attempt}`)
				}
				await held // giữ running — attempt 1 sắp bị PATCH đè giữa chừng
			}
		})
		try {
			// attempt 1 — held running (re-run mở run + event reset của NÓ — không
			// thuộc invalidation PATCH nên subscription mở SAU khi attempt start)
			expect((await runStage(pid, 'translate')).ok).toBe(true)
			for (let i = 0; i < 500 && (await readStates(pid)).translate?.status !== 'running'; i++) await Bun.sleep(2)
			const events: BusEvent[] = []
			const unsubscribe = subscribe(pid, undefined, (e) => events.push(e))

			// PATCH terms GIỮA CHỪNG attempt 1 — route analog: version++ + reset subtree
			await writeTerms(pid, { version: 2, entries: [{ word: '小美', vi: 'Tiểu Mỹ (v2)' }] })
			expect((await resetSubtreeAndRun(pid, 'translate')).ok).toBe(true)

			// giữa chừng: translate về pending (reset EAGER) + outputs attempt cũ XOÁ
			const mid = await readStates(pid)
			expect(mid.translate?.status).toBe('pending')
			expect(await Bun.file(path.join(dirOf(pid), 'translation.json')).exists()).toBe(false)
			// run vẫn là run cũ — KHÔNG mở run thứ hai
			expect(activeRunExists(pid)).toBe(true)

			release()
			await waitForIdle(pid)
			unsubscribe()

			// attempt 1 unwinds → finalize thấy invalidated → KHÔNG nhận done stale
			// → translate chạy LẠI (attempt 2) ĐỌC terms mới
			expect(translateAttempts).toBe(2)
			const final = JSON.parse(await readFile(path.join(dirOf(pid), 'translation.json'), 'utf8')) as {
				captured: { version: number; vi: string }
				attempt: number
			}
			expect(final.attempt).toBe(2)
			expect(final.captured).toEqual({ version: 2, vi: 'Tiểu Mỹ (v2)' })
			const states = await readStates(pid)
			expect(states.translate?.status).toBe('done')
			expect(states.build_subtitles?.status).toBe('done')
			// cascade dừng ở subs gate re-await (subtree chứa stage giữ gate)
			expect(await gateStatesOf(pid)).toEqual({ termbase: 'approved', subs: 'awaiting-review' })
			const delta = await callsDelta(before.calls, state.calls)
			expect(delta.build_subtitles).toBe(1)
			for (const stage of ['mux_sub', 'dub_plan', 'dub_tts', 'dub_fit', 'mux_dub'] as StageId[]) {
				expect(delta[stage], `${stage} chờ duyệt`).toBe(0)
			}
			// ĐÚNG 1 event reset; KHÔNG có run thứ hai được mở sau invalidation
			// (subscription bắt đầu khi run cũ đã active — mọi active:true mới = run
			// mở thêm → phải 0)
			expect(resetEventsOf(events)).toHaveLength(1)
			expect(events.filter((e) => e.type === 'pipeline' && (e.payload as { active: boolean }).active)).toHaveLength(0)
		} finally {
			release() // phòng test fail giữa chừng — không treo run của test kế
			for (const [stage, executor] of originals) STAGE_EXECUTORS[stage] = executor
		}
	})
})
