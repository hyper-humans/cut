// Engine của pipeline (spec effort §5): evaluate() tính lại status toàn đồ thị,
// dispatch theo dataflow khi run active, gate plumbing, activeRuns (1 Run active
// per Project), StageExecutor interface + wiring 11 stub. Chạy trong process
// Elysia (ADR 0002) — không queue/worker.
import { and, eq } from 'drizzle-orm'
import { stat } from 'node:fs/promises'

import { db } from '../../db'
import { projects, stageStates, type GateState, type StageStatus } from '../../db/schema'
import { projectDirPath } from '../shared/project-storage'
import {
	artifactExistsRel,
	findInputArtifact,
	removeArtifactRel,
	removeStageError,
	stageErrorExists,
	writeStageError
} from './artifacts'
import { getGlobalConfig, resolveProjectConfig, type GlobalConfig, type ResolvedProjectConfig } from '../config/global-config'
import { publish, type SnapshotPayload } from './events'
import {
	STAGE_IDS,
	computeCacheKey,
	directDependenciesOf,
	gatesRequiredFor,
	isSkipped,
	stageOutputs,
	type StageId
} from './graph'
import { STAGE_EXECUTORS } from './stages/registry'
import { killByPid } from './spawn'
import type { GateId } from './types'

// ── Types ───────────────────────────────────────────────────────────────────

export interface StageContext {
	projectId: string
	stageId: StageId
	projectDir: string
	// Snapshot config LÚC STAGE START — stage giữ nguyên giá trị tới khi xong
	// (nguyên tắc 13 pipeline-step-spec)
	global: GlobalConfig
	config: ResolvedProjectConfig
	publishLog: (line: string) => void
	publishProgress: (percent: number) => void // 0–100 integer
	setPhase: (phase: string) => Promise<void>
	// pid process spawn đang chạy — startup sweep dùng để kill (spec §8)
	setPid: (pid: number | null) => Promise<void>
}

// Error có `.phase` → engine ghi đúng phase vào error file (mặc định 'execute');
// `.detail` → field `detail` free-form của error file (stderrTail, checks,
// measured values… — spawn.ts stageError dựng cả hai)
export type StagePhaseError = Error & { phase?: string; detail?: unknown }

export interface StageExecutor {
	run(ctx: StageContext): Promise<void>
}

export type StartRunResult = { ok: true } | { ok: false; reason: 'not-found' | 'active' | 'uploading' | 'bad-stage' }

export type StopStageResult = { ok: true } | { ok: false; reason: 'not-found' | 'not-running' | 'bad-stage' }

export type StopAllResult = { ok: true; stopped: StageId[] } | { ok: false; reason: 'not-found' }

// ── Engine state (in-memory, đúng tinh thần ADR 0002) ───────────────────────

// 1 Run active per Project — startPipeline/runStage khi đang active → 409
const activeRuns = new Map<string, { startedAt: string; kind: 'pipeline' | 'stage' }>()

// Stage executions đang chạy (sync add trước await đầu — evaluateAndDispatch
// nhìn thấy ngay, không double-dispatch)
const inFlight = new Map<string, Set<StageId>>()

// Cancel flag của Stop (pipeline-run-controls 01): stage được request stop —
// finalizeStage thấy flag → finalize `stopped` (không error file, xoá outputs
// nửa vời) thay vì done/failed. Set bởi stopStage/stopAll; clear bởi finalize
// (flag tiêu thụ 1 lần — attempt kế không kế thừa stop cũ).
const stopRequested = new Map<string, Set<StageId>>()

// Chuỗi cascade evaluate+dispatch per project — serialize decisions, không
// serialize execution (nhánh độc lập vẫn chạy song song)
const cascadeChains = new Map<string, Promise<void>>()

export function activeRunExists(projectId: string): boolean {
	return activeRuns.has(projectId)
}

export function resetEngineForTests(): void {
	activeRuns.clear()
	inFlight.clear()
	cascadeChains.clear()
	stopRequested.clear()
}

// ── Cascade chain — serialize evaluate/dispatch decisions per project ───────

function enqueueCascade(projectId: string, fn: () => Promise<void>): Promise<void> {
	const prev = cascadeChains.get(projectId) ?? Promise.resolve()
	const next = prev.then(fn)
		.catch((error) => console.error(`[engine] cascade ${projectId} lỗi:`, error))
		.then(() => {
			if (cascadeChains.get(projectId) === next) cascadeChains.delete(projectId)
		})
	cascadeChains.set(projectId, next)
	return next
}

// Test seam — await tới khi không còn cascade lẫn execution cho project
export async function waitForIdle(projectId: string): Promise<void> {
	for (let i = 0; i < 20000; i++) {
		const chain = cascadeChains.get(projectId)
		if (chain) {
			await chain
			continue
		}
		const running = inFlight.get(projectId)
		if (running && running.size > 0) {
			await Bun.sleep(2)
			continue
		}
		return
	}
	throw new Error(`waitForIdle(${projectId}) timeout — run không chịu kết thúc`)
}

// ── Helpers ─────────────────────────────────────────────────────────────────

