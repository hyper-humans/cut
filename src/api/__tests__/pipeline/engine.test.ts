import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { and, eq, like } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { db } from '../../../db'
import { projects, stageStates, type GateState } from '../../../db/schema'
import { clearProjectBusForTests, subscribe, type BusEvent } from '@api/pipeline/events'
import { stageOutputs, STAGE_IDS, type StageId } from '@api/pipeline/graph'
import {
	activeRunExists,
	buildPipelineDetail,
	buildSnapshot,
	evaluate,
	resetEngineForTests,
	runStage,
	startPipeline,
	stopAllStages,
	stopStage,
	waitForIdle,
	type StageExecutor
} from '@api/pipeline/engine'
import { STAGE_EXECUTORS } from '@api/pipeline/stages/registry'
import { notImplementedExecutor } from '@api/__tests__/pipeline/stages/not-implemented.test-helper'
import { writeStageError } from '@api/pipeline/artifacts'

// ── Setup: temp project dir + DB rows riêng (cleanup theo id — không TRUNCATE) ─

let tempDir: string
let runPrefix: string
const projectRowIds: string[] = []

beforeEach(async () => {
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-engine-'))
	process.env.PROJECTS_DIR = tempDir
	runPrefix = `hypercut-e-${crypto.randomUUID().slice(0, 8)}-`
	resetEngineForTests()
	clearProjectBusForTests()
})

afterEach(async () => {
	for (const id of projectRowIds) await db.delete(projects).where(eq(projects.id, id))
	await db.delete(projects).where(like(projects.name, `${runPrefix}%`))
	projectRowIds.length = 0
	delete process.env.PROJECTS_DIR
	await rm(tempDir, { recursive: true, force: true })
	resetEngineForTests()
	clearProjectBusForTests()
})

async function createProject(opts: { withInput?: boolean; status?: 'uploading' | 'ready' } = {}): Promise<string> {
	const [row] = await db
		.insert(projects)
		.values({ name: `${runPrefix}${crypto.randomUUID().slice(0, 8)}`, status: opts.status ?? 'ready' })
		.returning()
	projectRowIds.push(row.id)
	const dir = path.join(tempDir, row.id)
	await mkdir(dir, { recursive: true })
	if (opts.withInput !== false) await writeFile(path.join(dir, 'input.mp4'), 'video-input')
	return row.id
}

const dirOf = (pid: string) => path.join(tempDir, pid)

async function put(pid: string, relPath: string, content = `content-${relPath}`): Promise<void> {
	const abs = path.join(dirOf(pid), relPath)
	await mkdir(path.dirname(abs), { recursive: true })
	await writeFile(abs, content)
}

// Mô phỏng stage đã done (v2 — pipeline-run-controls 02): ghi đủ output
// artifacts + status done. Integrity là chân lý — không còn cache key. Gates set
// theo cần.
async function fakeDone(pid: string, stageId: StageId, gates?: { termbase?: GateState; subs?: GateState }): Promise<void> {
	for (const rel of stageOutputs(stageId)) await put(pid, rel)
	await db
		.update(stageStates)
		.set({ status: 'done', phase: null })
		.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, stageId)))
	if (gates) {
		await db
			.update(projects)
			.set({
				termbaseGate: gates.termbase ?? null,
				subsGate: gates.subs ?? null
			})
			.where(eq(projects.id, pid))
	}
}

async function setGate(pid: string, gate: 'termbaseGate' | 'subsGate', state: GateState | null): Promise<void> {
	await db
		.update(projects)
		.set(gate === 'termbaseGate' ? { termbaseGate: state } : { subsGate: state })
		.where(eq(projects.id, pid))
}

async function setOutputs(pid: string, outputs: { subtitles?: boolean; dub?: boolean }): Promise<void> {
	const [row] = await db.select().from(projects).where(eq(projects.id, pid))
	await db
		.update(projects)
		.set({ config: { ...row.config, outputs: { ...row.config?.outputs, ...outputs } } })
		.where(eq(projects.id, pid))
}

type StatusMap = Record<string, { status: string; phase: string | null; pid: number | null }>

async function readStates(pid: string): Promise<StatusMap> {
	const rows = await db.select().from(stageStates).where(eq(stageStates.projectId, pid))
	const map: StatusMap = {}
	for (const r of rows) map[r.stageId] = { status: r.status, phase: r.phase, pid: r.pid }
	return map
}

// Filter stage events của 1 stage — type guard để payload truy cập được field `error`
type StageEvent = Extract<BusEvent, { type: 'stage' }>
function stageEventsOf(events: BusEvent[], stageId: string): StageEvent[] {
	return events.filter((e): e is StageEvent => e.type === 'stage' && e.payload.stageId === stageId)
}

function resetEventsOf(events: BusEvent[]): Array<Extract<BusEvent, { type: 'reset' }>> {
	return events.filter((e): e is Extract<BusEvent, { type: 'reset' }> => e.type === 'reset')
}

// ── evaluate v2: tính lại status toàn đồ thị ─────────────────────────────────

describe('evaluate v2 — trạng thái ban đầu', () => {
	test('lần đầu: upsert đủ 11 rows; tất cả pending (v2 — pending thay blocked/ready)', async () => {
		const pid = await createProject()
		const result = await evaluate(pid)
		const states = await readStates(pid)
		expect(Object.keys(states)).toHaveLength(11)
		for (const stage of STAGE_IDS) expect(states[stage]?.status, stage).toBe('pending')
		// demux dispatchable (không dep, không gate) — thiếu input là việc executor
		// fail với error file rõ ràng, evaluate không chặn
		expect(result?.dispatchable).toEqual(['demux'])
	})

	test('project không có input → demux vẫn pending + dispatchable (executor fail sạch)', async () => {
		const pid = await createProject({ withInput: false })
		const result = await evaluate(pid)
		expect((await readStates(pid)).demux?.status).toBe('pending')
		expect(result?.dispatchable).toEqual(['demux'])
	})

	test('project không tồn tại → evaluate trả null, không tạo rows', async () => {
		const result = await evaluate('99999999-9999-4999-8999-999999999999')
		expect(result).toBeNull()
	})
})

