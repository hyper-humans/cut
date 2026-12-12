import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { and, eq, like } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { db } from '../../../db'
import { appConfig, projects, stageStates, type GateState } from '../../../db/schema'
import { getGlobalConfig, resolveProjectConfig } from '@api/config/global-config'
import { clearProjectBusForTests, publish, subscribe, type BusEvent } from '@api/pipeline/events'
import { computeCacheKey, stageOutputs, STAGE_IDS, type StageId } from '@api/pipeline/graph'
import {
	activeRunExists,
	buildPipelineDetail,
	buildSnapshot,
	evaluate,
	evaluateAndDispatchAfter,
	resetEngineForTests,
	runStage,
	setGateState,
	startPipeline,
	stopAllStages,
	stopStage,
	waitForIdle,
	type StageExecutor
} from '@api/pipeline/engine'
import { STAGE_EXECUTORS } from '@api/pipeline/stages/registry'
import { notImplementedExecutor } from '@api/__tests__/pipeline/stages/not-implemented.test-helper'
import { themeJsonContent } from '@api/__tests__/pipeline/theme-fixture.test-helper'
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

// Mô phỏng stage đã done: ghi đủ output artifacts + set status/cacheKey đúng key
// hiện tại (done ⟺ đủ artifacts + key khớp — spec §5). Gates set theo cần.
// theme.json ghi JSON parse được — cache key translate (translate-quality 04)
// + build_subtitles (translate-quality 05) fingerprintJson(theme.json).
async function fakeDone(pid: string, stageId: StageId, gates?: { termbase?: GateState; subs?: GateState }): Promise<void> {
	for (const rel of stageOutputs(stageId)) {
		if (rel === 'theme.json') await put(pid, rel, themeJsonContent())
		else await put(pid, rel)
	}
	const [row] = await db.select().from(projects).where(eq(projects.id, pid))
	const global = await getGlobalConfig()
	const key = await computeCacheKey(pid, stageId, {
		global,
		config: resolveProjectConfig(global, row)
	})
	expect(key).not.toBeNull()
	await db
		.update(stageStates)
		.set({ status: 'done', cacheKey: key, phase: null })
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

type StatusMap = Record<string, { status: string; phase: string | null; cacheKey: string | null; heldFailed: boolean; pid: number | null }>

async function readStates(pid: string): Promise<StatusMap> {
	const rows = await db.select().from(stageStates).where(eq(stageStates.projectId, pid))
	const map: StatusMap = {}
	for (const r of rows) map[r.stageId] = { status: r.status, phase: r.phase, cacheKey: r.cacheKey, heldFailed: r.heldFailed, pid: r.pid }
	return map
}

// ── evaluate: tính lại status toàn đồ thị ───────────────────────────────────

describe('evaluate — trạng thái ban đầu', () => {
	test('lần đầu: upsert đủ 11 rows; demux ready (có input), còn lại blocked', async () => {
		const pid = await createProject()
		await evaluate(pid)
		const states = await readStates(pid)
		expect(Object.keys(states)).toHaveLength(11)
		expect(states.demux?.status).toBe('ready')
		for (const stage of STAGE_IDS) {
			if (stage === 'demux') continue
			expect(states[stage]?.status).toBe('blocked')
		}
	})

	test('project không có input → demux cũng blocked', async () => {
		const pid = await createProject({ withInput: false })
		await evaluate(pid)
		expect((await readStates(pid)).demux?.status).toBe('blocked')
	})

	test('project không tồn tại → evaluate trả null, không tạo rows', async () => {
		const result = await evaluate('99999999-9999-4999-8999-999999999999')
		expect(result).toBeNull()
	})
})

describe('evaluate — dataflow ready theo input artifact (table-driven)', () => {
	const cases: Array<{
		name: string
		doneStages: StageId[]
		gates?: { termbase?: GateState; subs?: GateState }
		expectReady: StageId[]
		expectBlocked: StageId[]
	}> = [
		{
			name: 'demux done → separate ready, transcribe blocked',
			doneStages: ['demux'],
			expectReady: ['separate'],
			expectBlocked: ['transcribe']
		},
		{
			name: 'separate done → transcribe ready',
			doneStages: ['demux', 'separate'],
			expectReady: ['transcribe'],
			expectBlocked: ['extract_terms']
		},
		{
			name: 'transcribe done → extract_terms ready',
			doneStages: ['demux', 'separate', 'transcribe'],
			expectReady: ['extract_terms'],
			expectBlocked: ['translate']
		},
		{
			name: 'extract_terms done + gate null → translate blocked (gate chưa tới lượt)',
			doneStages: ['demux', 'separate', 'transcribe', 'extract_terms'],
			expectReady: [],
			expectBlocked: ['translate']
		},
		{
			name: 'extract_terms done + termbase awaiting-review → translate blocked',
			doneStages: ['demux', 'separate', 'transcribe', 'extract_terms'],
			gates: { termbase: 'awaiting-review' },
			expectReady: [],
			expectBlocked: ['translate']
		},
		{
			name: 'termbase approved → translate ready; subs gate chưa tới → không chặn translate',
			doneStages: ['demux', 'separate', 'transcribe', 'extract_terms'],
			gates: { termbase: 'approved' },
			expectReady: ['translate'],
			expectBlocked: ['build_subtitles', 'mux_sub', 'dub_plan']
		},
		{
			name: 'translate done → build_subtitles ready (chỉ cần termbase)',
			doneStages: ['demux', 'separate', 'transcribe', 'extract_terms', 'translate'],
			gates: { termbase: 'approved' },
			expectReady: ['build_subtitles'],
			expectBlocked: ['mux_sub', 'dub_plan']
		},
		{
			name: 'build_subtitles done + subs null → fan-out blocked cả 2 nhánh',
			doneStages: ['demux', 'separate', 'transcribe', 'extract_terms', 'translate', 'build_subtitles'],
			gates: { termbase: 'approved' },
			expectReady: [],
			expectBlocked: ['mux_sub', 'dub_plan']
		},
		{
			name: 'subs approved → mux_sub + dub_plan ready đồng thời (nhánh độc lập)',
			doneStages: ['demux', 'separate', 'transcribe', 'extract_terms', 'translate', 'build_subtitles'],
			gates: { termbase: 'approved', subs: 'approved' },
			expectReady: ['mux_sub', 'dub_plan'],
			expectBlocked: ['dub_tts']
		},
		{
			name: 'dub_plan done → dub_tts ready; mux_sub chưa done → mux_dub blocked (edge điều kiện ON)',
			doneStages: ['demux', 'separate', 'transcribe', 'extract_terms', 'translate', 'build_subtitles', 'dub_plan'],
			gates: { termbase: 'approved', subs: 'approved' },
			expectReady: ['mux_sub', 'dub_tts'],
			expectBlocked: ['dub_fit', 'mux_dub']
		},
		{
			name: 'dub_fit done + mux_sub chưa done → mux_dub blocked (edge điều kiện ON)',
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
			expectReady: ['mux_sub'],
			expectBlocked: ['mux_dub']
		},
		{
			name: 'dub_fit + mux_sub done → mux_dub ready (edge điều kiện ON — đủ cả 2 nhánh)',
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
			expectReady: ['mux_dub'],
			expectBlocked: []
		}
	]

	for (const c of cases) {
		test(c.name, async () => {
			const pid = await createProject()
			await evaluate(pid) // khởi tạo rows
			for (const stage of c.doneStages) await fakeDone(pid, stage, c.gates)
			await evaluate(pid)
			const states = await readStates(pid)
			for (const stage of c.expectReady) expect(states[stage]?.status, stage).toBe('ready')
			for (const stage of c.expectBlocked) expect(states[stage]?.status, stage).toBe('blocked')
		})
	}
})

describe('evaluate — skip theo outputs + edge mux_dub điều kiện OFF', () => {
	test('outputs.dub=false → dub chain + mux_dub skipped; mux_sub vẫn ready theo đường', async () => {
		const pid = await createProject()
		await evaluate(pid)
		for (const s of STAGE_IDS) await fakeDone(pid, s)
		await setGate(pid, 'termbaseGate', 'approved')
		await setGate(pid, 'subsGate', 'approved')
		await setOutputs(pid, { dub: false })
		await evaluate(pid)
		const states = await readStates(pid)
		expect(states.dub_plan?.status).toBe('skipped')
		expect(states.dub_tts?.status).toBe('skipped')
		expect(states.dub_fit?.status).toBe('skipped')
		expect(states.mux_dub?.status).toBe('skipped')
		expect(states.mux_sub?.status).toBe('done') // đã done trước đó, không skip nhánh sub
	})

	test('outputs.subtitles=false → mux_sub skipped; mux_dub key đổi (tự burn muted.mp4) → ready', async () => {
		const pid = await createProject()
		await evaluate(pid)
		for (const s of STAGE_IDS) await fakeDone(pid, s)
		await setGate(pid, 'termbaseGate', 'approved')
		await setGate(pid, 'subsGate', 'approved')
		await setOutputs(pid, { subtitles: false })
		await evaluate(pid)
		const states = await readStates(pid)
		expect(states.mux_sub?.status).toBe('skipped')
		expect(states.dub_plan?.status).toBe('done') // key không phụ thuộc checkbox
		// mux_dub nguồn video đổi (sub.mp4 → muted.mp4 tự burn) → key lệch → ready lại
		expect(states.mux_dub?.status).toBe('ready')
	})

	test('mux_dub edge OFF: dub_fit done + muted.mp4 + vi.srt (mux_sub skipped) → mux_dub ready', async () => {
		const pid = await createProject()
		await evaluate(pid)
		await setOutputs(pid, { subtitles: false })
		for (const s of ['demux', 'separate', 'transcribe', 'extract_terms', 'translate', 'build_subtitles'] as StageId[])
			await fakeDone(pid, s)
		await setGate(pid, 'termbaseGate', 'approved')
		await setGate(pid, 'subsGate', 'approved')
		for (const s of ['dub_plan', 'dub_tts', 'dub_fit'] as StageId[]) await fakeDone(pid, s)
		await evaluate(pid)
		const states = await readStates(pid)
		expect(states.mux_sub?.status).toBe('skipped')
		expect(states.mux_dub?.status).toBe('ready') // chỉ cần dub chain + vi.srt
	})

	test('mux_dub edge OFF nhưng vi.srt thiếu → mux_dub blocked', async () => {
		const pid = await createProject()
		await evaluate(pid)
		await setOutputs(pid, { subtitles: false })
		for (const s of STAGE_IDS) await fakeDone(pid, s)
		// xoá vi.srt (một trong outputs của build_subtitles → build_subtitles mất done)
		await rm(path.join(dirOf(pid), 'vi.srt'), { force: true })
		await setGate(pid, 'termbaseGate', 'approved')
		await setGate(pid, 'subsGate', 'approved')
		await evaluate(pid)
		const states = await readStates(pid)
		expect(states.build_subtitles?.status).not.toBe('done') // done ⟺ đủ artifacts
		expect(states.mux_dub?.status).toBe('blocked')
	})

	test('mux_dub edge ON: mux_sub failed (sticky) → mux_dub blocked dù dub chain done (spec §4.11 ready)', async () => {
		const pid = await createProject()
		await evaluate(pid)
		// mux_dub CHƯA chạy — chỉ mux_sub failed sau đó (downstream của failed
		// không bao giờ ready — HALT dataflow, spec §6)
		for (const s of STAGE_IDS) if (s !== 'mux_dub') await fakeDone(pid, s)
		await setGate(pid, 'termbaseGate', 'approved')
		await setGate(pid, 'subsGate', 'approved')
		await db
			.update(stageStates)
			.set({ status: 'failed', phase: 'encode' })
			.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, 'mux_sub')))
		await writeStageError(pid, 'mux_sub', { phase: 'encode', message: 'ffmpeg thoát mã 1', detail: {} })
		await evaluate(pid)
		const states = await readStates(pid)
		expect(states.mux_sub?.status).toBe('failed')
		expect(states.mux_dub?.status).toBe('blocked') // outputs.subtitles bật → mux_dub chỉ ready sau mux_sub done
	})
})