async function checkOutputsPresent(projectId: string, stage: StageId): Promise<boolean> {
	for (const rel of stageOutputs(stage)) {
		if (!(await artifactExistsRel(projectId, rel))) return false
	}
	return true
}

// Đối xứng checkOutputsPresent — xoá mọi output của stage khỏi disk (force,
// idempotent). Stop finalize dùng: attempt chết không được để lại outputs nửa
// vời giả "có kết quả" (pipeline-run-controls 01).
async function deleteStageOutputs(projectId: string, stage: StageId): Promise<void> {
	for (const rel of stageOutputs(stage)) {
		await removeArtifactRel(projectId, rel)
	}
}

// Publish event `stage` — error flag kèm theo khi có (fail → true; xoá error
// lúc re-run bắt đầu / thành công → false) để UI bật/tắt error box live
async function publishStageStatus(
	projectId: string,
	stageId: StageId,
	status: StageStatus,
	extra: { phase?: string | null; error?: boolean } = {}
): Promise<void> {
	publish(projectId, 'stage', { stageId, status, ...extra })
}

// Đổi state gate + publish event `gate` (tickets 04/06 gọi từ route approve —
// không đổi state khi trùng: tránh spam event khi re-run)
export async function setGateState(projectId: string, gate: GateId, state: GateState): Promise<void> {
	const [current] = await db
		.select({ termbaseGate: projects.termbaseGate, subsGate: projects.subsGate })
		.from(projects)
		.where(eq(projects.id, projectId))
	const prior = gate === 'termbase' ? current?.termbaseGate : current?.subsGate
	if (prior === state) return // không đổi → không event (tránh spam khi re-run)
	await db
		.update(projects)
		.set(gate === 'termbase' ? { termbaseGate: state } : { subsGate: state })
		.where(eq(projects.id, projectId))
	publish(projectId, 'gate', { gateId: gate, state })
}

// ── evaluate — tính lại status toàn đồ thị (spec §5) ────────────────────────

export interface EvaluateResult {
	statuses: Map<StageId, { status: StageStatus; cacheKey: string | null }>
	changed: StageId[]
}

// Entry của 1 stage trong lượt evaluate — theo thứ tự topo STAGE_IDS,
// fulfilled/invalidated của upstream dùng cho ready/demote downstream trong
// CÙNG lượt; helper dependenciesSatisfied/depInvalidatedOf đọc cùng shape
interface ComputedStage {
	status: StageStatus
	cacheKey: string | null
	fulfilled: boolean
	invalidated: boolean
	// demote failed → blocked giữa run active — write pass làm side effects
	// (clear phase + cacheKey, set hold, xoá error file, publish error:false)
	demotedFromFailed?: boolean
}