// Table-driven: mỗi stage done → downstream ĐIỀU KIỆN dispatch (deps done +
// gates approved); v2 không còn 'ready' — chỉ pending + dispatchable.
describe('evaluate v2 — dataflow dispatchable theo dep done (table-driven)', () => {
	const cases: Array<{
		name: string
		doneStages: StageId[]
		gates?: { termbase?: GateState; subs?: GateState }
		expectDispatchable: StageId[]
	}> = [
		{
			name: 'demux done → separate dispatchable; transcribe chờ',
			doneStages: ['demux'],
			expectDispatchable: ['separate']
		},
		{
			name: 'separate done → transcribe dispatchable',
			doneStages: ['demux', 'separate'],
			expectDispatchable: ['transcribe']
		},
		{
			name: 'transcribe done → extract_terms dispatchable',
			doneStages: ['demux', 'separate', 'transcribe'],
			expectDispatchable: ['extract_terms']
		},
		{
			name: 'extract_terms done + gate null → KHÔNG gì dispatchable (gate chắn translate)',
			doneStages: ['demux', 'separate', 'transcribe', 'extract_terms'],
			expectDispatchable: []
		},
		{
			name: 'extract_terms done + termbase awaiting-review → KHÔNG gì dispatchable',
			doneStages: ['demux', 'separate', 'transcribe', 'extract_terms'],
			gates: { termbase: 'awaiting-review' },
			expectDispatchable: []
		},
		{
			name: 'termbase approved → translate dispatchable; subs gate chưa tới không chặn translate',
			doneStages: ['demux', 'separate', 'transcribe', 'extract_terms'],
			gates: { termbase: 'approved' },
			expectDispatchable: ['translate']
		},
		{
			name: 'translate done → build_subtitles dispatchable (chỉ cần termbase)',
			doneStages: ['demux', 'separate', 'transcribe', 'extract_terms', 'translate'],
			gates: { termbase: 'approved' },
			expectDispatchable: ['build_subtitles']
		},
		{
			name: 'build_subtitles done + subs null → fan-out KHÔNG dispatchable',
			doneStages: ['demux', 'separate', 'transcribe', 'extract_terms', 'translate', 'build_subtitles'],
			gates: { termbase: 'approved' },
			expectDispatchable: []
		},
		{
			name: 'subs approved → mux_sub + dub_plan dispatchable đồng thời (nhánh độc lập)',
			doneStages: ['demux', 'separate', 'transcribe', 'extract_terms', 'translate', 'build_subtitles'],
			gates: { termbase: 'approved', subs: 'approved' },
			expectDispatchable: ['mux_sub', 'dub_plan']
		},
		{
			name: 'dub_plan done → dub_tts dispatchable; mux_sub chưa done → mux_dub chờ (edge điều kiện ON)',
			doneStages: ['demux', 'separate', 'transcribe', 'extract_terms', 'translate', 'build_subtitles', 'dub_plan'],
			gates: { termbase: 'approved', subs: 'approved' },
			expectDispatchable: ['mux_sub', 'dub_tts']
		},
		{
			name: 'dub_fit done + mux_sub chưa done → mux_dub chờ (edge điều kiện ON)',
			doneStages: [
				'demux',
				'separate',
				'transcribe',
				'extract_terms',
				'translate',
				'build_subtitles',
				'dub_plan',
				'dub_tts',
				'dub_fit'
			],
			gates: { termbase: 'approved', subs: 'approved' },
			expectDispatchable: ['mux_sub']
		},
		{
			name: 'dub_fit + mux_sub done → mux_dub dispatchable (đủ cả 2 nhánh)',
			doneStages: [
				'demux',
				'separate',
				'transcribe',
				'extract_terms',
				'translate',
				'build_subtitles',
				'mux_sub',
				'dub_plan',
				'dub_tts',
				'dub_fit'
			],
			gates: { termbase: 'approved', subs: 'approved' },
			expectDispatchable: ['mux_dub']
		}
	]

	for (const c of cases) {
		test(c.name, async () => {
			const pid = await createProject()
			await evaluate(pid) // khởi tạo rows
			for (const stage of c.doneStages) await fakeDone(pid, stage, c.gates)
			const result = await evaluate(pid)
			const states = await readStates(pid)
			for (const stage of STAGE_IDS) {
				if (c.doneStages.includes(stage)) expect(states[stage]?.status, stage).toBe('done')
				else expect(states[stage]?.status, stage).toBe('pending')
			}
			expect(result?.dispatchable, 'dispatchable').toEqual(c.expectDispatchable)
		})
	}
})

describe('evaluate v2 — integrity theo outputs trên disk + skipped derived', () => {
	test('done mất artifact trên disk → rơi về pending (integrity)', async () => {
		const pid = await createProject()
		await evaluate(pid)
		await fakeDone(pid, 'demux')
		await evaluate(pid)
		expect((await readStates(pid)).demux?.status).toBe('done')

		// xoá 1 trong outputs demux → không còn done
		await rm(path.join(dirOf(pid), 'muted.mp4'), { force: true })
		const result = await evaluate(pid)
		expect((await readStates(pid)).demux?.status).toBe('pending')
		expect(result?.dispatchable).toEqual(['demux']) // đủ điều kiện chạy lại
	})

	test('outputs đủ + prior done → done GIỮ nguyên kể cả dep chưa done (integrity là chân lý — dep chỉ chặn dispatch của stage pending)', async () => {
		const pid = await createProject()
		await evaluate(pid)
		await fakeDone(pid, 'demux')
		await fakeDone(pid, 'separate')
		// demux mất output → demux pending; separate prior done + outputs còn → giữ done
		await rm(path.join(dirOf(pid), 'muted.mp4'), { force: true })
		const result = await evaluate(pid)
		const states = await readStates(pid)
		expect(states.demux?.status).toBe('pending')
		expect(states.separate?.status).toBe('done')
		// demux đủ điều kiện; transcribe cũng đủ (dep separate done — dep của nó
		// không phải demux) — dataflow đúng nghĩa: dep TRỰC TIẾP mới chặn
		expect(result?.dispatchable).toEqual(['demux', 'transcribe'])
	})

	test('outputs.dub=false → dub chain + mux_dub skipped; bật lại → done lại (outputs còn, không attempt mới)', async () => {
		const pid = await createProject()
		await evaluate(pid)
		for (const s of STAGE_IDS) await fakeDone(pid, s)
		await setGate(pid, 'termbaseGate', 'approved')
		await setGate(pid, 'subsGate', 'approved')

		await setOutputs(pid, { dub: false })
		let result = await evaluate(pid)
		const states = await readStates(pid)
		expect(states.dub_plan?.status).toBe('skipped')
		expect(states.dub_tts?.status).toBe('skipped')
		expect(states.dub_fit?.status).toBe('skipped')
		expect(states.mux_dub?.status).toBe('skipped')
		expect(states.mux_sub?.status).toBe('done') // nhánh sub không đụng
		expect(result?.dispatchable).toEqual([]) // skipped không dispatch

		// bật lại — outputs còn trên disk → done NGAY, không cần chạy lại (story 19)
		await setOutputs(pid, { dub: true })
		result = await evaluate(pid)
		const after = await readStates(pid)
		for (const stage of ['dub_plan', 'dub_tts', 'dub_fit', 'mux_dub'] as StageId[]) {
			expect(after[stage]?.status, stage).toBe('done')
		}
		expect(await Bun.file(path.join(dirOf(pid), 'dub.mp4')).exists()).toBe(true) // artifact còn
	})

	test('outputs.subtitles=false → mux_sub skipped; mux_dub giữ done (không fingerprint — integrity)', async () => {
		const pid = await createProject()
		await evaluate(pid)
		for (const s of STAGE_IDS) await fakeDone(pid, s)
		await setGate(pid, 'termbaseGate', 'approved')
		await setGate(pid, 'subsGate', 'approved')
		await setOutputs(pid, { subtitles: false })
		const states = await readStatesAfterEvaluate(pid)
		expect(states.mux_sub?.status).toBe('skipped')
		expect(states.dub_plan?.status).toBe('done') // không phụ thuộc checkbox
		expect(states.mux_dub?.status).toBe('done') // outputs còn — integrity là chân lý
	})

	test('mux_dub edge OFF: dub_fit done + mux_sub skipped → mux_dub dispatchable', async () => {
		const pid = await createProject()
		await evaluate(pid)
		await setOutputs(pid, { subtitles: false })
		for (const s of ['demux', 'separate', 'transcribe', 'extract_terms', 'translate', 'build_subtitles'] as StageId[])
			await fakeDone(pid, s)
		await setGate(pid, 'termbaseGate', 'approved')
		await setGate(pid, 'subsGate', 'approved')
		for (const s of ['dub_plan', 'dub_tts', 'dub_fit'] as StageId[]) await fakeDone(pid, s)
		const result = await evaluate(pid)
		const states = await readStates(pid)
		expect(states.mux_sub?.status).toBe('skipped')
		expect(states.mux_dub?.status).toBe('pending')
		expect(result?.dispatchable).toEqual(['mux_dub']) // chỉ cần dub chain + vi.srt
	})

	test('mux_dub edge OFF nhưng vi.srt thiếu → build_subtitles mất done (integrity); mux_dub giữ done, build_subtitles dispatchable', async () => {
		const pid = await createProject()
		await evaluate(pid)
		await setOutputs(pid, { subtitles: false })
		for (const s of STAGE_IDS) await fakeDone(pid, s)
		// xoá vi.srt (một trong outputs của build_subtitles → build_subtitles mất done)
		await rm(path.join(dirOf(pid), 'vi.srt'), { force: true })
		await setGate(pid, 'termbaseGate', 'approved')
		await setGate(pid, 'subsGate', 'approved')
		const result = await evaluate(pid)
		const states = await readStates(pid)
		expect(states.build_subtitles?.status).toBe('pending') // integrity
		expect(states.mux_dub?.status).toBe('done') // prior done + outputs còn
		expect(result?.dispatchable).toEqual(['build_subtitles'])
	})

	// ── Ticket 05: PATCH outputs toggle chỉ recompute skipped — executor-owned
	// ('running') + sticky ('failed'/'stopped') KHÔNG bị outputs config flip
	// đè giữa chừng; finalize + lượt evaluate kế mới phản ánh config mới.

	test('mux_sub đang running + outputs.subtitles flip OFF → giữ running (không clobber giữa chừng)', async () => {
		const pid = await createProject()
		await evaluate(pid)
		await fakeDone(pid, 'demux')
		await fakeDone(pid, 'separate')
		await fakeDone(pid, 'transcribe')
		await fakeDone(pid, 'extract_terms')
		await fakeDone(pid, 'translate')
		await fakeDone(pid, 'build_subtitles')
		await setGate(pid, 'termbaseGate', 'approved')
		await setGate(pid, 'subsGate', 'approved')
		await db
			.update(stageStates)
			.set({ status: 'running', phase: 'encode' })
			.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, 'mux_sub')))
		await setOutputs(pid, { subtitles: false })
		const result = await evaluate(pid)
		const states = await readStates(pid)
		expect(states.mux_sub?.status).toBe('running') // executor sở hữu transition
		// mux_dub edge OFF (subtitles) + dub chain đầu chưa done → nhánh dub độc
		// lập đi dataflow bình thường: dub_plan dispatchable; mux_sub không bị đụng
		expect(result?.dispatchable).toEqual(['dub_plan'])
	})

	test('mux_dub failed + outputs.dub flip OFF → giữ failed (KHÔNG xoá failure thành skipped)', async () => {
		const pid = await createProject()
		await evaluate(pid)
		for (const s of STAGE_IDS) if (s !== 'mux_dub') await fakeDone(pid, s)
		await setGate(pid, 'termbaseGate', 'approved')
		await setGate(pid, 'subsGate', 'approved')
		await db
			.update(stageStates)
			.set({ status: 'failed', phase: 'encode' })
			.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, 'mux_dub')))
		await setOutputs(pid, { dub: false })
		await evaluate(pid)
		expect((await readStates(pid)).mux_dub?.status).toBe('failed') // sticky — không bị đè
	})

	test('mux_dub stopped + outputs.dub flip OFF → giữ stopped (sticky)', async () => {
		const pid = await createProject()
		await evaluate(pid)
		for (const s of STAGE_IDS) if (s !== 'mux_dub') await fakeDone(pid, s)
		await setGate(pid, 'termbaseGate', 'approved')
		await setGate(pid, 'subsGate', 'approved')
		await db
			.update(stageStates)
			.set({ status: 'stopped', phase: null })
			.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, 'mux_dub')))
		await setOutputs(pid, { dub: false })
		await evaluate(pid)
		expect((await readStates(pid)).mux_dub?.status).toBe('stopped')
	})

	test('mux_sub failed (sticky) → mux_dub pending không dispatch dù dub chain done', async () => {
		const pid = await createProject()
		await evaluate(pid)
		for (const s of STAGE_IDS) if (s !== 'mux_dub') await fakeDone(pid, s)
		await setGate(pid, 'termbaseGate', 'approved')
		await setGate(pid, 'subsGate', 'approved')
		await db
			.update(stageStates)
			.set({ status: 'failed', phase: 'encode' })
			.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, 'mux_sub')))
		await writeStageError(pid, 'mux_sub', { phase: 'encode', message: 'ffmpeg thoát mã 1', detail: {} })
		const result = await evaluate(pid)
		const states = await readStates(pid)
		expect(states.mux_sub?.status).toBe('failed')
		expect(states.mux_dub?.status).toBe('pending')
		expect(result?.dispatchable).toEqual([])
	})

	async function readStatesAfterEvaluate(pid: string): Promise<StatusMap> {
		await evaluate(pid)
		return readStates(pid)
	}
})