describe('evaluate — re-entry: key lệch → rơi về ready; failed sticky (HALT)', () => {
	test('demux done + nội dung input đổi → demux ready lại (cacheKey mismatch), downstream key đổi cũng rơi về ready', async () => {
		const pid = await createProject()
		await evaluate(pid)
		await fakeDone(pid, 'demux')
		await evaluate(pid)
		expect((await readStates(pid)).demux?.status).toBe('done')

		// đổi nội dung input (file nhỏ — content hash đổi)
		await put(pid, 'input.mp4', 'video-NOI-DUNG-MOI')
		await evaluate(pid)
		const states = await readStates(pid)
		expect(states.demux?.status).toBe('ready')
		// cacheKey cũ vẫn giữ (key của lần chạy sinh artifact hiện tại — artifacts cũ còn)
		expect(states.demux?.cacheKey).not.toBeNull()
	})

	test('failed sticky: demux failed giữ nguyên failed qua evaluate (không auto-retry), downstream blocked', async () => {
		const pid = await createProject()
		await evaluate(pid)
		await db
			.update(stageStates)
			.set({ status: 'failed', phase: 'probe' })
			.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, 'demux')))
		await writeStageError(pid, 'demux', { phase: 'probe', message: 'boom', detail: {} })
		await evaluate(pid)
		const states = await readStates(pid)
		expect(states.demux?.status).toBe('failed')
		expect(states.demux?.phase).toBe('probe')
		expect(states.separate?.status).toBe('blocked') // HALT — thiếu input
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

	test('evaluate publish event stage cho các row đổi status', async () => {
		const pid = await createProject()
		const received: BusEvent[] = []
		const unsubscribe = subscribe(pid, undefined, (e) => received.push(e))
		await evaluate(pid) // demux blocked → ready
		unsubscribe()
		const stageEvents = received.filter((e) => e.type === 'stage')
		expect(stageEvents.length).toBeGreaterThanOrEqual(1)
		const demux = stageEvents.find((e) => e.type === 'stage' && e.payload.stageId === 'demux')
		expect(demux).toBeDefined()
	})
})