export async function evaluate(projectId: string): Promise<EvaluateResult | null> {
	const [project] = await db.select().from(projects).where(eq(projects.id, projectId))
	if (!project) return null

	// Snapshot config lúc evaluate — stage đang chạy giữ snapshot của nó.
	// providerName lạ (resolveProvider strict throw) không được giết evaluate cả
	// đồ thị: pass này dùng provider null (lenient) → stage LLM vẫn tính key
	// ('no-provider') + dispatch → executeStage resolve STRICT (throw) → stage
	// failed + error file đúng cách, thay vì dịch bằng provider khác.
	const global = await getGlobalConfig()
	let config: ResolvedProjectConfig
	try {
		config = resolveProjectConfig(global, project)
	} catch (error) {
		console.error(`[engine] ${projectId} resolveProjectConfig:`, error)
		config = resolveProjectConfig(global, project, { lenientProvider: true })
	}
	const rows = await db.select().from(stageStates).where(eq(stageStates.projectId, projectId))
	const current = new Map(rows.map((r) => [r.stageId as StageId, r]))

	const ctx = { config, global }
	// Run đang active → HALT dataflow đè cả 'done' stale: dep trên đường đi đang
	// bị tính lại trong run (trực tiếp 'ready'/'running', hoặc gián tiếp qua dep
	// đã demote — invalidated lan truyền xuyên nhánh) thì output downstream sẽ
	// stale dù fingerprint trên disk còn khớp key cũ (fingerprint đọc input CŨ
	// trước khi executor ghi đè). Dep blocked/failed không có gì recompute →
	// done giữ nguyên. Không active (evaluate thuần: config change / sweep) →
	// key là chân lý duy nhất, downstream chỉ re-run khi artifact đầu vào THỰC
	// SỰ đổi.
	const runActive = activeRuns.has(projectId)
	// computed theo thứ tự topo STAGE_IDS — fulfilled/invalidated của upstream
	// dùng cho ready/demote của downstream trong CÙNG lượt evaluate
	const computed = new Map<StageId, ComputedStage>()

	for (const stage of STAGE_IDS) {
		const row = current.get(stage)
		const priorStatus: StageStatus = row?.status ?? 'blocked'
		const storedKey = row?.cacheKey ?? null

		// 1. skip theo outputs (pipeline-step-spec §2.1)
		if (isSkipped(stage, config)) {
			computed.set(stage, { status: 'skipped', cacheKey: storedKey, fulfilled: false, invalidated: false })
			continue
		}
		// 2. executor-owned ('running') + sticky HALT ('failed' — không auto-retry;
		//    user re-run qua runStage). running = đang tính lại → invalidated.
		//    failed tách đôi (invalidation audit): sticky CHỈ khi dep không bị
		//    tính lại (hoặc không run active — lazy invalidation giữ nguyên);
		//    dep đang re-run giữa run active → failure của attempt cũ là của
		//    input đã chết → demote blocked NGAY kèm HOLD + xoá sạch info cũ
		//    (xem nhánh demotedFromFailed ở phần ghi DB), invalidated: true lan
		//    truyền xuống downstream như done-demotion.
		if (priorStatus === 'running') {
			computed.set(stage, { status: 'running', cacheKey: storedKey, fulfilled: false, invalidated: true })
			continue
		}
		// 2b. stopped sticky (pipeline-run-controls 01): attempt bị Stop/restart —
		//     chết là chủ ý của user, KHÔNG tự dispatch lại (đóng góp vào dep
		//     fulfilled: false → downstream giữ blocked như dep chưa xong). Chỉ
		//     re-run tường minh đưa stage vào dataflow lại.
		if (priorStatus === 'stopped') {
			computed.set(stage, { status: 'stopped', cacheKey: storedKey, fulfilled: false, invalidated: false })
			continue
		}
		if (priorStatus === 'failed') {
			if (runActive && depInvalidatedOf(stage, config, computed)) {
				computed.set(stage, {
					status: 'blocked',
					cacheKey: null, // lineage đã chết — held không được re-fulfill theo key
					fulfilled: false,
					invalidated: true,
					demotedFromFailed: true
				})
				continue
			}
			computed.set(stage, { status: 'failed', cacheKey: storedKey, fulfilled: false, invalidated: false })
			continue
		}
		// 3. gate phía trên đường đi chưa approved → blocked (§2.2 + gate plumbing
		//    §5: stage trước gate re-run → gate quay lại awaiting-review — mọi stage
		//    phía dưới blocked tới khi approve lại, DÙ artifact + key còn khớp;
		//    approve lại → ready/done tính lại bình thường theo cache key)
		if (!gatesApproved(stage, project)) {
			computed.set(stage, {
				status: 'blocked',
				cacheKey: storedKey,
				fulfilled: false,
				invalidated: depInvalidatedOf(stage, config, computed)
			})
			continue
		}
		// 4. done ⟺ đủ artifacts trên disk AND stored key khớp key hiện tại (§5).
		//    Run active + invalidated trên đường đi → 'done' là stale (HALT):
		//    re-run 1 stage demote downstream blocked NGAY trong lúc dep chưa chạy
		//    xong — không giữ done xanh gây hiểu artifact còn hợp lệ; hết run, key
		//    còn khớp → done lại, key lệch → ready/blocked theo dataflow.
		//    Stage HELD không bao giờ re-fulfill done theo key (cacheKey đã clear
		//    lúc demote — guard đây chỉ là lưới an toàn cho state lệch).
		const held = row?.heldFailed ?? false
		const key = await computeCacheKey(projectId, stage, ctx)
		const outputsPresent = await checkOutputsPresent(projectId, stage)
		const depsOk = await dependenciesSatisfied(stage, config, computed)
		const upstreamRecomputing = depInvalidatedOf(stage, config, computed)
		const keyMatches = !held && outputsPresent && key !== null && storedKey !== null && storedKey === key
		if (keyMatches && (!runActive || !upstreamRecomputing)) {
			computed.set(stage, { status: 'done', cacheKey: key, fulfilled: true, invalidated: false })
			continue
		}
		// 5. ready ⟺ đủ input artifact (key tính được) + deps fulfilled + gates
		//    approved (đã check bước 3) + KHÔNG held; HALT dataflow: dep chưa
		//    fulfilled → blocked (không bao giờ ready do thiếu input); nhánh độc
		//    lập vẫn ready.
		//
		//    HOLD — held stay blocked, "không tự ready" (spec Further Notes user
		//    story 23): held_failed là dấu vết của demote (failed bị invalidate
		//    giữa run active). Mọi con đường TỰ ĐỘNG (start pipeline, gate
		//    approve, config change, sweeper restart) đều không được phép đưa
		//    stage này vào dataflow lại — inputs của nó đã bị thay bằng dòng dữ
		//    liệu mới, failure/info cũ đã xoá; chỉ user re-run TƯỜNG MINH stage
		//    đó (runStage — gỡ hold + mark ready) mới cho phép nó chạy lại.
		const ready = !held && key !== null && depsOk
		computed.set(stage, {
			status: ready ? 'ready' : 'blocked',
			cacheKey: storedKey,
			fulfilled: false,
			invalidated: ready || upstreamRecomputing
		})
	}

	// Upsert + publish các row đổi status
	const changed: StageId[] = []
	const statuses = new Map<StageId, { status: StageStatus; cacheKey: string | null }>()
	for (const stage of STAGE_IDS) {
		const c = computed.get(stage)!
		statuses.set(stage, { status: c.status, cacheKey: c.cacheKey })
		const row = current.get(stage)
		if (row) {
			if (row.status !== c.status || (c.status === 'done' && row.cacheKey !== c.cacheKey)) {
				if (c.demotedFromFailed) {
					// Demote failed → blocked giữa run active — transition DUY NHẤT được
					// mark demotedFromFailed (evaluate sau thấy blocked đã held → không
					// vào đây nữa: idempotent dưới cascade). Xoá sạch info attempt cũ: phase về
					// null, cacheKey clear (held không được re-fulfill theo key), error
					// log xoá khỏi disk. KHÔNG đụng artifact output trên disk (chỉ
					// state). HOLD set ở đây — con đường gỡ duy nhất là re-run tường
					// minh (runStage) + finalize success (safety net).
					await db
						.update(stageStates)
						.set({ status: 'blocked', phase: null, cacheKey: null, heldFailed: true, updatedAt: new Date() })
						.where(and(eq(stageStates.projectId, projectId), eq(stageStates.stageId, stage)))
					await removeStageError(projectId, stage)
					// phase:null — client merge event (`phase !== undefined ? phase :
					// s.phase`) xoá phase attempt cũ live, không đợi snapshot kế
					publishStageStatus(projectId, stage, 'blocked', { phase: null, error: false })
				} else {
					await db
						.update(stageStates)
						.set({
							status: c.status,
							// cacheKey = key của lần chạy sinh artifact hiện tại — chỉ set khi
							// done; lệch key (re-entry) giữ key cũ, artifacts cũ vẫn trên disk
							cacheKey: c.status === 'done' ? c.cacheKey : row.cacheKey,
							updatedAt: new Date()
						})
						.where(and(eq(stageStates.projectId, projectId), eq(stageStates.stageId, stage)))
					publishStageStatus(projectId, stage, c.status)
				}
				changed.push(stage)
			}
		} else {
			await db.insert(stageStates).values({
				projectId,
				stageId: stage,
				status: c.status,
				cacheKey: c.status === 'done' ? c.cacheKey : null
			})
			if (c.status !== 'blocked') {
				changed.push(stage)
				publishStageStatus(projectId, stage, c.status)
			}
		}
	}
	return { statuses, changed }
}