describe('evaluate v2 — không auto-invalidate + sticky', () => {
	test('đổi nội dung input KHÔNG tự invalidate (re-run là con đường duy nhất — v2)', async () => {
		const pid = await createProject()
		await evaluate(pid)
		await fakeDone(pid, 'demux')
		await evaluate(pid)
		expect((await readStates(pid)).demux?.status).toBe('done')

		// đổi nội dung input — v2 không còn fingerprint: demux GIỮ done
		await put(pid, 'input.mp4', 'video-NOI-DUNG-MOI')
		await evaluate(pid)
		expect((await readStates(pid)).demux?.status).toBe('done')
	})

	test('failed sticky: demux failed giữ nguyên failed qua evaluate (không auto-retry), downstream chờ', async () => {
		const pid = await createProject()
		await evaluate(pid)
		await db
			.update(stageStates)
			.set({ status: 'failed', phase: 'probe' })
			.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, 'demux')))
		await writeStageError(pid, 'demux', { phase: 'probe', message: 'boom', detail: {} })
		const result = await evaluate(pid)
		const states = await readStates(pid)
		expect(states.demux?.status).toBe('failed')
		expect(states.demux?.phase).toBe('probe')
		expect(states.separate?.status).toBe('pending')
		expect(result?.dispatchable).toEqual([])
	})

	test('running không bị evaluate clobber (executor sở hữu transition)', async () => {
		const pid = await createProject()
		await evaluate(pid)
		await db
			.update(stageStates)
			.set({ status: 'running', phase: 'extract' })
			.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, 'demux')))
		await evaluate(pid)
		const states = await readStates(pid)
		expect(states.demux?.status).toBe('running')
		expect(states.demux?.phase).toBe('extract')
	})

	test('stopped sticky qua evaluate — evaluate lại không resurrect stage stopped', async () => {
		const pid = await createProject()
		await evaluate(pid) // rows tạo lần đầu
		await db
			.update(stageStates)
			.set({ status: 'stopped', phase: null })
			.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, 'demux')))

		const result = await evaluate(pid)
		expect(result?.statuses.get('demux')?.status).toBe('stopped')
		// đủ input + không gate — vẫn stopped (không rơi pending dispatchable)
		expect((await readStates(pid)).demux?.status).toBe('stopped')
		expect(result?.dispatchable).toEqual([])
	})

	test('done + gate re-lock về awaiting → done GIỮ NGUYÊN (v2: gate chỉ chặn dispatch)', async () => {
		const pid = await createProject()
		await evaluate(pid)
		for (const s of ['demux', 'separate', 'transcribe', 'extract_terms', 'translate'] as StageId[]) {
			await fakeDone(pid, s)
		}
		await setGate(pid, 'termbaseGate', 'approved')
		await evaluate(pid)
		expect((await readStates(pid)).translate?.status).toBe('done')

		// gate quay lại awaiting (mô phỏng set trực tiếp — re-run thật sẽ reset + xoá
		// outputs nên không còn done để giữ; trạng thái lệch này chỉ dựng thủ công)
		await setGate(pid, 'termbaseGate', 'awaiting-review')
		await evaluate(pid)
		expect((await readStates(pid)).translate?.status).toBe('done')
	})

	test('evaluate publish event stage cho row đổi status (done → pending mất artifact)', async () => {
		const pid = await createProject()
		await evaluate(pid)
		await fakeDone(pid, 'demux')
		const received: BusEvent[] = []
		const unsubscribe = subscribe(pid, undefined, (e) => received.push(e))
		await rm(path.join(dirOf(pid), 'muted.mp4'), { force: true })
		await evaluate(pid) // demux done → pending (integrity)
		unsubscribe()
		const demuxPending = stageEventsOf(received, 'demux').find((e) => e.payload.status === 'pending')
		expect(demuxPending).toBeDefined()
		// status không đổi → không event (idempotent dưới cascade)
		const before = stageEventsOf(received, 'demux').length
		await evaluate(pid)
		expect(stageEventsOf(received, 'demux')).toHaveLength(before)
	})
})

// ── Dispatch: startPipeline với fake executor + stub ─────────────────────────