// ── Dispatch: startPipeline / runStage với fake executor + stub ─────────────

describe('startPipeline — dispatch + gate plumbing + HALT', () => {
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
			// HALT: separate không bao giờ ready do thiếu input — blocked
			expect(states.separate?.status).toBe('blocked')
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
			expect(states.demux?.cacheKey).not.toBeNull()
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

	test('gate plumbing: extract_terms done (fake) → termbaseGate awaiting-review + gate event + translate blocked', async () => {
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
		expect(states.translate?.status).toBe('blocked') // gate chưa approve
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

	test('config đổi khi run active → stage done rơi ready được dispatch NGAY (spec §4 — không chờ run mới)', async () => {
		const pid = await createProject()
		await evaluate(pid)
		await fakeDone(pid, 'demux')
		await fakeDone(pid, 'separate')

		const executed: string[] = []
		let releaseTranscribe: () => void = () => {}
		const transcribeGate = new Promise<void>((r) => (releaseTranscribe = r))
		const separateOriginal = STAGE_EXECUTORS.separate
		const transcribeOriginal = STAGE_EXECUTORS.transcribe
		STAGE_EXECUTORS.separate = {
			run: async (ctx) => {
				executed.push('separate')
				for (const rel of stageOutputs('separate')) await put(ctx.projectId, rel)
			}
		}
		STAGE_EXECUTORS.transcribe = {
			run: async (ctx) => {
				executed.push('transcribe')
				for (const rel of stageOutputs('transcribe')) await put(ctx.projectId, rel)
				await transcribeGate // giữ run active cho tới khi config đổi xong
			}
		}
		// app_config singleton — save & restore quanh test (DB dev dùng chung)
		const [priorConfig] = await db.select().from(appConfig).where(eq(appConfig.id, 1))
		try {
			const result = await startPipeline(pid)
			expect(result.ok).toBe(true)
			// transcribe đang chạy (run active) — chờ executor start thật
			for (let i = 0; i < 500 && !executed.includes('transcribe'); i++) await Bun.sleep(2)
			expect(executed).toEqual(['transcribe'])

			// Mô phỏng route PUT /api/config (fix: đổi config → dispatch, không chỉ
			// evaluate): separate.model đổi → cache key separate lệch → done rơi
			// ready → dispatch NGAY trong lúc run còn active
			const data = { separate: { model: 'custom-model' } }
			await db
				.insert(appConfig)
				.values({ id: 1, data, updatedAt: new Date() })
				.onConflictDoUpdate({ target: appConfig.id, set: { data, updatedAt: new Date() } })
			await evaluateAndDispatchAfter(pid)
			for (let i = 0; i < 500 && !executed.includes('separate'); i++) await Bun.sleep(2)
			expect(executed.filter((s) => s === 'separate')).toHaveLength(1) // re-run dispatch giữa run

			releaseTranscribe()
			await waitForIdle(pid)

			const states = await readStates(pid)
			expect(states.separate?.status).toBe('done')
			expect(states.separate?.cacheKey).not.toBeNull()
			expect(states.transcribe?.status).toBe('done')
			expect(activeRunExists(pid)).toBe(false)
		} finally {
			STAGE_EXECUTORS.separate = separateOriginal
			STAGE_EXECUTORS.transcribe = transcribeOriginal
			releaseTranscribe()
			await db.delete(appConfig).where(eq(appConfig.id, 1))
			if (priorConfig) {
				await db
					.insert(appConfig)
					.values({ id: priorConfig.id, data: priorConfig.data, updatedAt: priorConfig.updatedAt })
			}
		}
	})

	test('409 khi run active; 409 khi project uploading; 404 không có project', async () => {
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

			const stageRun = await runStage(pid, 'separate')
			expect(stageRun.ok).toBe(false)
			if (!stageRun.ok) expect(stageRun.reason).toBe('active')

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

describe('runStage — re-run 1 stage', () => {
	test('failed stage re-run: mark ready + dispatch lại (fake executor done) → done + cascade', async () => {
		const pid = await createProject()
		await evaluate(pid)
		// demux fail lần đầu bằng executor thật (ticket 02) — input text →
		// preflight fail trước cả probe
		const first = await runStage(pid, 'demux')
		expect(first.ok).toBe(true)
		await waitForIdle(pid)
		const firstStates = await readStates(pid)
		expect(firstStates.demux?.status).toBe('failed')
		expect(firstStates.demux?.phase).toBe('preflight')

		// patch executor thành công → re-run → done; KHÔNG đụng stage khác
		const demuxOriginal = STAGE_EXECUTORS.demux
		const separateOriginal = STAGE_EXECUTORS.separate
		STAGE_EXECUTORS.demux = {
			run: async (ctx) => {
				for (const rel of stageOutputs('demux')) await put(ctx.projectId, rel)
			}
		}
		// separate patch stub — tránh executor thật (ticket 02) spawn uvx demucs
		STAGE_EXECUTORS.separate = notImplementedExecutor('separate')
		try {
			const second = await runStage(pid, 'demux')
			expect(second.ok).toBe(true)
			await waitForIdle(pid)
		} finally {
			STAGE_EXECUTORS.demux = demuxOriginal
			STAGE_EXECUTORS.separate = separateOriginal
		}
		const states = await readStates(pid)
		expect(states.demux?.status).toBe('done')
		expect(await Bun.file(path.join(dirOf(pid), 'errors', 'demux.json')).exists()).toBe(false)
		// cascade: separate được dispatch với stub → failed not-implemented (input đủ)
		expect(states.separate?.status).toBe('failed')
		expect(states.separate?.phase).toBe('not-implemented')
	})

	test('done stage re-run với cache còn khớp: force chạy lại thật (không no-op)', async () => {
		const pid = await createProject()
		await evaluate(pid)
		let calls = 0
		const demuxOriginal = STAGE_EXECUTORS.demux
		const separateOriginal = STAGE_EXECUTORS.separate
		STAGE_EXECUTORS.demux = {
			run: async (ctx) => {
				calls++
				for (const rel of stageOutputs('demux')) await put(ctx.projectId, rel)
			}
		}
		// separate patch stub — tránh executor thật (ticket 02) spawn uvx demucs
		STAGE_EXECUTORS.separate = notImplementedExecutor('separate')
		try {
			const first = await runStage(pid, 'demux')
			expect(first.ok).toBe(true)
			await waitForIdle(pid)
			expect(calls).toBe(1)
			expect((await readStates(pid)).demux?.status).toBe('done')

			// Re-run lần 2 — inputs/config không đổi, cache key vẫn tính được đúng
			// key cũ → vẫn phải dispatch executor (runStage xoá cacheKey)
			const second = await runStage(pid, 'demux')
			expect(second.ok).toBe(true)
			await waitForIdle(pid)
			expect(calls).toBe(2)
			expect((await readStates(pid)).demux?.status).toBe('done')
		} finally {
			STAGE_EXECUTORS.demux = demuxOriginal
			STAGE_EXECUTORS.separate = separateOriginal
		}
	})

	test('re-run giữa run: downstream done demote blocked (HALT stale) — hết run done lại theo key, không re-run', async () => {
		const pid = await createProject()
		await evaluate(pid)
		// Đồ thị full done (gates approved) — key tính đúng từ artifacts fakeDone
		for (const stage of STAGE_IDS) await fakeDone(pid, stage, { termbase: 'approved', subs: 'approved' })
		const evaluated = await evaluate(pid)
		for (const stage of STAGE_IDS) expect(evaluated!.statuses.get(stage)?.status, stage).toBe('done')

		// separate executor ghi lại artifact CÙNG nội dung rồi giữ running —
		// content-hash key giữ nguyên → sau run downstream phải done lại mà
		// KHÔNG chạy lại executor nào (cache semantics còn nguyên)
		let release: () => void = () => {}
		const held = new Promise<void>((resolve) => {
			release = resolve
		})
		const originals = new Map(STAGE_IDS.filter((s) => s !== 'separate').map((s) => [s, STAGE_EXECUTORS[s]]))
		for (const stage of originals.keys()) STAGE_EXECUTORS[stage] = notImplementedExecutor(stage)
		const separateOriginal = STAGE_EXECUTORS.separate
		STAGE_EXECUTORS.separate = {
			run: async (ctx) => {
				for (const rel of stageOutputs('separate')) await put(ctx.projectId, rel)
				await held
			}
		}
		try {
			expect((await runStage(pid, 'separate')).ok).toBe(true)
			for (let i = 0; i < 500 && (await readStates(pid)).separate?.status !== 'running'; i++) {
				await Bun.sleep(2)
			}
			const mid = await readStates(pid)
			expect(mid.separate?.status).toBe('running')
			expect(mid.demux?.status).toBe('done') // upstream không đụng
			// HALT stale done — downstream không giữ done trong lúc dep đang re-run
			for (const stage of STAGE_IDS.filter((s) => s !== 'separate' && s !== 'demux')) {
				expect(mid[stage]?.status, stage).toBe('blocked')
			}
			expect(mid.transcribe?.cacheKey).not.toBeNull() // demote giữ key cũ — re-fulfill theo key sau

			release()
			await waitForIdle(pid)
			const end = await readStates(pid)
			for (const stage of STAGE_IDS) expect(end[stage]?.status, stage).toBe('done')
			expect(end.transcribe?.cacheKey).toBe(mid.transcribe?.cacheKey) // key khớp → done lại, không re-run
			expect(activeRunExists(pid)).toBe(false)
		} finally {
			release() // phòng test fail giữa chừng — không treo run của test kế
			for (const [stage, executor] of originals) STAGE_EXECUTORS[stage] = executor
			STAGE_EXECUTORS.separate = separateOriginal
		}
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
			expect(states.separate?.status).toBe('blocked')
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
			expect(states.mux_dub?.status).toBe('blocked') // dep stopped → giữ blocked
			expect(calls.mux_dub ?? 0).toBe(0) // executor mux_dub KHÔNG được dispatch
			expect(activeRunExists(pid)).toBe(false)
		} finally {
			for (const [stage, executor] of originals) STAGE_EXECUTORS[stage] = executor
			await muxSub.cleanup()
		}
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
		// đủ input + không gate — vẫn stopped (không rơi ready/done)
		expect((await readStates(pid)).demux?.status).toBe('stopped')
	})
})

// ── Failed demote blocked + hold giữa run active (audit S1 — không auto-retry) ─

// Executor đếm lần gọi + luôn throw — stage HOLD không được dispatch bao giờ;
// nếu engine tự chạy lại stage held, throw này phá assert error file ngay
function countingExecutor(stageId: StageId, counter: Record<string, number>) {
	return {
		run: async () => {
			counter[stageId] = (counter[stageId] ?? 0) + 1
			throw Object.assign(new Error(`${stageId} không được dispatch khi held`), { phase: 'audit' })
		}
	}
}

describe('failed demote blocked + hold giữa run active (audit S1)', () => {
	// Dựng state "transcribe HELD" (đúng kịch bản probe S1): demux + separate
	// done, transcribe FAILED (phase submit + error file) → re-run separate
	// (executor giữ running một nhịp) → transcribe demote blocked + hold → chạy
	// tới hết run. Trả pid + counter lần gọi executor transcribe (held phải = 0).
	async function holdTranscribe(): Promise<{ pid: string; calls: Record<string, number> }> {
		const pid = await createProject()
		await evaluate(pid)
		await fakeDone(pid, 'demux')
		await fakeDone(pid, 'separate')
		await db
			.update(stageStates)
			.set({ status: 'failed', phase: 'submit' })
			.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, 'transcribe')))
		await writeStageError(pid, 'transcribe', { phase: 'submit', message: 'submit 400', detail: {} })
		await setGate(pid, 'termbaseGate', 'approved')
		await setGate(pid, 'subsGate', 'approved')
		const calls: Record<string, number> = {}
		let release: () => void = () => {}
		const held = new Promise<void>((r) => (release = r))
		const originals = new Map(STAGE_IDS.filter((s) => s !== 'separate').map((s) => [s, STAGE_EXECUTORS[s]]))
		for (const stage of originals.keys()) {
			STAGE_EXECUTORS[stage] =
				stage === 'transcribe' ? countingExecutor(stage, calls) : notImplementedExecutor(stage)
		}
		const separateOriginal = STAGE_EXECUTORS.separate
		STAGE_EXECUTORS.separate = {
			run: async (ctx) => {
				for (const rel of stageOutputs('separate')) await put(ctx.projectId, rel)
				await held
			}
		}
		try {
			expect((await runStage(pid, 'separate')).ok).toBe(true)
			for (let i = 0; i < 500 && (await readStates(pid)).separate?.status !== 'running'; i++) await Bun.sleep(2)
		} finally {
			release() // phòng test/helper fail giữa chừng — không treo run của test kế
			await waitForIdle(pid)
			for (const [stage, executor] of originals) STAGE_EXECUTORS[stage] = executor
			STAGE_EXECUTORS.separate = separateOriginal
		}
		return { pid, calls }
	}

	test('giữa run re-run ancestor: transcribe failed → blocked + phase null + error file xoá + upstream done giữ nguyên + event error:false', async () => {
		const pid = await createProject()
		await evaluate(pid)
		await fakeDone(pid, 'demux')
		await fakeDone(pid, 'separate')
		// transcribe FAILED phía downstream — phase + error log là của attempt cũ
		await db
			.update(stageStates)
			.set({ status: 'failed', phase: 'submit' })
			.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, 'transcribe')))
		await writeStageError(pid, 'transcribe', { phase: 'submit', message: 'submit 400', detail: {} })
		await setGate(pid, 'termbaseGate', 'approved')
		await setGate(pid, 'subsGate', 'approved')

		const events: BusEvent[] = []
		const unsubscribe = subscribe(pid, undefined, (e) => events.push(e))
		const calls: Record<string, number> = {}
		let release: () => void = () => {}
		const held = new Promise<void>((r) => (release = r))
		const originals = new Map(STAGE_IDS.filter((s) => s !== 'separate').map((s) => [s, STAGE_EXECUTORS[s]]))
		for (const stage of originals.keys()) {
			STAGE_EXECUTORS[stage] =
				stage === 'transcribe' ? countingExecutor(stage, calls) : notImplementedExecutor(stage)
		}
		const separateOriginal = STAGE_EXECUTORS.separate
		STAGE_EXECUTORS.separate = {
			run: async (ctx) => {
				for (const rel of stageOutputs('separate')) await put(ctx.projectId, rel)
				await held // giữ run active — demote phải xảy ra trong lúc dep đang chạy lại
			}
		}
		try {
			expect((await runStage(pid, 'separate')).ok).toBe(true)
			for (let i = 0; i < 500 && (await readStates(pid)).separate?.status !== 'running'; i++) await Bun.sleep(2)

			const mid = await readStates(pid)
			expect(mid.separate?.status).toBe('running')
			// F1-demote: failed phía downstream demote blocked NGAY (HALT stale)
			expect(mid.transcribe?.status).toBe('blocked')
			// F1-phase: phase attempt cũ xoá sạch
			expect(mid.transcribe?.phase).toBeNull()
			// F1-errfile: error log xoá khỏi disk
			expect(await Bun.file(path.join(dirOf(pid), 'errors', 'transcribe.json')).exists()).toBe(false)
			// F1-upstream: upstream done giữ nguyên
			expect(mid.demux?.status).toBe('done')
			// event demote mang error:false — UI xoá error box live
			const blocked = stageEventsOf(events, 'transcribe').find((e) => e.payload.status === 'blocked')
			expect(blocked).toBeDefined()
			expect(blocked?.payload.error).toBe(false)
			// phase:null kèm theo — client xoá phase attempt cũ live (merge
			// `phase !== undefined ? phase : s.phase`), không đợi snapshot kế
			expect(blocked?.payload.phase).toBeNull()

			// idempotent: evaluate lại giữa run — blocked giữ nguyên, KHÔNG publish thêm
			// (side effects demote chỉ fire trên transition failed → blocked duy nhất)
			await evaluate(pid)
			expect(stageEventsOf(events, 'transcribe').filter((e) => e.payload.status === 'blocked')).toHaveLength(1)
			const mid2 = await readStates(pid)
			expect(mid2.transcribe?.status).toBe('blocked')
			expect(mid2.transcribe?.heldFailed).toBe(true)
		} finally {
			release()
			await waitForIdle(pid)
			for (const [stage, executor] of originals) STAGE_EXECUTORS[stage] = executor
			STAGE_EXECUTORS.separate = separateOriginal
			unsubscribe()
		}
	})

	// F1-held + F1-held-errfile: hold chặn mọi auto path — không executor call,
	// error file không hồi sinh
	test('hết run: stage held giữ blocked — executor KHÔNG được gọi, error file không hồi sinh; startPipeline không tự chạy', async () => {
		const { pid, calls } = await holdTranscribe()

		const end = await readStates(pid)
		expect(end.transcribe?.status).toBe('blocked')
		expect(end.transcribe?.heldFailed).toBe(true)
		expect(calls.transcribe ?? 0).toBe(0)
		expect(await Bun.file(path.join(dirOf(pid), 'errors', 'transcribe.json')).exists()).toBe(false)

		// Path tự động không gỡ hold: startPipeline xếp lại dataflow — held vẫn
		// blocked, không dispatch, run kết thúc ngay
		expect((await startPipeline(pid)).ok).toBe(true)
		await waitForIdle(pid)
		expect((await readStates(pid)).transcribe?.status).toBe('blocked')
		expect(calls.transcribe ?? 0).toBe(0)
		expect(await Bun.file(path.join(dirOf(pid), 'errors', 'transcribe.json')).exists()).toBe(false)
		expect(activeRunExists(pid)).toBe(false)
	})

	// Hold survives restart: held_failed là cột DB — reset in-memory engine state
	// (mô phỏng server restart) xong evaluate không được tự promote stage held
	test('hold survives engine reset (restart): evaluate sau reset vẫn không promote stage held', async () => {
		const { pid, calls } = await holdTranscribe()
		resetEngineForTests() // xoá activeRuns/inFlight/cascadeChains — như restart
		const before = await readStates(pid)
		expect(before.transcribe?.heldFailed).toBe(true) // cột DB giữ hold

		await evaluate(pid)
		const after = await readStates(pid)
		expect(after.transcribe?.status).toBe('blocked')
		expect(after.transcribe?.heldFailed).toBe(true)
		expect(calls.transcribe ?? 0).toBe(0)
	})

	// Gate dominance giữ nguyên (rule 3 trước hold): demote-held vẫn xảy ra như
	// thường; sau đó approve gate KHÔNG gỡ hold, KHÔNG auto-run stage held
	test('gate interplay: translate held + gate quay lại awaiting-review → approve không gỡ hold, không auto-run', async () => {
		const pid = await createProject()
		await evaluate(pid)
		for (const s of ['demux', 'separate', 'transcribe', 'extract_terms'] as StageId[]) await fakeDone(pid, s)
		await setGate(pid, 'termbaseGate', 'approved') // đã duyệt lần trước — translate failed sticky
		await db
			.update(stageStates)
			.set({ status: 'failed', phase: 'invoke' })
			.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, 'translate')))
		await writeStageError(pid, 'translate', { phase: 'invoke', message: 'llm 500', detail: {} })

		const calls: Record<string, number> = {}
		let release: () => void = () => {}
		const held = new Promise<void>((r) => (release = r))
		const originals = new Map(STAGE_IDS.filter((s) => s !== 'extract_terms').map((s) => [s, STAGE_EXECUTORS[s]]))
		for (const stage of originals.keys()) {
			STAGE_EXECUTORS[stage] =
				stage === 'translate' ? countingExecutor(stage, calls) : notImplementedExecutor(stage)
		}
		const extractOriginal = STAGE_EXECUTORS.extract_terms
		STAGE_EXECUTORS.extract_terms = {
			run: async (ctx) => {
				// theme.json ghi JSON hợp lệ — translate tính được key (held chặn, không
				// phải key null chặn)
				for (const rel of stageOutputs('extract_terms')) {
					if (rel === 'theme.json') await put(ctx.projectId, rel, themeJsonContent())
					else await put(ctx.projectId, rel)
				}
				await held
			}
		}
		try {
			expect((await runStage(pid, 'extract_terms')).ok).toBe(true)
			for (let i = 0; i < 500 && (await readStates(pid)).extract_terms?.status !== 'running'; i++) {
				await Bun.sleep(2)
			}
			// giữa run: translate failed demote blocked + hold (gate chưa đụng)
			const mid = await readStates(pid)
			expect(mid.translate?.status).toBe('blocked')
			expect(mid.translate?.heldFailed).toBe(true)

			release()
			await waitForIdle(pid)
			// re-run extract_terms done → gate plumbing quay termbase về awaiting-review
			const [row] = await db.select().from(projects).where(eq(projects.id, pid))
			expect(row.termbaseGate).toBe('awaiting-review')
			let states = await readStates(pid)
			expect(states.translate?.status).toBe('blocked')
			expect(states.translate?.heldFailed).toBe(true)
			expect(calls.translate ?? 0).toBe(0)

			// approve gate — rule 3 mở nhưng hold giữ: không ready, không dispatch
			await setGateState(pid, 'termbase', 'approved')
			await evaluateAndDispatchAfter(pid, { resume: true })
			states = await readStates(pid)
			expect(states.translate?.status).toBe('blocked')
			expect(states.translate?.heldFailed).toBe(true)
			expect(calls.translate ?? 0).toBe(0)
			expect(activeRunExists(pid)).toBe(false)
		} finally {
			release()
			for (const [stage, executor] of originals) STAGE_EXECUTORS[stage] = executor
			STAGE_EXECUTORS.extract_terms = extractOriginal
		}
	})

	// Re-run tường minh là con đường DUY NHẤT đưa stage held vào dataflow
	test('re-run tường minh stage held: gỡ hold + chạy thật → done (con đường revive duy nhất)', async () => {
		const { pid, calls } = await holdTranscribe()
		expect(calls.transcribe ?? 0).toBe(0) // phase held: chưa bao giờ được dispatch
		let ran = 0
		const transcribeOriginal = STAGE_EXECUTORS.transcribe
		STAGE_EXECUTORS.transcribe = {
			run: async (ctx) => {
				ran++
				for (const rel of stageOutputs('transcribe')) await put(ctx.projectId, rel)
			}
		}
		try {
			expect((await runStage(pid, 'transcribe')).ok).toBe(true)
			await waitForIdle(pid)
		} finally {
			STAGE_EXECUTORS.transcribe = transcribeOriginal
		}
		const end = await readStates(pid)
		expect(ran).toBe(1) // chạy thật — không no-op
		expect(end.transcribe?.status).toBe('done')
		expect(end.transcribe?.heldFailed).toBe(false) // hold đã gỡ
	})

	// Safety net: finalize success xoá nốt hold — stage chạy tới thành công thì
	// không còn lý do gì giữ nó khỏi dataflow
	test('finalize success safety net: held_failed set lúc đang chạy → success xoá sạch', async () => {
		const { pid } = await holdTranscribe()
		const transcribeOriginal = STAGE_EXECUTORS.transcribe
		STAGE_EXECUTORS.transcribe = {
			run: async (ctx) => {
				for (const rel of stageOutputs('transcribe')) await put(ctx.projectId, rel)
				// mô phỏng state lệch (hold set trong lúc execution đang chạy) —
				// finalize success phải dọn
				await db
					.update(stageStates)
					.set({ heldFailed: true })
					.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, 'transcribe')))
			}
		}
		try {
			expect((await runStage(pid, 'transcribe')).ok).toBe(true)
			await waitForIdle(pid)
		} finally {
			STAGE_EXECUTORS.transcribe = transcribeOriginal
		}
		const end = await readStates(pid)
		expect(end.transcribe?.status).toBe('done')
		expect(end.transcribe?.heldFailed).toBe(false)
	})

	// Skip theo outputs ưu tiên như cũ — check skip (rule 1) chạy TRƯỚC hold
	test('skip-before-hold: mux_sub held + tắt subtitles → skipped; bật lại → blocked held (không done, không ready)', async () => {
		const pid = await createProject()
		await evaluate(pid)
		for (const s of STAGE_IDS) await fakeDone(pid, s, { termbase: 'approved', subs: 'approved' })
		// mux_sub đang held (mô phỏng sau 1 lần demote — cacheKey đã clear)
		await db
			.update(stageStates)
			.set({ status: 'blocked', heldFailed: true, cacheKey: null })
			.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, 'mux_sub')))

		await setOutputs(pid, { subtitles: false })
		await evaluate(pid)
		let states = await readStates(pid)
		expect(states.mux_sub?.status).toBe('skipped') // rule 1 trước hold

		await setOutputs(pid, { subtitles: true })
		await evaluate(pid)
		states = await readStates(pid)
		expect(states.mux_sub?.status).toBe('blocked') // hold chặn ready/done
		expect(states.mux_sub?.heldFailed).toBe(true)
		expect(states.mux_sub?.cacheKey).toBeNull()
	})
})