// Dep trên đường đi của stage — edge mux_sub → mux_dub chỉ tính khi
// outputs.subtitles bật (spec §1 — tắt: chỉ cần dub chain + vi.srt, key
// mux_dub tự phủ muted.mp4/vi.srt qua fingerprint). Walk dùng chung cho mọi
// check dataflow của evaluate (deps satisfied / invalidated lan truyền).
function activeDepsOf(stage: StageId, config: ResolvedProjectConfig): StageId[] {
	const deps: StageId[] = []
	for (const dep of directDependenciesOf(stage)) {
		if (dep === 'mux_sub' && !config.outputs.subtitles) continue // edge điều kiện OFF
		deps.push(dep)
	}
	return deps
}

// Đủ input artifact của stage: mọi dep trên đường đi fulfilled
async function dependenciesSatisfied(
	stage: StageId,
	config: ResolvedProjectConfig,
	computed: Map<StageId, ComputedStage>
): Promise<boolean> {
	for (const dep of activeDepsOf(stage, config)) {
		if (!computed.get(dep)?.fulfilled) return false // HALT: dep chưa xong → blocked
	}
	return true
}

// Dep trên đường đi đang bị tính lại trong run — TRỰC TIẾP ('ready' chờ
// dispatch / 'running') hoặc GIÁN TIẾP (dep của dep đã bị demote với flag
// invalidated — stale lan truyền xuyên suốt nhánh)
function depInvalidatedOf(
	stage: StageId,
	config: ResolvedProjectConfig,
	computed: Map<StageId, ComputedStage>
): boolean {
	for (const dep of activeDepsOf(stage, config)) {
		if (computed.get(dep)?.invalidated) return true
	}
	return false
}

function gatesApproved(stage: StageId, project: { termbaseGate: GateState | null; subsGate: GateState | null }): boolean {
	for (const gate of gatesRequiredFor(stage)) {
		const state = gate === 'termbase' ? project.termbaseGate : project.subsGate
		if (state !== 'approved') return false // null/awaiting-review → blocked (§2.2)
	}
	return true
}

// ── Dispatch + execution ────────────────────────────────────────────────────

// Sau mỗi lần evaluate: nếu run active → dispatch các stage ready (không đếm
// stage đang chạy); hết việc → run kết thúc. Không active: mặc định chỉ evaluate
// (config change — spec effort §4 "engine evaluate", ready chờ run kế);
// opts.resume (gate approve / PATCH terms / PATCH cue — pipeline-step-spec §5.2
// "Approve = resume" + terms "tự re-run") → evaluate ra stage ready mà chưa có
// run → mở run ngầm rồi dispatch ngay (project uploading vẫn chờ).
async function evaluateAndDispatch(projectId: string, opts: { resume?: boolean } = {}): Promise<void> {
	const result = await evaluate(projectId)
	if (!result) return
	if (!activeRuns.has(projectId) && opts.resume) {
		const hasReady = [...result.statuses.values()].some((s) => s.status === 'ready')
		const [project] = await db
			.select({ status: projects.status })
			.from(projects)
			.where(eq(projects.id, projectId))
		if (hasReady && project && project.status !== 'uploading') {
			const startedAt = new Date().toISOString()
			activeRuns.set(projectId, { startedAt, kind: 'pipeline' })
			publish(projectId, 'pipeline', { active: true, startedAt })
		}
	}
	if (!activeRuns.has(projectId)) return
	for (const stage of STAGE_IDS) {
		if (result.statuses.get(stage)?.status !== 'ready') continue
		const running = inFlight.get(projectId)
		if (running?.has(stage)) continue
		// fire-and-forget — nhánh độc lập chạy song song theo dataflow
		void executeStage(projectId, stage)
	}
	if ((inFlight.get(projectId)?.size ?? 0) === 0) {
		activeRuns.delete(projectId)
		publish(projectId, 'pipeline', { active: false })
	}
}