describe('startPipeline — dispatch + gate plumbing', () => {
	test('stub not-implemented: demux failed ngay phase not-implemented + error file + run kết thúc', async () => {
		// ticket 02 thay demux executor thật — patch stub vào registry (seam
		// mutable có chủ ý) để giữ test contract stub của ticket 01
		const demuxOriginal = STAGE_EXECUTORS.demux
		STAGE_EXECUTORS.demux = notImplementedExecutor('demux')
		try {
			const pid = await createProject()
			const result = await startPipeline(pid)
			expect(result.ok).toBe(true)
			await waitForIdle(pid)

			const states = await readStates(pid)
			expect(states.demux?.status).toBe('failed')
			expect(states.demux?.phase).toBe('not-implemented')
			expect(await Bun.file(path.join(dirOf(pid), 'errors', 'demux.json')).exists()).toBe(true)
			// separate chờ dep — pending, không dispatch
			expect(states.separate?.status).toBe('pending')
			// run đã kết thúc (không còn active)
			expect(activeRunExists(pid)).toBe(false)
		} finally {
			STAGE_EXECUTORS.demux = demuxOriginal
		}
	})

	test('dispatch cascade: demux done (fake) → separate được dispatch → sẵn sàng nối tiếp', async () => {
		const pid = await createProject()
		const executed: string[] = []
		const demuxOriginal = STAGE_EXECUTORS.demux
		const separateOriginal = STAGE_EXECUTORS.separate
		STAGE_EXECUTORS.demux = {
			run: async (ctx) => {
				executed.push('demux')
				for (const rel of stageOutputs('demux')) await put(ctx.projectId, rel)
			}
		}
		STAGE_EXECUTORS.separate = {
			run: async () => {
				executed.push('separate')
				throw Object.assign(new Error('separate boom'), { phase: 'infer' })
			}
		}
		try {
			const result = await startPipeline(pid)
			expect(result.ok).toBe(true)
			await waitForIdle(pid)

			const states = await readStates(pid)
			expect(executed).toEqual(['demux', 'separate']) // cascade demux → separate
			expect(states.demux?.status).toBe('done')
			expect(states.separate?.status).toBe('failed')
			expect(states.separate?.phase).toBe('infer')
			// error file của demux đã xoá khi done; separate có error file mới
			expect(await Bun.file(path.join(dirOf(pid), 'errors', 'demux.json')).exists()).toBe(false)
			expect(await Bun.file(path.join(dirOf(pid), 'errors', 'separate.json')).exists()).toBe(true)
			expect(activeRunExists(pid)).toBe(false)
		} finally {
			STAGE_EXECUTORS.demux = demuxOriginal
			STAGE_EXECUTORS.separate = separateOriginal
		}
	})

	test('providerName lạ (entry bị xoá) → stage dispatch xong FAIL với error file rõ ràng, KHÔNG dịch bằng provider khác', async () => {
		const pid = await createProject()
		await evaluate(pid)
		for (const s of ['demux', 'separate', 'transcribe'] as StageId[]) await fakeDone(pid, s)
		// Mô phỏng state mồ côi (entry bị xoá khỏi global sau khi project trỏ vào)
		// — route PATCH chặn SET tên lạ mới, engine vẫn phải xử lý đúng khi gặp
		const [row] = await db.select().from(projects).where(eq(projects.id, pid))
		await db
			.update(projects)
			.set({ config: { ...row.config, providerName: 'nope' } })
			.where(eq(projects.id, pid))

		const executed: string[] = []
		const original = STAGE_EXECUTORS.extract_terms
		STAGE_EXECUTORS.extract_terms = {
			run: async () => {
				executed.push('extract_terms')
				for (const rel of stageOutputs('extract_terms')) await put(pid, rel)
			}
		}
		try {
			const result = await runStage(pid, 'extract_terms')
			expect(result.ok).toBe(true)
			await waitForIdle(pid)

			// Executor KHÔNG chạy — resolve config strict throw trước khi executor start
			expect(executed).toEqual([])
			const states = await readStates(pid)
			expect(states.extract_terms?.status).toBe('failed')
			expect(states.extract_terms?.phase).toBe('execute')
			const errorFile = JSON.parse(
				await Bun.file(path.join(dirOf(pid), 'errors', 'extract_terms.json')).text()
			) as { message: string }
			expect(errorFile.message).toContain('nope')
			expect(activeRunExists(pid)).toBe(false)
		} finally {
			STAGE_EXECUTORS.extract_terms = original
		}
	})

	test('gate plumbing: extract_terms done (fake) → termbaseGate awaiting-review + gate event', async () => {
		const pid = await createProject()
		// dựng artifacts tới extract_terms + gate approved sẵn (re-run extract_terms)
		await evaluate(pid)
		for (const s of ['demux', 'separate', 'transcribe'] as StageId[]) await fakeDone(pid, s)
		await setGate(pid, 'termbaseGate', 'approved') // đã duyệt lần trước

		const received: BusEvent[] = []
		const unsubscribe = subscribe(pid, undefined, (e) => received.push(e))
		const extractOriginal = STAGE_EXECUTORS.extract_terms
		STAGE_EXECUTORS.extract_terms = {
			run: async (ctx) => {
				for (const rel of stageOutputs('extract_terms')) await put(ctx.projectId, rel)
			}
		}
		try {
			await startPipeline(pid)
			await waitForIdle(pid)
		} finally {
			STAGE_EXECUTORS.extract_terms = extractOriginal
			unsubscribe()
		}

		const [row] = await db.select().from(projects).where(eq(projects.id, pid))
		expect(row.termbaseGate).toBe('awaiting-review') // re-run → quay lại chờ duyệt
		const gateEvent = received.find((e) => e.type === 'gate' && e.payload.gateId === 'termbase')
		expect(gateEvent).toBeDefined()
		const states = await readStates(pid)
		expect(states.extract_terms?.status).toBe('done')
		expect(states.translate?.status).toBe('pending') // gate chưa approve — không dispatch
		expect(activeRunExists(pid)).toBe(false)
	})

	test('nhánh độc lập chạy cả 2: subs approved + build_subtitles done → mux_sub và dub_plan cùng dispatch', async () => {
		const pid = await createProject()
		await evaluate(pid)
		for (const s of ['demux', 'separate', 'transcribe', 'extract_terms', 'translate', 'build_subtitles'] as StageId[])
			await fakeDone(pid, s)
		await setGate(pid, 'termbaseGate', 'approved')
		await setGate(pid, 'subsGate', 'approved')

		const executed: string[] = []
		const originals: Record<string, unknown> = {}
		for (const stage of ['mux_sub', 'dub_plan'] as StageId[]) {
			originals[stage] = STAGE_EXECUTORS[stage]
			STAGE_EXECUTORS[stage] = {
				run: async () => {
					executed.push(stage)
					await new Promise((r) => setTimeout(r, 20)) // giả lập work
					throw new Error(`${stage} stub fail`)
				}
			}
		}
		try {
			await startPipeline(pid)
			await waitForIdle(pid)
		} finally {
			for (const stage of ['mux_sub', 'dub_plan'] as StageId[]) STAGE_EXECUTORS[stage] = originals[stage] as never
		}
		expect(executed.sort()).toEqual(['dub_plan', 'mux_sub']) // cả 2 nhánh được dispatch
	})

	test('409 khi run active (re-run kèm danh sách stage running); 409 uploading; 404 không có project', async () => {
		const pid = await createProject()
		const demuxOriginal = STAGE_EXECUTORS.demux
		let release: () => void = () => {}
		const gate = new Promise<void>((r) => (release = r))
		STAGE_EXECUTORS.demux = { run: async () => { await gate } }
		try {
			const started = await startPipeline(pid)
			expect(started.ok).toBe(true)
			expect(activeRunExists(pid)).toBe(true)

			const second = await startPipeline(pid)
			expect(second.ok).toBe(false)
			if (!second.ok) expect(second.reason).toBe('active')

			// re-run giữa run → 409 + danh sách stage đang chạy (guard v2)
			for (let i = 0; i < 500 && (await readStates(pid)).demux?.status !== 'running'; i++) await Bun.sleep(2)
			const stageRun = await runStage(pid, 'separate')
			expect(stageRun.ok).toBe(false)
			if (!stageRun.ok) {
				expect(stageRun.reason).toBe('active')
				expect(stageRun.runningStages).toEqual(['demux'])
			}

			// uploading → 409
			const uploading = await createProject({ status: 'uploading' })
			const up = await startPipeline(uploading)
			expect(up.ok).toBe(false)
			if (!up.ok) expect(up.reason).toBe('uploading')

			// project không tồn tại
			const missing = await startPipeline('88888888-8888-4888-8888-888888888888')
			expect(missing.ok).toBe(false)
			if (!missing.ok) expect(missing.reason).toBe('not-found')

			release()
			await waitForIdle(pid)
			expect(activeRunExists(pid)).toBe(false)
		} finally {
			STAGE_EXECUTORS.demux = demuxOriginal
		}
	})
})

// ── Re-run v2 — reset EAGER downstream + event reset + gate null ─────────────