// ── Error flag qua stage events (invalidation audit S3 — mirror probe) ───────

// Filter stage events của 1 stage — type guard để payload truy cập được field `error`
type StageEvent = Extract<BusEvent, { type: 'stage' }>
function stageEventsOf(events: BusEvent[], stageId: string): StageEvent[] {
	return events.filter((e): e is StageEvent => e.type === 'stage' && e.payload.stageId === stageId)
}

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

	test('re-run BẮT ĐẦU: error file xoá TRƯỚC khi executor chạy xong + event ready mang error:false', async () => {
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
			const ready = stageEventsOf(events, 'transcribe').find((e) => e.payload.status === 'ready')
			expect(ready).toBeDefined()
			expect(ready?.payload.error).toBe(false)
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

	test('detail GET /pipeline: inputFile = tên thật artifact input trên disk', async () => {
		// createProject mặc định ghi input.mp4 vào project dir
		const pid = await createProject()
		const detail = await buildPipelineDetail(pid)
		expect(detail?.inputFile).toBe('input.mp4')

		// Không có input trên disk (đang upload) → null — UI giữ placeholder glob
		const uploading = await createProject({ withInput: false })
		expect((await buildPipelineDetail(uploading))?.inputFile).toBeNull()

		// Project không tồn tại → null (buildSnapshot trả null trước)
		expect(await buildPipelineDetail('77777777-7777-4777-8777-777777777777')).toBeNull()
	})
})

// publish trực tiếp qua bus cho SSE test dùng chung — guard import side-effect
void publish