async function executeStage(projectId: string, stageId: StageId): Promise<void> {
	let set = inFlight.get(projectId)
	if (!set) {
		set = new Set()
		inFlight.set(projectId, set)
	}
	set.add(stageId)
	// Executor throw giữ lại — finalize trong cascade chain xử lý (status/phase
	// phải serialize với evaluate của sibling, không update DB giữa chừng)
	let caught: unknown
	let snapshot: { global: GlobalConfig; config: ResolvedProjectConfig } | null = null
	try {
		const [project] = await db.select().from(projects).where(eq(projects.id, projectId))
		if (!project) return // project xoá giữa chừng — finalize vẫn chạy để dọn inFlight
		const global = await getGlobalConfig()
		// Resolve STRICT — providerName lạ throw ở đây → caught → finalizeStage
		// failStage với message cấu hình tường minh (error file đúng cách)
		const config = resolveProjectConfig(global, project)
		snapshot = { global, config }

		await db
			.update(stageStates)
			.set({ status: 'running', updatedAt: new Date() })
			.where(and(eq(stageStates.projectId, projectId), eq(stageStates.stageId, stageId)))
		publishStageStatus(projectId, stageId, 'running')

		const ctx: StageContext = {
			projectId,
			stageId,
			projectDir: projectDirPath(projectId),
			global,
			config,
			publishLog: (line) => publish(projectId, 'log', { stageId, line }),
			publishProgress: (percent) =>
				publish(projectId, 'stage', {
					stageId,
					progress: Math.max(0, Math.min(100, Math.round(percent)))
				}),
			setPhase: async (phase) => {
				await db
					.update(stageStates)
					.set({ phase, updatedAt: new Date() })
					.where(and(eq(stageStates.projectId, projectId), eq(stageStates.stageId, stageId)))
				publish(projectId, 'stage', { stageId, phase })
			},
			setPid: async (pid) => {
				await db
					.update(stageStates)
					.set({ pid, updatedAt: new Date() })
					.where(and(eq(stageStates.projectId, projectId), eq(stageStates.stageId, stageId)))
			}
		}

		try {
			await STAGE_EXECUTORS[stageId].run(ctx)
		} catch (error) {
			caught = error
		}
	} catch (error) {
		// Lỗi TRƯỚC khi executor chạy (load project/global, resolve config STRICT —
		// providerName lạ…) cũng giữ lại cho finalize failStage, KHÔNG để promise
		// reject (dispatch gọi `void executeStage` — rejection ngoài aqui là
		// unhandled, run không được finalize)
		caught = error
	} finally {
		// Tail hoàn tất chạy TRONG cascade chain (ticket 09 — fix race): nếu tail
		// chạy tự do, evaluate của sibling dispatch kịp thấy snapshot stale
		// (sibling còn `running` dù executor đã return) → demote nhầm downstream
		// + drain check kết thúc run sớm, bỏ sót stage ready. inFlight giữ stage
		// tới khi tail BẮT ĐẦU chạy trong chain — drain check "hết việc" chỉ thấy
		// empty khi mọi executor đã return VÀ tail đã xong.
		enqueueCascade(projectId, async () => {
			inFlight.get(projectId)?.delete(stageId)
			await finalizeStage(projectId, stageId, caught, snapshot)
		})
	}
}