describe('runStage v2 — re-run luôn chạy thật + reset EAGER subtree', () => {
	// Swap executor ghi đủ outputs + đếm lần gọi; trả map gốc cho restore.
	function countingOutputsExecutor(stageId: StageId, calls: Record<string, number>): StageExecutor {
		return {
			run: async (ctx) => {
				calls[stageId] = (calls[stageId] ?? 0) + 1
				for (const rel of stageOutputs(stageId)) await put(ctx.projectId, rel)
			}
		}
	}

	function swapExecutors(stages: StageId[], calls: Record<string, number>): Array<[StageId, StageExecutor]> {
		const originals: Array<[StageId, StageExecutor]> = []
		for (const stage of stages) {
			originals.push([stage, STAGE_EXECUTORS[stage]])
			STAGE_EXECUTORS[stage] = countingOutputsExecutor(stage, calls)
		}
		return originals
	}

	function restoreExecutors(originals: Array<[StageId, StageExecutor]>): void {
		for (const [stage, executor] of originals) STAGE_EXECUTORS[stage] = executor
	}

	test('re-run transcribe: subtree về pending + artifacts/error xoá khỏi disk + upstream giữ nguyên', async () => {
		const pid = await createProject()
		await evaluate(pid)
		for (const s of STAGE_IDS) await fakeDone(pid, s)
		await setGate(pid, 'termbaseGate', 'approved')
		await setGate(pid, 'subsGate', 'approved')
		// error log + artifact "rác" của downstream — reset phải dọn sạch
		await writeStageError(pid, 'translate', { phase: 'invoke', message: 'llm cũ', detail: {} })
		await writeStageError(pid, 'mux_dub', { phase: 'encode', message: 'ffmpeg cũ', detail: {} })

		const calls: Record<string, number> = {}
		const originals = swapExecutors(['extract_terms'], calls)
		// transcribe giữ RUNNING (gated) — trạng thái giữa re-run quan sát deterministic
		let release: () => void = () => {}
		const held = new Promise<void>((r) => (release = r))
		const transcribeOriginal = STAGE_EXECUTORS.transcribe
		STAGE_EXECUTORS.transcribe = {
			run: async (ctx) => {
				calls.transcribe = (calls.transcribe ?? 0) + 1
				await held // giữ running — chưa ghi output gì
				for (const rel of stageOutputs('transcribe')) await put(ctx.projectId, rel)
			}
		}
		try {
			const events: BusEvent[] = []
			const unsubscribe = subscribe(pid, undefined, (e) => events.push(e))
			const result = await runStage(pid, 'transcribe')
			expect(result.ok).toBe(true)
			// đợi executor thật sự start (reset đã hoàn tất TRƯỚC đó — thứ tự publish
			// reset → ghi DB → mở run → cascade dispatch)
			for (let i = 0; i < 500 && (await readStates(pid)).transcribe?.status !== 'running'; i++) await Bun.sleep(2)

			// giữa re-run: toàn bộ subtree đã reset trước khi transcribe start
			const mid = await readStates(pid)
			expect(mid.transcribe?.status).toBe('running')
			expect(mid.extract_terms?.status).toBe('pending')
			expect(mid.translate?.status).toBe('pending')
			expect(mid.mux_dub?.status).toBe('pending')
			expect(mid.demux?.status).toBe('done') // upstream không đụng
			expect(mid.separate?.status).toBe('done')
			// artifacts của subtree xoá NGAY lúc reset; upstream giữ nguyên
			expect(await Bun.file(path.join(dirOf(pid), 'transcript.json')).exists()).toBe(false)
			expect(await Bun.file(path.join(dirOf(pid), 'translation.json')).exists()).toBe(false)
			expect(await Bun.file(path.join(dirOf(pid), 'dub.mp4')).exists()).toBe(false)
			expect(await Bun.file(path.join(dirOf(pid), 'metadata.json')).exists()).toBe(true)
			// error logs của subtree xoá
			expect(await Bun.file(path.join(dirOf(pid), 'errors', 'translate.json')).exists()).toBe(false)
			expect(await Bun.file(path.join(dirOf(pid), 'errors', 'mux_dub.json')).exists()).toBe(false)
			// ĐÚNG 1 event reset với subtree topo order (transcribe → mux_dub)
			const resets = resetEventsOf(events)
			expect(resets).toHaveLength(1)
			expect(resets[0].payload).toEqual({
				stageIds: [
					'transcribe',
					'extract_terms',
					'translate',
					'build_subtitles',
					'mux_sub',
					'dub_plan',
					'dub_tts',
					'dub_fit',
					'mux_dub'
				]
			})

			release()
			await waitForIdle(pid)
			unsubscribe()

			// cascade: transcribe done → extract_terms chạy (fake) → done → gate
			// termbase quay lại awaiting-review → run kết thúc (translate chờ duyệt)
			const end = await readStates(pid)
			expect(end.transcribe?.status).toBe('done')
			expect(end.extract_terms?.status).toBe('done')
			expect(end.translate?.status).toBe('pending')
			const [row] = await db.select().from(projects).where(eq(projects.id, pid))
			expect(row.termbaseGate).toBe('awaiting-review')
			expect(calls.transcribe).toBe(1)
			expect(calls.extract_terms).toBe(1)
			expect(activeRunExists(pid)).toBe(false)
		} finally {
			release() // phòng test fail giữa chừng — không treo run của test kế
			STAGE_EXECUTORS.transcribe = transcribeOriginal
			restoreExecutors(originals)
		}
	})

	test('re-run demux: subtree chứa CẢ gate owner → 2 gate null + gate event; cascade dừng ở gate chờ duyệt', async () => {
		const pid = await createProject()
		await evaluate(pid)
		for (const s of STAGE_IDS) await fakeDone(pid, s)
		await setGate(pid, 'termbaseGate', 'approved')
		await setGate(pid, 'subsGate', 'approved')

		const calls: Record<string, number> = {}
		// re-run demux — subtree = mọi stage khác; cascade chạy lại demux → … →
		// extract_terms done → termbase awaiting-review → translate dừng chờ duyệt
		const originals = swapExecutors(['demux', 'separate', 'transcribe', 'extract_terms'], calls)
		try {
			const events: BusEvent[] = []
			const unsubscribe = subscribe(pid, undefined, (e) => events.push(e))
			expect((await runStage(pid, 'demux')).ok).toBe(true)
			await waitForIdle(pid)
			unsubscribe()

			const [row] = await db.select().from(projects).where(eq(projects.id, pid))
			expect(row.termbaseGate).toBe('awaiting-review') // null lúc reset → done lần nữa → awaiting
			expect(row.subsGate).toBeNull() // build_subtitles chưa chạy lại → vẫn null
			const gateNullEvents = events.filter(
				(e) => e.type === 'gate' && (e.payload as { state: unknown }).state === null
			)
			expect(gateNullEvents).toHaveLength(2) // termbase + subs cùng lúc reset
			const end = await readStates(pid)
			for (const stage of ['demux', 'separate', 'transcribe', 'extract_terms'] as StageId[]) {
				expect(end[stage]?.status, stage).toBe('done') // chạy lại thật tới gate
			}
			expect(end.translate?.status).toBe('pending') // gate chờ duyệt
			expect(calls.demux).toBe(1)
			expect(calls.extract_terms).toBe(1)
			expect(calls.translate).toBeUndefined() // chưa tới lượt
		} finally {
			restoreExecutors(originals)
		}
	})

	test('re-run translate: termbase GIỮ approved (extract_terms ngoài subtree), subs về null rồi awaiting lại', async () => {
		const pid = await createProject()
		await evaluate(pid)
		for (const s of STAGE_IDS) await fakeDone(pid, s)
		await setGate(pid, 'termbaseGate', 'approved')
		await setGate(pid, 'subsGate', 'approved')

		const calls: Record<string, number> = {}
		const originals = swapExecutors(['translate', 'build_subtitles'], calls)
		try {
			expect((await runStage(pid, 'translate')).ok).toBe(true)
			await waitForIdle(pid)

			const [row] = await db.select().from(projects).where(eq(projects.id, pid))
			expect(row.termbaseGate).toBe('approved') // extract_terms ngoài subtree
			expect(row.subsGate).toBe('awaiting-review') // null lúc reset → done lần nữa → awaiting
			const end = await readStates(pid)
			expect(end.translate?.status).toBe('done')
			expect(end.build_subtitles?.status).toBe('done')
			expect(end.mux_sub?.status).toBe('pending') // fan-out chờ duyệt subs
			expect(calls.translate).toBe(1)
			expect(calls.build_subtitles).toBe(1)
		} finally {
			restoreExecutors(originals)
		}
	})

	test('re-run dub_plan: dub/tts xoá CẢ THƯ MỤC (units + manifest); dub chain chạy lại tới mux_dub', async () => {
		const pid = await createProject()
		await evaluate(pid)
		for (const s of STAGE_IDS) await fakeDone(pid, s)
		await setGate(pid, 'termbaseGate', 'approved')
		await setGate(pid, 'subsGate', 'approved')
		// units TTS nằm ngoài STAGE_OUTPUTS (chỉ manifest được liệt kê) — phải bị
		// xoá cùng thư mục
		await put(pid, 'dub/tts/unit-001.wav', 'wav-bytes-cũ')
		await put(pid, 'dub/tts/unit-002.wav', 'wav-bytes-cũ')

		const calls: Record<string, number> = {}
		const originals = swapExecutors(['dub_plan', 'dub_tts', 'dub_fit', 'mux_dub'], calls)
		try {
			expect((await runStage(pid, 'dub_plan')).ok).toBe(true)
			// NGAY sau reset (trước khi fake dub_tts kịp ghi lại) — manifest đã mất
			expect(await Bun.file(path.join(dirOf(pid), 'dub/tts/manifest.json')).exists()).toBe(false)
			await waitForIdle(pid)

			// unit wavs KHÔNG nằm trong STAGE_OUTPUTS — chỉ xoá cả thư mục mới dọn sạch
			expect(await Bun.file(path.join(dirOf(pid), 'dub/tts/unit-001.wav')).exists()).toBe(false)
			expect(await Bun.file(path.join(dirOf(pid), 'dub/tts/unit-002.wav')).exists()).toBe(false)
			const end = await readStates(pid)
			for (const stage of ['dub_plan', 'dub_tts', 'dub_fit', 'mux_dub'] as StageId[]) {
				expect(end[stage]?.status, stage).toBe('done')
			}
			expect(end.mux_sub?.status).toBe('done') // nhánh sub không đụng
			for (const stage of ['dub_plan', 'dub_tts', 'dub_fit', 'mux_dub'] as StageId[]) {
				expect(calls[stage], stage).toBe(1) // cả chain chạy lại thật
			}
		} finally {
			restoreExecutors(originals)
		}
	})

	test('re-run stage done với mọi thứ giữ nguyên → vẫn chạy thật (không cache hit)', async () => {
		const pid = await createProject()
		await evaluate(pid)
		await fakeDone(pid, 'demux')
		await fakeDone(pid, 'separate')

		const calls: Record<string, number> = {}
		// extract_terms cũng swap — cascade sau transcribe done dispatch nó (fake),
		// tránh executor thật chạm mock LLM thiếu provider
		const originals = swapExecutors(['transcribe', 'extract_terms'], calls)
		try {
			const first = await runStage(pid, 'transcribe')
			expect(first.ok).toBe(true)
			await waitForIdle(pid)
			expect(calls.transcribe).toBe(1)

			// re-run lần 2 — inputs/config không đổi → vẫn phải dispatch (re-run luôn thật)
			const second = await runStage(pid, 'transcribe')
			expect(second.ok).toBe(true)
			await waitForIdle(pid)
			expect(calls.transcribe).toBe(2)
		} finally {
			restoreExecutors(originals)
		}
	})

	test('re-run mux_sub (edge ON): subtree gồm mux_dub; mux_dub chỉ chạy lại sau mux_sub done', async () => {
		const pid = await createProject()
		await evaluate(pid)
		for (const s of STAGE_IDS) await fakeDone(pid, s)
		await setGate(pid, 'termbaseGate', 'approved')
		await setGate(pid, 'subsGate', 'approved')

		const calls: Record<string, number> = {}
		const originals = swapExecutors(['mux_sub', 'mux_dub'], calls)
		try {
			expect((await runStage(pid, 'mux_sub')).ok).toBe(true)
			await waitForIdle(pid)

			// subtree = [mux_sub, mux_dub] — các stage khác không đụng
			expect(calls.mux_sub).toBe(1)
			expect(calls.mux_dub).toBe(1) // dep done → dispatch nối tiếp
			const end = await readStates(pid)
			expect(end.dub_fit?.status).toBe('done')
			expect(end.dub_plan?.status).toBe('done')
			// artifacts dub chain không bị xoá (ngoài subtree)
			expect(await Bun.file(path.join(dirOf(pid), 'dub/plan.json')).exists()).toBe(true)
		} finally {
			restoreExecutors(originals)
		}
	})

	test('re-run khi không còn run active + stage lạ → bad-stage; project lạ → not-found; uploading → 409', async () => {
		const pid = await createProject()
		await evaluate(pid)
		expect((await runStage(pid, 'not-a-stage' as StageId))).toEqual({ ok: false, reason: 'bad-stage' })
		expect(await runStage('99999999-9999-4999-8999-999999999999', 'demux')).toEqual({
			ok: false,
			reason: 'not-found'
		})
		const uploading = await createProject({ status: 'uploading' })
		expect(await runStage(uploading, 'demux')).toEqual({ ok: false, reason: 'uploading' })
	})
})

// ── Stop — per-stage Stop + Stop all (pipeline-run-controls 01) ─────────────

describe('stop — per-stage Stop + Stop all (pipeline-run-controls 01)', () => {
	// Executor "đang chạy thật": ghi nửa outputs, spawn process sống lâu + setPid
	// (pid nằm DB — đúng pattern executor thật qua onSpawn), rồi chờ process
	// chết. Stop kill pid (SIGTERM qua killByPid) → child exit → executor unwind
	// → finalize thấy cancel flag → stopped. Trả handle để test assert process
	// chết thật + dọn safety net.
	function spawnAndHoldExecutor(
		writeBeforeHold: string[]
	): { executor: StageExecutor; spawnedPid: () => number | null; cleanup: () => Promise<void> } {
		let child: Bun.Subprocess<'ignore', 'ignore', 'ignore'> | null = null
		return {
			spawnedPid: () => child?.pid ?? null,
			cleanup: async () => {
				if (!child) return
				child.kill('SIGKILL')
				await child.exited.catch(() => {})
			},
			executor: {
				run: async (ctx) => {
					for (const rel of writeBeforeHold) await put(ctx.projectId, rel)
					child = Bun.spawn(['sleep', '60'], { stdout: 'ignore', stderr: 'ignore' })
					await ctx.setPid(child.pid)
					await child.exited // Stop kill pid → exit → unwind (như executor thật)
				}
			}
		}
	}

	test('stop stage đang chạy → process con chết thật, stopped, outputs nửa vời xoá, không error file, run kết thúc', async () => {
		const pid = await createProject()
		await evaluate(pid)
		// metadata.json ghi sẵn — "nửa vời" (demux outputs còn thiếu original.wav
		// + muted.mp4); stop phải xoá nó khỏi disk
		const demux = spawnAndHoldExecutor(['metadata.json'])
		const demuxOriginal = STAGE_EXECUTORS.demux
		const separateOriginal = STAGE_EXECUTORS.separate
		STAGE_EXECUTORS.demux = demux.executor
		// safety: nếu engine dispatch nhầm downstream, stub fail lộ ra status
		STAGE_EXECUTORS.separate = notImplementedExecutor('separate')
		try {
			expect((await startPipeline(pid)).ok).toBe(true)
			for (let i = 0; i < 500 && (await readStates(pid)).demux?.status !== 'running'; i++) await Bun.sleep(2)
			for (let i = 0; i < 500 && demux.spawnedPid() === null; i++) await Bun.sleep(2)
			const childPid = demux.spawnedPid()
			expect(childPid).not.toBeNull()

			const result = await stopStage(pid, 'demux')
			expect(result.ok).toBe(true)

			// process con chết thật do stop (SIGTERM kết thúc sleep trên unix)
			const exited = await Promise.race([demux.cleanup().then(() => true), Bun.sleep(2000).then(() => false)])
			expect(exited).toBe(true)

			await waitForIdle(pid)

			const states = await readStates(pid)
			expect(states.demux?.status).toBe('stopped')
			expect(states.demux?.phase).toBeNull()
			expect(states.demux?.pid).toBeNull()
			expect(await Bun.file(path.join(dirOf(pid), 'metadata.json')).exists()).toBe(false) // nửa vời xoá
			expect(await Bun.file(path.join(dirOf(pid), 'errors', 'demux.json')).exists()).toBe(false) // KHÔNG error file
			// downstream không dispatch (dep stopped không fulfilled) + run kết thúc
			expect(states.separate?.status).toBe('pending')
			expect(activeRunExists(pid)).toBe(false)
		} finally {
			STAGE_EXECUTORS.demux = demuxOriginal
			STAGE_EXECUTORS.separate = separateOriginal
			await demux.cleanup()
		}
	})

	test('stop stage không running → not-running; stage lạ → bad-stage; project lạ → not-found (route map 409/400/404)', async () => {
		const pid = await createProject()
		await evaluate(pid) // không run — không gì in-flight
		expect(await stopStage(pid, 'demux')).toEqual({ ok: false, reason: 'not-running' })

		await fakeDone(pid, 'demux')
		expect(await stopStage(pid, 'demux')).toEqual({ ok: false, reason: 'not-running' }) // done cũng không stop được

		// engine signature nhận StageId — bad-stage chỉ chạm được qua route (cast
		// như route truyền params.stageId chưa validate)
		expect(await stopStage(pid, 'not-a-stage' as StageId)).toEqual({ ok: false, reason: 'bad-stage' })
		expect(await stopStage('99999999-9999-4999-8999-999999999999', 'demux')).toEqual({
			ok: false,
			reason: 'not-found'
		})
	})

	test('stop all: mọi stage running → stopped (process chết, outputs xoá, không error file); run kết thúc', async () => {
		const pid = await createProject()
		await evaluate(pid)
		// subs approved → mux_sub + dub_plan dispatch đồng thời (nhánh độc lập)
		for (const stage of ['demux', 'separate', 'transcribe', 'extract_terms', 'translate', 'build_subtitles'] as StageId[]) {
			await fakeDone(pid, stage)
		}
		await setGate(pid, 'termbaseGate', 'approved')
		await setGate(pid, 'subsGate', 'approved')
		const muxSub = spawnAndHoldExecutor(['sub.mp4'])
		const dubPlan = spawnAndHoldExecutor(['dub/plan.json'])
		const muxSubOriginal = STAGE_EXECUTORS.mux_sub
		const dubPlanOriginal = STAGE_EXECUTORS.dub_plan
		STAGE_EXECUTORS.mux_sub = muxSub.executor
		STAGE_EXECUTORS.dub_plan = dubPlan.executor
		try {
			expect((await startPipeline(pid)).ok).toBe(true)
			for (let i = 0; i < 500; i++) {
				const states = await readStates(pid)
				if (states.mux_sub?.status === 'running' && states.dub_plan?.status === 'running') break
				await Bun.sleep(2)
			}
			for (let i = 0; i < 500 && (muxSub.spawnedPid() === null || dubPlan.spawnedPid() === null); i++) await Bun.sleep(2)
			expect(muxSub.spawnedPid()).not.toBeNull()
			expect(dubPlan.spawnedPid()).not.toBeNull()

			const result = await stopAllStages(pid)
			expect(result.ok).toBe(true)
			if (result.ok) expect(result.stopped.sort()).toEqual(['dub_plan', 'mux_sub'])

			// cả 2 process chết thật
			const exited1 = await Promise.race([muxSub.cleanup().then(() => true), Bun.sleep(2000).then(() => false)])
			expect(exited1).toBe(true)
			const exited2 = await Promise.race([dubPlan.cleanup().then(() => true), Bun.sleep(2000).then(() => false)])
			expect(exited2).toBe(true)

			await waitForIdle(pid)
			const states = await readStates(pid)
			expect(states.mux_sub?.status).toBe('stopped')
			expect(states.dub_plan?.status).toBe('stopped')
			expect(await Bun.file(path.join(dirOf(pid), 'sub.mp4')).exists()).toBe(false) // outputs nửa vời xoá
			expect(await Bun.file(path.join(dirOf(pid), 'dub', 'plan.json')).exists()).toBe(false)
			expect(await Bun.file(path.join(dirOf(pid), 'errors', 'mux_sub.json')).exists()).toBe(false)
			expect(await Bun.file(path.join(dirOf(pid), 'errors', 'dub_plan.json')).exists()).toBe(false)
			expect(activeRunExists(pid)).toBe(false) // hết in-flight → run kết thúc
		} finally {
			STAGE_EXECUTORS.mux_sub = muxSubOriginal
			STAGE_EXECUTORS.dub_plan = dubPlanOriginal
			await muxSub.cleanup()
			await dubPlan.cleanup()
		}
	})

	test('stop all khi không có gì chạy → no-op vô hại (stopped rỗng)', async () => {
		const pid = await createProject()
		await evaluate(pid)
		expect(await stopAllStages(pid)).toEqual({ ok: true, stopped: [] })
		expect(await stopAllStages('99999999-9999-4999-8999-999999999999')).toEqual({ ok: false, reason: 'not-found' })
	})

	// Executor fake hoàn thành: ghi đủ outputs → finalize done. Counter tùy chọn
	// cho spy (assert executor KHÔNG được dispatch).
	function fakeOutputsExecutor(stageId: StageId, calls?: Record<string, number>): StageExecutor {
		return {
			run: async (ctx) => {
				if (calls) calls[stageId] = (calls[stageId] ?? 0) + 1
				for (const rel of stageOutputs(stageId)) await put(ctx.projectId, rel)
			}
		}
	}

	test('downstream của stage stopped KHÔNG dispatch; nhánh song song chạy tới xong', async () => {
		const pid = await createProject()
		await evaluate(pid)
		for (const stage of ['demux', 'separate', 'transcribe', 'extract_terms', 'translate', 'build_subtitles'] as StageId[]) {
			await fakeDone(pid, stage)
		}
		await setGate(pid, 'termbaseGate', 'approved')
		await setGate(pid, 'subsGate', 'approved')
		const calls: Record<string, number> = {}
		const muxSub = spawnAndHoldExecutor(['sub.mp4'])
		const originals: Array<[StageId, StageExecutor]> = []
		const swap = (stage: StageId, executor: StageExecutor) => {
			originals.push([stage, STAGE_EXECUTORS[stage]])
			STAGE_EXECUTORS[stage] = executor
		}
		swap('mux_sub', muxSub.executor)
		swap('dub_plan', fakeOutputsExecutor('dub_plan'))
		swap('dub_tts', fakeOutputsExecutor('dub_tts'))
		swap('dub_fit', fakeOutputsExecutor('dub_fit'))
		swap('mux_dub', fakeOutputsExecutor('mux_dub', calls))
		try {
			expect((await startPipeline(pid)).ok).toBe(true)
			for (let i = 0; i < 500 && (await readStates(pid)).mux_sub?.status !== 'running'; i++) await Bun.sleep(2)
			for (let i = 0; i < 500 && muxSub.spawnedPid() === null; i++) await Bun.sleep(2)

			// stop mux_sub — dub chain (dub_plan → dub_tts → dub_fit) đang chạy song
			// song phải tới nơi tới chốn; mux_dub cần mux_sub done → không bao giờ
			// được dispatch
			expect((await stopStage(pid, 'mux_sub')).ok).toBe(true)
			const exited = await Promise.race([muxSub.cleanup().then(() => true), Bun.sleep(2000).then(() => false)])
			expect(exited).toBe(true)
			await waitForIdle(pid)

			const states = await readStates(pid)
			expect(states.mux_sub?.status).toBe('stopped')
			expect(states.dub_plan?.status).toBe('done') // nhánh song song chạy tới xong
			expect(states.dub_tts?.status).toBe('done')
			expect(states.dub_fit?.status).toBe('done')
			expect(states.mux_dub?.status).toBe('pending') // dep stopped → giữ pending
			expect(calls.mux_dub ?? 0).toBe(0) // executor mux_dub KHÔNG được dispatch
			expect(activeRunExists(pid)).toBe(false)
		} finally {
			for (const [stage, executor] of originals) STAGE_EXECUTORS[stage] = executor
			await muxSub.cleanup()
		}
	})
})