// Tail hoàn tất của executeStage — chạy trong cascade chain, serialize với
// evaluate/dispatch của mọi stage khác trong project.
async function finalizeStage(
	projectId: string,
	stageId: StageId,
	caught: unknown,
	snapshot: { global: GlobalConfig; config: ResolvedProjectConfig } | null
): Promise<void> {
	const [project] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId))
	if (!project) return // project xoá giữa chừng — không update gì nữa
	// Stop (pipeline-run-controls 01): flag set bởi stopStage/stopAll — attempt
	// chết là chủ ý user, KHÔNG phải lỗi → `stopped` (amber UI), không error file
	// (caught của executor — process bị kill — bỏ qua), outputs nửa vời xoá.
	// Executor đã unwind trước bước này (pid bị kill → run() trả/throw).
	const requested = stopRequested.get(projectId)
	if (requested?.has(stageId)) {
		requested.delete(stageId)
		if (requested.size === 0) stopRequested.delete(projectId)
		await deleteStageOutputs(projectId, stageId)
		await db
			.update(stageStates)
			.set({ status: 'stopped', phase: null, pid: null, updatedAt: new Date() })
			.where(and(eq(stageStates.projectId, projectId), eq(stageStates.stageId, stageId)))
		// error cũ (nếu từng fail trước) cũng dọn + error:false — UI tắt error box
		await removeStageError(projectId, stageId)
		publishStageStatus(projectId, stageId, 'stopped', { phase: null, error: false })
		// Cascade như finalize thường: nhánh khác tiếp tục, downstream stopped
		// giữ blocked (evaluate sticky), hết in-flight → run kết thúc
		await evaluateAndDispatch(projectId)
		return
	}
	if (caught !== undefined) {
		const phase = (caught as StagePhaseError)?.phase ?? 'execute'
		const message = caught instanceof Error ? caught.message : String(caught)
		await failStage(projectId, stageId, phase, message, (caught as StagePhaseError)?.detail)
	} else if (!snapshot) {
		// load project/config thất bại trước khi executor chạy (hiếm) — fail sạch
		await failStage(projectId, stageId, 'execute', 'stage không chạy được — load project/config thất bại')
	} else {
		// done ⟺ đủ artifacts trên disk + key tính được từ input hiện tại (§5).
		// Shape sâu từng artifact là check của executor (tickets 02+) — skeleton
		// chỉ verify presence (quality gate cứng: thiếu output → HALT).
		try {
			const outputsPresent = await checkOutputsPresent(projectId, stageId)
			const key = await computeCacheKey(projectId, stageId, snapshot)
			if (!outputsPresent || key === null) {
				await failStage(
					projectId,
					stageId,
					'verify',
					outputsPresent
						? 'cache key không tính được sau khi chạy — thiếu input artifact?'
						: 'thiếu artifact đầu ra sau khi chạy (done ⟺ đủ artifacts)',
					{ outputsPresent }
				)
			} else {
				await db
					.update(stageStates)
					// heldFailed: false — safety net: stage chạy tới thành công thì không
					// còn lý do gì giữ hold (path chính gỡ hold là runStage)
					.set({ status: 'done', phase: null, cacheKey: key, pid: null, heldFailed: false, updatedAt: new Date() })
					.where(and(eq(stageStates.projectId, projectId), eq(stageStates.stageId, stageId)))
				// Error log xoá khi re-run bắt đầu (runStage) hoặc thành công — không giữ
				// history (GLOSSARY); event mang error:false — UI xoá error box live
				await removeStageError(projectId, stageId)
				publishStageStatus(projectId, stageId, 'done', { error: false })
				await onStageCompleted(projectId, stageId) // gate plumbing
			}
		} catch (error) {
			const phase = (error as StagePhaseError)?.phase ?? 'execute'
			const message = error instanceof Error ? error.message : String(error)
			await failStage(projectId, stageId, phase, message, (error as StagePhaseError)?.detail)
		}
	}
	// Cascade: tính lại đồ thị + dispatch bước tiếp / kết thúc run
	await evaluateAndDispatch(projectId)
}

// Gate plumbing (spec §5): extract_terms done → termbaseGate awaiting-review;
// build_subtitles done → subsGate awaiting-review. Stage trước gate re-run →
// gate quay lại awaiting-review (terms.json cũ giữ nguyên — translate blocked
// tới khi approve lại).
async function onStageCompleted(projectId: string, stageId: StageId): Promise<void> {
	if (stageId === 'extract_terms') await setGateState(projectId, 'termbase', 'awaiting-review')
	else if (stageId === 'build_subtitles') await setGateState(projectId, 'subs', 'awaiting-review')
}

async function failStage(
	projectId: string,
	stageId: StageId,
	phase: string,
	message: string,
	detail?: unknown
): Promise<void> {
	await db
		.update(stageStates)
		.set({ status: 'failed', phase, pid: null, updatedAt: new Date() })
		.where(and(eq(stageStates.projectId, projectId), eq(stageStates.stageId, stageId)))
	await writeStageError(projectId, stageId, { phase, message, detail })
	// error:true — UI bật error box live ngay khi fail, không cần refresh
	publishStageStatus(projectId, stageId, 'failed', { phase, error: true })
}

// Gate APIs gọi sau khi đổi gate/terms/cue (tickets 04/06): evaluate lại đồ thị
// — run đang active → dispatch các stage ready NGAY trong cascade; không active
// → opts.resume (gate approve / PATCH terms / PATCH cue: pipeline-step-spec §5.2
// "Approve = resume") mở run ngầm + dispatch; mặc định (config change, spec
// effort §4 "engine evaluate") chỉ cập nhật status — ready chờ run tiếp theo.
export async function evaluateAndDispatchAfter(
	projectId: string,
	opts: { resume?: boolean } = {}
): Promise<void> {
	await enqueueCascade(projectId, () => evaluateAndDispatch(projectId, opts))
}

// ── API điều khiển (spec §5) ────────────────────────────────────────────────