// ── Error flag qua stage events (audit S3 — mirror probe) ────────────────────

describe('stage events mang error flag (audit S3 — UI bật/tắt error box live)', () => {
	test('stage fail giữa run: event failed mang error:true (không cần refresh)', async () => {
		const pid = await createProject()
		const events: BusEvent[] = []
		const unsubscribe = subscribe(pid, undefined, (e) => events.push(e))
		const demuxOriginal = STAGE_EXECUTORS.demux
		STAGE_EXECUTORS.demux = {
			run: async () => {
				throw Object.assign(new Error('boom audit'), { phase: 'extract' })
			}
		}
		try {
			const result = await runStage(pid, 'demux')
			expect(result.ok).toBe(true)
			await waitForIdle(pid)
		} finally {
			STAGE_EXECUTORS.demux = demuxOriginal
			unsubscribe()
		}
		const failed = stageEventsOf(events, 'demux').find((e) => e.payload.status === 'failed')
		expect(failed).toBeDefined()
		expect(failed?.payload.error).toBe(true)
		expect(failed?.payload.phase).toBe('extract') // phase giữ nguyên như hiện tại
	})

	test('re-run stage failed thành công: event done mang error:false + error file xoá sau run', async () => {
		const pid = await createProject()
		await evaluate(pid)
		await fakeDone(pid, 'demux')
		await fakeDone(pid, 'separate')
		await db
			.update(stageStates)
			.set({ status: 'failed', phase: 'submit' })
			.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, 'transcribe')))
		await writeStageError(pid, 'transcribe', { phase: 'submit', message: 'submit 400', detail: {} })

		const events: BusEvent[] = []
		const unsubscribe = subscribe(pid, undefined, (e) => events.push(e))
		const transcribeOriginal = STAGE_EXECUTORS.transcribe
		const extractOriginal = STAGE_EXECUTORS.extract_terms
		STAGE_EXECUTORS.transcribe = {
			run: async (ctx) => {
				for (const rel of stageOutputs('transcribe')) await put(ctx.projectId, rel)
			}
		}
		// extract_terms patch stub — tránh executor thật đọc transcript fake
		STAGE_EXECUTORS.extract_terms = notImplementedExecutor('extract_terms')
		try {
			const result = await runStage(pid, 'transcribe')
			expect(result.ok).toBe(true)
			await waitForIdle(pid)
		} finally {
			STAGE_EXECUTORS.transcribe = transcribeOriginal
			STAGE_EXECUTORS.extract_terms = extractOriginal
			unsubscribe()
		}
		const done = stageEventsOf(events, 'transcribe').find((e) => e.payload.status === 'done')
		expect(done).toBeDefined()
		expect(done?.payload.error).toBe(false)
		expect(await Bun.file(path.join(dirOf(pid), 'errors', 'transcribe.json')).exists()).toBe(false)
	})

	test('re-run BẮT ĐẦU: error file xoá TRƯỚC khi executor chạy xong + event pending mang error:false', async () => {
		const pid = await createProject()
		await evaluate(pid)
		await fakeDone(pid, 'demux')
		await fakeDone(pid, 'separate')
		await db
			.update(stageStates)
			.set({ status: 'failed', phase: 'submit' })
			.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, 'transcribe')))
		await writeStageError(pid, 'transcribe', { phase: 'submit', message: 'attempt-cũ', detail: {} })

		// executor giữ chạy (gate chưa mở) — khối sạch-sớm phải xoá error file
		// TRƯỚC LÚC executor kết thúc, không đợi thành công
		const executorSaw = { started: false, errorFile: false }
		let release: () => void = () => {}
		const gate = new Promise<void>((r) => (release = r))
		const events: BusEvent[] = []
		const unsubscribe = subscribe(pid, undefined, (e) => events.push(e))
		const transcribeOriginal = STAGE_EXECUTORS.transcribe
		STAGE_EXECUTORS.transcribe = {
			run: async () => {
				executorSaw.started = true
				executorSaw.errorFile = await Bun.file(path.join(dirOf(pid), 'errors', 'transcribe.json')).exists()
				await gate
			}
		}
		try {
			const result = await runStage(pid, 'transcribe')
			expect(result.ok).toBe(true)
			for (let i = 0; i < 500 && !executorSaw.started; i++) await Bun.sleep(2)
			expect(executorSaw.started).toBe(true)
			expect(executorSaw.errorFile).toBe(false) // đã xoá khi executor mới start
			expect(await Bun.file(path.join(dirOf(pid), 'errors', 'transcribe.json')).exists()).toBe(false)
			const pending = stageEventsOf(events, 'transcribe').find((e) => e.payload.status === 'pending')
			expect(pending).toBeDefined()
			expect(pending?.payload.error).toBe(false)
		} finally {
			release()
			await waitForIdle(pid)
			STAGE_EXECUTORS.transcribe = transcribeOriginal
			unsubscribe()
		}
	})

	test('fail lần nữa sau re-run: error file MỚI ghi đè — history vẫn chỉ 1 attempt gần nhất', async () => {
		const pid = await createProject()
		const demuxOriginal = STAGE_EXECUTORS.demux
		STAGE_EXECUTORS.demux = {
			run: async () => {
				throw Object.assign(new Error('attempt-1'), { phase: 'probe' })
			}
		}
		try {
			expect((await runStage(pid, 'demux')).ok).toBe(true)
			await waitForIdle(pid)
		} finally {
			STAGE_EXECUTORS.demux = demuxOriginal
		}
		const first = JSON.parse(await Bun.file(path.join(dirOf(pid), 'errors', 'demux.json')).text()) as { message: string }
		expect(first.message).toBe('attempt-1')

		STAGE_EXECUTORS.demux = {
			run: async () => {
				throw Object.assign(new Error('attempt-2'), { phase: 'probe' })
			}
		}
		const events: BusEvent[] = []
		const unsubscribe = subscribe(pid, undefined, (e) => events.push(e))
		try {
			expect((await runStage(pid, 'demux')).ok).toBe(true)
			await waitForIdle(pid)
		} finally {
			STAGE_EXECUTORS.demux = demuxOriginal
			unsubscribe()
		}
		const second = JSON.parse(await Bun.file(path.join(dirOf(pid), 'errors', 'demux.json')).text()) as { message: string }
		expect(second.message).toBe('attempt-2') // ghi đè — không cộng dồn
		const failed = stageEventsOf(events, 'demux').find((e) => e.payload.status === 'failed')
		expect(failed?.payload.error).toBe(true) // error flag trở lại cùng error file mới
	})
})