// evaluate + dispatch toàn đồ thị — 409 khi active/uploading (route map sang HTTP)
export async function startPipeline(projectId: string): Promise<StartRunResult> {
	const [project] = await db
		.select({ id: projects.id, status: projects.status })
		.from(projects)
		.where(eq(projects.id, projectId))
	if (!project) return { ok: false, reason: 'not-found' }
	if (project.status === 'uploading') return { ok: false, reason: 'uploading' }
	if (activeRuns.has(projectId)) return { ok: false, reason: 'active' }

	const startedAt = new Date().toISOString()
	activeRuns.set(projectId, { startedAt, kind: 'pipeline' })
	publish(projectId, 'pipeline', { active: true, startedAt })
	await enqueueCascade(projectId, () => evaluateAndDispatch(projectId))
	return { ok: true }
}

// Re-run 1 stage: mark ready (clear failed) + XÓA cacheKey — re-run LUÔN chạy
// thật lại (executor dispatch) kể cả khi artifacts + cache key còn khớp; giữ
// key cũ thì evaluate trả done ngay (no-op) và user tưởng bấm hụt. Stage không
// chạy được (input + gate + config thiếu) → evaluate xếp lại blocked/ready/done
// đúng dataflow.
export async function runStage(projectId: string, stageId: StageId): Promise<StartRunResult> {
	if (!STAGE_IDS.includes(stageId)) return { ok: false, reason: 'bad-stage' }
	const [project] = await db
		.select({ id: projects.id, status: projects.status })
		.from(projects)
		.where(eq(projects.id, projectId))
	if (!project) return { ok: false, reason: 'not-found' }
	if (project.status === 'uploading') return { ok: false, reason: 'uploading' }
	if (activeRuns.has(projectId)) return { ok: false, reason: 'active' }

	const startedAt = new Date().toISOString()
	activeRuns.set(projectId, { startedAt, kind: 'stage' })
	publish(projectId, 'pipeline', { active: true, startedAt })
	// Mark ready — row có thể chưa tồn tại (chưa evaluate lần nào) → upsert.
	// Gỡ HOLD đây: re-run tường minh là con đường DUY NHẤT đưa stage held vào
	// dataflow (start pipeline / gate approve / config change đều không gỡ)
	await db
		.insert(stageStates)
		.values({ projectId, stageId, status: 'ready' })
		.onConflictDoUpdate({
			target: [stageStates.projectId, stageStates.stageId],
			set: { status: 'ready', cacheKey: null, heldFailed: false, updatedAt: new Date() }
		})
	// Error log xoá NGAY LÚC re-run bắt đầu — panel sạch từ lúc user bấm, không
	// đợi thành công; fail lần nữa → failStage ghi error file MỚI (history vẫn
	// chỉ 1 attempt gần nhất). Idempotent (stage chưa từng fail → không có file).
	await removeStageError(projectId, stageId)
	publishStageStatus(projectId, stageId, 'ready', { error: false })
	await enqueueCascade(projectId, () => evaluateAndDispatch(projectId))
	return { ok: true }
}

// ── Stop (pipeline-run-controls 01) ─────────────────────────────────────────

// Set cancel flag + kill process con qua pid đã lưu trong stage_states (SIGTERM
// → grace → SIGKILL — cùng cơ chế sweep orphan). Executor unwind khi process
// chết (hoặc hết await hiện tại) → finalizeStage thấy flag → `stopped`. Không
// đụng DB status ở đây — stage còn 'running' tới khi executor thật sự dừng.
async function requestStop(projectId: string, stageId: StageId): Promise<void> {
	let set = stopRequested.get(projectId)
	if (!set) {
		set = new Set()
		stopRequested.set(projectId, set)
	}
	set.add(stageId)
	const [row] = await db
		.select({ pid: stageStates.pid })
		.from(stageStates)
		.where(and(eq(stageStates.projectId, projectId), eq(stageStates.stageId, stageId)))
	if (row?.pid != null) {
		try {
			await killByPid(row.pid)
		} catch (error) {
			// kill hụt (quyền/pid chết giữa chừng) — flag vẫn đứng, executor tự
			// unwind theo nhịp của nó; stop không được fail vì kill
			console.error(`[engine] stop ${projectId}/${stageId}: kill pid ${row.pid}:`, error)
		}
	}
}

// Stop 1 stage đang chạy (409-not-running nếu không — route map sang HTTP).
// Không phải lỗi khi stage đã requested stop trước đó — flag idempotent.
export async function stopStage(projectId: string, stageId: StageId): Promise<StopStageResult> {
	if (!STAGE_IDS.includes(stageId)) return { ok: false, reason: 'bad-stage' }
	const [project] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId))
	if (!project) return { ok: false, reason: 'not-found' }
	if (!inFlight.get(projectId)?.has(stageId)) return { ok: false, reason: 'not-running' }
	await requestStop(projectId, stageId)
	return { ok: true }
}

// Stop MỌI stage đang running (Stop all trên header — pipeline-run-controls 01).
// Không có gì chạy → no-op vô hại (stopped: []). Stage chưa chạy/nhánh chưa tới
// không bị đụng — chỉ in-flight được flag + kill; run kết thúc khi in-flight
// rỗng (finalize các stage còn lại chạy theo lẽ thường).
export async function stopAllStages(projectId: string): Promise<StopAllResult> {
	const [project] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId))
	if (!project) return { ok: false, reason: 'not-found' }
	const running = [...(inFlight.get(projectId) ?? [])]
	for (const stage of running) await requestStop(projectId, stage)
	return { ok: true, stopped: running }
}

// ── Snapshot (event `snapshot` + GET /api/projects/:id/pipeline) ────────────

export async function buildSnapshot(projectId: string): Promise<SnapshotPayload | null> {
	const [project] = await db
		.select({ id: projects.id, termbaseGate: projects.termbaseGate, subsGate: projects.subsGate })
		.from(projects)
		.where(eq(projects.id, projectId))
	if (!project) return null
	const rows = await db.select().from(stageStates).where(eq(stageStates.projectId, projectId))
	const byStage = new Map(rows.map((r) => [r.stageId, r]))

	const stages: SnapshotPayload['stages'] = []
	for (const stage of STAGE_IDS) {
		const row = byStage.get(stage)
		stages.push({
			stageId: stage,
			status: row?.status ?? 'blocked',
			phase: row?.phase ?? null,
			error: await stageErrorExists(projectId, stage)
		})
	}
	return {
		projectId,
		active: activeRuns.has(projectId),
		startedAt: activeRuns.get(projectId)?.startedAt ?? null,
		gates: { termbase: project.termbaseGate ?? null, subs: project.subsGate ?? null },
		stages
	}
}

export interface PipelineDetailStage {
	stageId: StageId
	status: StageStatus
	phase: string | null
	error: boolean
	cacheKey: string | null
	updatedAt: string | null
}

export interface PipelineDetail {
	projectId: string
	active: boolean
	startedAt: string | null
	// Tên thật của artifact input trên disk (findInputArtifact — 'input.mp4'):
	// UI thay placeholder glob 'input.<ext>' (STAGE_INPUTS demux) bằng tên này +
	// link preview/download qua /media. Null khi file input chưa có (đang upload).
	inputFile: string | null
	gates: { termbase: GateState | null; subs: GateState | null }
	stages: PipelineDetailStage[]
}

// GET /api/projects/:id/pipeline — same shape snapshot + cacheKey + updatedAt
export async function buildPipelineDetail(projectId: string): Promise<PipelineDetail | null> {
	const snapshot = await buildSnapshot(projectId)
	if (!snapshot) return null
	const rows = await db.select().from(stageStates).where(eq(stageStates.projectId, projectId))
	const byStage = new Map(rows.map((r) => [r.stageId, r]))
	const stages: PipelineDetailStage[] = snapshot.stages.map((s) => {
		const row = byStage.get(s.stageId)
		return {
			...s,
			stageId: s.stageId as StageId,
			cacheKey: row?.cacheKey ?? null,
			updatedAt: row?.updatedAt?.toISOString() ?? null
		}
	})
	return {
		...snapshot,
		inputFile: (await findInputArtifact(projectId))?.name ?? null,
		stages
	}
}

// Config đổi → engine evaluate lại project (config nằm trong cache key — §5 +
// spec §4 "đổi config → re-run tự nhiên"). Dùng bởi config routes (PUT global →
// tất cả project có stage_states; PATCH project → project đó). Run đang active
// → dispatch NGAY các stage ready vừa rơi ra (stage ready giữa run không bao
// giờ chạy tới nếu chỉ evaluate); không active → chỉ evaluate (ready ngồi chờ
// run tiếp theo — cùng semantics gate plumbing). Cùng dispatch path với gate
// approve → chỉ cần evaluateAndDispatchAfter.
//
// projectIds (optional) — scope phạm vi evaluate; bỏ qua = MỌI project có
// stage_states (hành vi PUT global). Test truyền fixture ids: DB dev dùng chung
// — sweeper unscoped trong process test (PROJECTS_DIR trỏ temp rỗng) từng đè
// status done→blocked của project thật (regression 'sweeper scope' —
// engine-gate.test.ts).
//
// Guard 'sweeper scope' (regression 2 — path PUT /api/config không truyền ids):
// chỉ evaluate project mà project dir của nó tồn tại dưới PROJECTS_DIR hiện tại.
// bun test chạy nhiều file cùng process + hook async xen kẽ — khi route chạy,
// PROJECTS_DIR có thể là temp dir của file test khác → mọi key null → project
// thật bị đè blocked. Dir vắng (prod: project bị xoá ngoài engine) cũng bỏ qua
// + warn thay vì đè status theo key null.
export async function evaluateAllProjectsForConfigChange(projectIds?: string[]): Promise<void> {
	const candidates =
		projectIds ??
		(await db.selectDistinct({ projectId: stageStates.projectId }).from(stageStates)).map((r) => r.projectId)
	for (const id of candidates) {
		if (!(await projectDirExists(id))) {
			console.warn(`[engine] config sweep bỏ qua ${id} — project dir vắng: ${projectDirPath(id)}`)
			continue
		}
		await evaluateAndDispatchAfter(id)
	}
}

async function projectDirExists(id: string): Promise<boolean> {
	try {
		return (await stat(projectDirPath(id))).isDirectory()
	} catch {
		return false
	}
}