describe('buildSnapshot — shape event snapshot + detail GET /pipeline', () => {
	test('snapshot: projectId, active, gates, stages đủ 11 với error flag', async () => {
		const pid = await createProject()
		await evaluate(pid)
		await writeStageError(pid, 'demux', { phase: 'probe', message: 'x', detail: {} })
		const snap = await buildSnapshot(pid)
		expect(snap).not.toBeNull()
		expect(snap?.projectId).toBe(pid)
		expect(snap?.active).toBe(false)
		expect(snap?.gates).toEqual({ termbase: null, subs: null })
		expect(snap?.stages).toHaveLength(11)
		const demux = snap?.stages.find((s) => s.stageId === 'demux')
		expect(demux?.error).toBe(true)
		const separate = snap?.stages.find((s) => s.stageId === 'separate')
		expect(separate?.error).toBe(false)
	})

	test('snapshot project không tồn tại → null', async () => {
		expect(await buildSnapshot('77777777-7777-4777-8777-777777777777')).toBeNull()
	})

	test('detail GET /pipeline: inputFile = tên thật artifact input trên disk; không còn cacheKey', async () => {
		// createProject mặc định ghi input.mp4 vào project dir
		const pid = await createProject()
		const detail = await buildPipelineDetail(pid)
		expect(detail?.inputFile).toBe('input.mp4')
		for (const stage of detail?.stages ?? []) {
			expect('cacheKey' in stage).toBe(false) // v2 bỏ cache mechanism
			expect(stage).toHaveProperty('updatedAt')
		}

		// Không có input trên disk (đang upload) → null — UI giữ placeholder glob
		const uploading = await createProject({ withInput: false })
		expect((await buildPipelineDetail(uploading))?.inputFile).toBeNull()

		// Project không tồn tại → null (buildSnapshot trả null trước)
		expect(await buildPipelineDetail('77777777-7777-4777-8777-777777777777')).toBeNull()
	})
})

// ── hết file — mọi seam dùng qua engine surface + bus subscribe ─────────────
