// Engine của pipeline (spec effort §5): evaluate() tính lại status toàn đồ thị,
// dispatch theo dataflow khi run active, gate plumbing, activeRuns (1 Run active
// per Project), StageExecutor interface + wiring 11 stub. Chạy trong process
// Elysia (ADR 0002) — không queue/worker.
import { and, eq } from 'drizzle-orm'

import { db } from '../../db'
import { projects, stageStates, type GateState, type StageStatus } from '../../db/schema'
import { projectDirPath } from '../shared/project-storage'
import {
	artifactExistsRel,
	findInputArtifact,
	removeArtifactRel,
	removeDirRel,
	removeStageError,
	stageErrorExists,
	writeStageError
} from './artifacts'
import { getGlobalConfig, resolveProjectConfig, type GlobalConfig, type ResolvedProjectConfig } from '../config/global-config'
import { publish, type SnapshotPayload } from './events'
import {
	STAGE_IDS,
	activeDependenciesOf,
	downstreamOf,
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
	// Snapshot LÚC STAGE START — stage giữ nguyên giá trị tới khi xong (nguyên
	// tắc 13 pipeline-step-spec). Ticket 05: `config` (project, materialized lúc
	// tạo) là nguồn truth cho mọi giá trị pipeline; `global` CHỈ còn credentials
	// (llmProviders + asrProviders entries) — LLM provider resolve sẵn qua
	// config.provider, ASR entry tra từ global theo config.asrProviderName.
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

export type StartRunResult =
	| { ok: true }
	| {
			ok: false
			reason: 'not-found' | 'active' | 'uploading' | 'bad-stage'
			// reason 'active' — danh sách stage đang chạy (guard 409 re-run v2: message
			// route liệt kê cho user; rỗng khi run active mà chưa có executor nào kịp
			// mark running)
			runningStages?: StageId[]
	  }

// Result của reset routine (resetSubtreeAndRun) — KHÔNG bao giờ có runningStages:
// routine không guard busy-409 (invalidation giữa chừng là hành vi chính thức của
// PATCH). Chỉ runStage mở rộng bằng variant 'active' + runningStages.
export type ResetSubtreeResult = { ok: true } | { ok: false; reason: 'not-found' | 'uploading' | 'bad-stage' }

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

// Invalidation flag (pipeline-run-controls 06): stage ĐANG CHẠY bị reset
// subroutine đè lên (PATCH terms/cues giữa chừng — không 409, guard đó là của
// re-run). Finalize thấy flag → attempt này chết chủ ý (inputs đã đổi sau khi
// nó start) — KHÔNG nhận outputs làm done stale: xoá outputs, về pending,
// cascade re-dispatch với inputs mới. Set bởi resetSubtreeStages; clear bởi
// finalize (tiêu thụ 1 lần). Re-run không bao giờ gặp — busy guard 409 trước.
const invalidated = new Map<string, Set<StageId>>()

// Chuỗi cascade evaluate+dispatch per project — serialize decisions, không
// serialize execution (nhánh độc lập vẫn chạy song song)
const cascadeChains = new Map<string, Promise<void>>()

// Get-or-create Set per project cho các map flag (inFlight/stopRequested/
// invalidated) — pattern lặp 3 lần, gom một chỗ
function stageSetOf(map: Map<string, Set<StageId>>, projectId: string): Set<StageId> {
	let set = map.get(projectId)
	if (!set) {
		set = new Set()
		map.set(projectId, set)
	}
	return set
}

export function activeRunExists(projectId: string): boolean {
	return activeRuns.has(projectId)
}

export function resetEngineForTests(): void {
	activeRuns.clear()
	inFlight.clear()
	cascadeChains.clear()
	stopRequested.clear()
	invalidated.clear()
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
// idempotent). Stop finalize + re-run reset dùng chung: attempt chết/reset
// không được để lại outputs giả "có kết quả" (pipeline-run-controls 01+02).
// dub_tts: xoá CẢ thư mục dub/tts — per-unit wav nằm ngoài STAGE_OUTPUTS
// (chỉ manifest được liệt kê), units cũ không được sống sót qua reset.
async function deleteStageOutputs(projectId: string, stage: StageId): Promise<void> {
	if (stage === 'dub_tts') {
		await removeDirRel(projectId, 'dub/tts')
		return
	}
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

// Gate về `null` (re-run/invalidation v2 đè lên subtree chứa stage giữ gate —
// review cũ áp cho artifacts đã bị xoá, vô nghĩa; node trên DAG về pending
// thuần). setGateState không biểu diễn null — viết thẳng DB + publish event để
// UI clear. Đã null → no-op (không spam event). Gate chỉ `awaiting-review` lại
// khi stage giữ gate done lần nữa.
async function resetGateState(projectId: string, gate: GateId): Promise<void> {
	const [current] = await db
		.select({ termbaseGate: projects.termbaseGate, subsGate: projects.subsGate })
		.from(projects)
		.where(eq(projects.id, projectId))
	const prior = gate === 'termbase' ? current?.termbaseGate : current?.subsGate
	if (prior == null) return // đã null → không đổi, không event
	await db
		.update(projects)
		.set(gate === 'termbase' ? { termbaseGate: null } : { subsGate: null })
		.where(eq(projects.id, projectId))
	publish(projectId, 'gate', { gateId: gate, state: null })
}

// ── evaluate v2 — tính lại status toàn đồ thị (pipeline-run-controls 02) ────
//
// Mỗi lượt evaluate: 1 pass topo theo STAGE_IDS, nhánh quyết theo thứ tự:
//   running giữ (executor sở hữu) → failed/stopped sticky → skipped (outputs
//   config — ticket 05: chỉ nhánh này phản ánh outputs toggle, và KHÔNG đè
//   executor-owned/sticky) → còn lại: outputs VẮNG trên disk → pending
//   (integrity); outputs đủ + prior done/skipped → done; else pending
//   (+dispatchable khi deps done + gates approved).
// KHÔNG còn fingerprint/cache key match/invalidation propagation/HALT dataflow
// — downstream được reset EAGER bởi re-run nên không tồn tại 'done' stale.

export interface EvaluateResult {
	statuses: Map<StageId, { status: StageStatus }>
	changed: StageId[]
	// Stage 'pending' đủ điều kiện dispatch NGAY (deps done/skipped + gates
	// approved) — dispatch loop + resume check đọc từ đây, không re-check lại.
	dispatchable: StageId[]
}

// Entry của 1 stage trong lượt evaluate — theo thứ tự topo STAGE_IDS,
// fulfilled của upstream dùng cho done/dispatchable của downstream trong
// CÙNG lượt. fulfilled = done | skipped (skipped dep không chặn đường đi).
interface ComputedStage {
	status: StageStatus
	fulfilled: boolean
}

export async function evaluate(projectId: string): Promise<EvaluateResult | null> {
	const [project] = await db.select().from(projects).where(eq(projects.id, projectId))
	if (!project) return null

	// Snapshot config lúc evaluate — stage đang chạy giữ snapshot của nó.
	// providerName lạ (resolveProvider strict throw) không được giết evaluate cả
	// đồ thị: pass này dùng provider null (lenient) → stage vẫn dispatch được →
	// executeStage resolve STRICT (throw) → stage failed + error file đúng cách,
	// thay vì dịch bằng provider khác.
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

	// computed theo thứ tự topo STAGE_IDS — fulfilled của upstream dùng cho
	// done/dispatchable của downstream trong CÙNG lượt evaluate
	const computed = new Map<StageId, ComputedStage>()
	const dispatchable = new Set<StageId>()

	for (const stage of STAGE_IDS) {
		const row = current.get(stage)
		const priorStatus: StageStatus = row?.status ?? 'pending'

		let status: StageStatus
		// 1. executor-owned ('running') + sticky ('failed' không auto-retry,
		//    'stopped' chết chủ ý — pipeline-run-controls 01). Ticket 05: check
		//    TRƯỚC skip-branch — PATCH outputs flip giữa chừng không được clobber
		//    stage đang chạy, không xoá failure/stop (chỉ recompute skipped);
		//    finalize + attempt kế mới phản ánh config mới. Chỉ re-run tường
		//    minh đưa stage này vào dataflow lại.
		if (priorStatus === 'running' || priorStatus === 'failed' || priorStatus === 'stopped') {
			status = priorStatus
		} else if (isSkipped(stage, config)) {
			// 2. skip theo outputs config (derived mỗi lượt evaluate — pipeline-run-
			//    controls 02: bật/tắt outputs chỉ tính lại skipped, không đụng trạng
			//    thái khác; bật lại → outputs còn trên disk → done ngay, không attempt mới)
			status = 'skipped'
		} else {
			// 3. pending/done/row-missing: integrity theo outputs trên disk.
			const outputsPresent = await checkOutputsPresent(projectId, stage)
			if (outputsPresent && (priorStatus === 'done' || priorStatus === 'skipped')) {
				// outputs đủ + prior done/skipped → done NGAY (lần chạy gần nhất thành
				// công + artifacts còn). KHÔNG check gates/deps ở đây — gate chỉ chặn
				// dispatch; re-run subtree chứa stage sẽ reset + xoá artifacts nên
				// không có done stale (eager reset là lưới an toàn duy nhất cần).
				status = 'done'
			} else {
				// outputs vắng → pending (integrity — done ⟺ outputs còn trên disk);
				// outputs đủ nhưng stage chưa từng done/skipped — chưa có attempt hợp
				// lệ ghi nhận → pending luôn. Cả hai: dispatchable khi deps đủ + gates
				// phía trên đường đi approved — đủ input là trách nhiệm của dep
				// (outputs dep = input mình) + executor (thiếu input → fail với error
				// file rõ ràng).
				status = 'pending'
				const depsOk = await dependenciesSatisfied(stage, config, computed)
				if (depsOk && gatesApproved(stage, project)) dispatchable.add(stage)
			}
		}
		computed.set(stage, { status, fulfilled: status === 'done' || status === 'skipped' })
	}

	// Upsert + publish các row đổi status
	const changed: StageId[] = []
	const statuses = new Map<StageId, { status: StageStatus }>()
	for (const stage of STAGE_IDS) {
		const c = computed.get(stage)!
		statuses.set(stage, { status: c.status })
		const row = current.get(stage)
		if (row) {
			if (row.status !== c.status) {
				await db
					.update(stageStates)
					.set({ status: c.status, updatedAt: new Date() })
					.where(and(eq(stageStates.projectId, projectId), eq(stageStates.stageId, stage)))
				publishStageStatus(projectId, stage, c.status)
				changed.push(stage)
			}
		} else {
			await db.insert(stageStates).values({ projectId, stageId: stage, status: c.status })
			if (c.status !== 'pending') {
				changed.push(stage)
				publishStageStatus(projectId, stage, c.status)
			}
		}
	}
	return { statuses, changed, dispatchable: STAGE_IDS.filter((s) => dispatchable.has(s)) }
}

// Đủ điều kiện dataflow: mọi dep TRÊN ĐƯỜNG ĐI fulfilled (done | skipped) —
// edge mux_sub → mux_dub chỉ tính khi outputs.subtitles bật (graph v2 walk).
async function dependenciesSatisfied(
	stage: StageId,
	config: ResolvedProjectConfig,
	computed: Map<StageId, ComputedStage>
): Promise<boolean> {
	for (const dep of activeDependenciesOf(stage, config)) {
		if (!computed.get(dep)?.fulfilled) return false // dep chưa xong → chờ
	}
	return true
}

function gatesApproved(stage: StageId, project: { termbaseGate: GateState | null; subsGate: GateState | null }): boolean {
	for (const gate of gatesRequiredFor(stage)) {
		const state = gate === 'termbase' ? project.termbaseGate : project.subsGate
		if (state !== 'approved') return false // null/awaiting-review → chưa được dispatch
	}
	return true
}

// ── Dispatch + execution ────────────────────────────────────────────────────

// Sau mỗi lần evaluate: nếu run active → dispatch các stage dispatchable vừa
// tính (không đếm stage đang chạy); hết việc → run kết thúc. Không active:
// mặc định chỉ evaluate (config change — chỉ recompute skipped/integrity,
// KHÔNG tự chạy gì: re-run là con đường duy nhất — pipeline-run-controls 02);
// opts.resume (gate approve / PATCH terms / PATCH cue) → evaluate ra stage
// dispatchable mà chưa có run → mở run ngầm rồi dispatch ngay (project
// uploading vẫn chờ).
async function evaluateAndDispatch(projectId: string, opts: { resume?: boolean } = {}): Promise<void> {
	const result = await evaluate(projectId)
	if (!result) return
	if (!activeRuns.has(projectId) && opts.resume) {
		const [project] = await db
			.select({ status: projects.status })
			.from(projects)
			.where(eq(projects.id, projectId))
		if (result.dispatchable.length > 0 && project && project.status !== 'uploading') {
			const startedAt = new Date().toISOString()
			activeRuns.set(projectId, { startedAt, kind: 'pipeline' })
			publish(projectId, 'pipeline', { active: true, startedAt })
		}
	}
	if (!activeRuns.has(projectId)) return
	for (const stage of result.dispatchable) {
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
	stageSetOf(inFlight, projectId).add(stageId)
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

// Finalize attempt CHẾT CHỦ Ý (stop request / invalidated) — shape dùng chung:
// xoá outputs nửa vời (attempt chết không được để lại outputs giả "có kết quả")
// → row về status terminal chỉ định (phase/pid null — thông tin attempt cũ không
// đeo sang lần kế) → dọn error cũ + error:false (UI tắt error box) → cascade
// evaluate/dispatch như finalize thường (hết in-flight → run kết thúc).
async function finalizeAbortedStage(
	projectId: string,
	stageId: StageId,
	status: Extract<StageStatus, 'stopped' | 'pending'>
): Promise<void> {
	await deleteStageOutputs(projectId, stageId)
	await db
		.update(stageStates)
		.set({ status, phase: null, pid: null, updatedAt: new Date() })
		.where(and(eq(stageStates.projectId, projectId), eq(stageStates.stageId, stageId)))
	await removeStageError(projectId, stageId)
	publishStageStatus(projectId, stageId, status, { phase: null, error: false })
	await evaluateAndDispatch(projectId)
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
		// Cascade trong helper: nhánh khác tiếp tục, downstream stopped
		// giữ pending (evaluate sticky), hết in-flight → run kết thúc
		await finalizeAbortedStage(projectId, stageId, 'stopped')
		return
	}
	// Invalidation đè giữa chừng (pipeline-run-controls 06): flag set bởi
	// resetSubtreeStages khi PATCH terms/cues reset qua stage đang chạy. Attempt
	// này chết chủ ý — inputs đã đổi sau khi nó start — KHÔNG nhận outputs làm
	// done stale: xoá sạch, về pending, cascade re-dispatch với inputs mới
	// (story 17/18: "tự chạy lại" khớp dữ liệu user vừa sửa). Executor throw →
	// fail như thường (lỗi thật phải lộ — flag vẫn tiêu thụ). Stop giữ ưu tiên
	// cao hơn (return ở trên đã tiêu thụ stop trước khi tới đây).
	const invalidatedSet = invalidated.get(projectId)
	const wasInvalidated = invalidatedSet?.has(stageId) ?? false
	if (wasInvalidated) {
		invalidatedSet!.delete(stageId)
		if (invalidatedSet!.size === 0) invalidated.delete(projectId)
	}
	if (wasInvalidated && caught === undefined) {
		// Cascade re-dispatch: dispatchable (deps done + gates approved) → chạy
		// lại ngay trong cùng run; hết in-flight → run kết thúc như thường
		await finalizeAbortedStage(projectId, stageId, 'pending')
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
		// done ⟺ đủ artifacts trên disk (integrity — model v2 không còn cache key).
		// Shape sâu từng artifact là check của executor — engine chỉ verify
		// presence (quality gate cứng: thiếu output → failed).
		try {
			const outputsPresent = await checkOutputsPresent(projectId, stageId)
			if (!outputsPresent) {
				await failStage(
					projectId,
					stageId,
					'verify',
					'thiếu artifact đầu ra sau khi chạy (done ⟺ đủ artifacts)',
					{ outputsPresent }
				)
			} else {
				await db
					.update(stageStates)
					.set({ status: 'done', phase: null, pid: null, updatedAt: new Date() })
					.where(and(eq(stageStates.projectId, projectId), eq(stageStates.stageId, stageId)))
				// Error log xoá khi re-run bắt đầu (reset) hoặc thành công — không giữ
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

// Gate plumbing: extract_terms done → termbaseGate awaiting-review;
// build_subtitles done → subsGate awaiting-review — TRỪ KHI flag review của
// project TẮT (review.extractTerms / review.buildSubtitles, chốt lúc tạo):
// gate approved LUÔN — pipeline tự duyệt, lượt evaluateAndDispatch ngay dưới
// thấy gate approved mà dispatch bước sau (không dừng). Subs auto-approve
// không cần regen vi.srt — chưa từng có cửa sổ sửa cue, vi.srt build ghi ra
// đã sync. Re-run subtree chứa stage giữ gate → gate null trước
// (resetGateState); stage giữ gate done lần nữa → chờ/tự duyệt lại theo flag.
// "Chờ duyệt" chỉ hiện khi stage giữ gate done + flag bật.
async function onStageCompleted(projectId: string, stageId: StageId): Promise<void> {
	if (stageId !== 'extract_terms' && stageId !== 'build_subtitles') return
	const [row] = await db
		.select({ config: projects.config })
		.from(projects)
		.where(eq(projects.id, projectId))
	// null config/flag = phải duyệt (default an toàn — chỉ `false` tường minh mới tự duyệt)
	if (stageId === 'extract_terms') {
		await setGateState(projectId, 'termbase', row?.config?.review?.extractTerms === false ? 'approved' : 'awaiting-review')
	} else {
		await setGateState(projectId, 'subs', row?.config?.review?.buildSubtitles === false ? 'approved' : 'awaiting-review')
	}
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
export async function queueEvaluateAndDispatch(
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

// Mọi stage đang chạy của project — in-flight trong process + row status
// 'running' trong DB (cover cửa sổ giữa inFlight.add và DB update, lẫn row
// stale trước sweep). Re-run guard 409 v2 dùng: đang có BẤT KỶ stage chạy →
// không reset gì (hai luồng dữ liệu đè nhau).
async function runningStagesOf(projectId: string): Promise<StageId[]> {
	const running = new Set<StageId>(inFlight.get(projectId) ?? [])
	const rows = await db
		.select({ stageId: stageStates.stageId })
		.from(stageStates)
		.where(and(eq(stageStates.projectId, projectId), eq(stageStates.status, 'running')))
	for (const row of rows) running.add(row.stageId as StageId)
	return STAGE_IDS.filter((s) => running.has(s))
}

// Reset EAGER 1 subtree (pipeline-run-controls 02/06): xoá artifacts outputs
// (dub_tts xoá cả thư mục dub/tts) + error logs + phase, upsert pending, publish
// stage pending per-stage. event `reset { stageIds }` publish TRƯỚC bởi caller
// — ở đây chỉ phần đè trạng thái. Gate-null do caller (cần biết subtree).
async function resetSubtreeStages(projectId: string, subtree: StageId[]): Promise<void> {
	for (const stage of subtree) {
		// Stage ĐANG CHẠY trong subtree (chỉ PATCH invalidation gặp — re-run bị
		// busy guard 409 chặn trước): attempt đang xảy ra bị đè — đánh dấu để
		// finalize KHÔNG nhận outputs attempt cũ làm done stale (inputs đã đổi
		// sau khi nó start); finalize sẽ về pending + re-dispatch với inputs mới.
		const running = inFlight.get(projectId)
		if (running?.has(stage)) {
			stageSetOf(invalidated, projectId).add(stage)
		}
		// Artifacts outputs xoá khỏi disk (dub_tts xoá cả thư mục dub/tts) —
		// attempt mới ghi đè trong trật tự, không để file cũ giả "có kết quả".
		await deleteStageOutputs(projectId, stage)
		// Error log xoá NGAY LÚC reset — panel sạch từ lúc user bấm; fail lần nữa
		// → failStage ghi error file MỚI (history vẫn chỉ 1 attempt gần nhất).
		await removeStageError(projectId, stage)
		// Row có thể chưa tồn tại (chưa evaluate lần nào) → upsert. phase null +
		// pid null — thông tin attempt cũ không đeo sang lần chạy kế.
		await db
			.insert(stageStates)
			.values({ projectId, stageId: stage, status: 'pending', phase: null })
			.onConflictDoUpdate({
				target: [stageStates.projectId, stageStates.stageId],
				set: { status: 'pending', phase: null, pid: null, updatedAt: new Date() }
			})
		// phase:null + error:false — client xoá phase + error box attempt cũ live
		publishStageStatus(projectId, stage, 'pending', { phase: null, error: false })
	}
}

// Reset routine DÙNG CHUNG (pipeline-run-controls 06 — tickets PATCH terms/cues
// gọi cùng routine re-run, không code 2 lần): reset EAGER subtree — chính stage
// (trừ opts.belowOnly: CHỈ downstream — PATCH cue: subtitles.json VỪA được route
// ghi theo edit, build_subtitles không chạy lại) + toàn bộ downstream bắc cầu về
// pending NGAY LỨC TÍ, xoá artifacts outputs + error logs + phase; gate nằm
// trong subtree về null; publish ĐÚNG 1 event `reset { stageIds }` — rồi resume
// ngầm: run đang active → cascade hiện hữu nhặt các stage pending mới khi đủ
// điều kiện (KHÔNG mở run thứ hai); idle → evaluateAndDispatch(resume) tự mở
// run khi có stage dispatchable (cùng path gate approve). KHÔNG guard busy-409
// — đó là guard UI của re-run thôi; invalidation giữa chừng là hành vi chính
// thức của PATCH (spec story 17/18).
export async function resetSubtreeAndRun(
	projectId: string,
	stageId: StageId,
	opts: { belowOnly?: boolean } = {}
): Promise<ResetSubtreeResult> {
	if (!STAGE_IDS.includes(stageId)) return { ok: false, reason: 'bad-stage' }
	const [project] = await db.select().from(projects).where(eq(projects.id, projectId))
	if (!project) return { ok: false, reason: 'not-found' }
	if (project.status === 'uploading') return { ok: false, reason: 'uploading' }

	await enqueueCascade(projectId, async () => {
		// Config cho subtree walk (lenient như evaluate — providerName lạ không chặn
		// reset; strict resolve của executeStage sẽ fail stage với error file đúng cách)
		const global = await getGlobalConfig()
		let config: ResolvedProjectConfig
		try {
			config = resolveProjectConfig(global, project)
		} catch (error) {
			console.error(`[engine] ${projectId} resolveProjectConfig:`, error)
			config = resolveProjectConfig(global, project, { lenientProvider: true })
		}

		// Subtree theo activeDeps hiện hành (gồm edge mux_sub → mux_dub có điều
		// kiện) — topo order deterministic. belowOnly = pure downstream (contract
		// downstreamOf: không gồm origin).
		const subtree = opts.belowOnly ? downstreamOf(stageId, config) : [stageId, ...downstreamOf(stageId, config)]

		// 1 event `reset` duy nhất TRƯỚC các stage event — client xoá logs + progress
		// của subtree từ event này (replay từ ring buffer cũng thấy đúng thứ tự).
		publish(projectId, 'reset', { stageIds: subtree })
		await resetSubtreeStages(projectId, subtree)

		// Gate nằm trong subtree → null ("chưa tới lượt"): extract_terms giữ termbase,
		// build_subtitles giữ subs. belowOnly không chứa origin → gate của origin giữ
		// nguyên (PATCH cue: subs gate stays approved). Gate chỉ awaiting-review lại
		// khi stage giữ gate done lần nữa (onStageCompleted).
		if (subtree.includes('extract_terms')) await resetGateState(projectId, 'termbase')
		if (subtree.includes('build_subtitles')) await resetGateState(projectId, 'subs')

		// Resume ngầm — run active → dispatch nhặt stage pending đủ điều kiện;
		// idle + có dispatchable → mở run ngầm rồi dispatch (không bao giờ mở run
		// thứ hai đè lên run hiện hữu).
		await evaluateAndDispatch(projectId, { resume: true })
	})
	return { ok: true }
}

// Re-run v2 (pipeline-run-controls 02): guard 409 nếu BẤT KỶ stage đang chạy
// (kèm danh sách) — guard UI re-run thôi (hai luồng dữ liệu đè nhau), reset
// routine nằm ở resetSubtreeAndRun (dùng chung với PATCH invalidation — ticket
// 06). Re-run LUÔN chạy thật (không bao giờ cache hit), và là con đường DUY
// NHẤT chạy lại: đổi input/config KHÔNG tự invalidate nữa.
export async function runStage(projectId: string, stageId: StageId): Promise<StartRunResult> {
	if (!STAGE_IDS.includes(stageId)) return { ok: false, reason: 'bad-stage' }
	const [project] = await db.select().from(projects).where(eq(projects.id, projectId))
	if (!project) return { ok: false, reason: 'not-found' }
	if (project.status === 'uploading') return { ok: false, reason: 'uploading' }
	const running = await runningStagesOf(projectId)
	if (running.length > 0) return { ok: false, reason: 'active', runningStages: running }
	if (activeRuns.has(projectId)) return { ok: false, reason: 'active' }
	return resetSubtreeAndRun(projectId, stageId)
}

// ── Stop (pipeline-run-controls 01) ─────────────────────────────────────────

// Set cancel flag + kill process con qua pid đã lưu trong stage_states (SIGTERM
// → grace → SIGKILL — cùng cơ chế sweep orphan). Executor unwind khi process
// chết (hoặc hết await hiện tại) → finalizeStage thấy flag → `stopped`. Không
// đụng DB status ở đây — stage còn 'running' tới khi executor thật sự dừng.
async function requestStop(projectId: string, stageId: StageId): Promise<void> {
	stageSetOf(stopRequested, projectId).add(stageId)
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
			status: row?.status ?? 'pending',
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

// GET /api/projects/:id/pipeline — same shape snapshot + updatedAt per stage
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
			updatedAt: row?.updatedAt?.toISOString() ?? null
		}
	})
	return {
		...snapshot,
		inputFile: (await findInputArtifact(projectId))?.name ?? null,
		stages
	}
}

// Config đổi → engine evaluate lại project (v2: chỉ recompute skipped +
// integrity — KHÔNG tự invalidate/re-run gì; re-run là con đường duy nhất —
// pipeline-run-controls 02). Dùng bởi PATCH project config + gate approve +
// PATCH terms/cue. Run đang active → dispatch NGAY các stage dispatchable mới
// (nếu có); không active → chỉ evaluate (pending ngồi chờ run/re-run kế).
//
// Ticket 05 (pipeline-run-controls): KHÔNG còn config sweep toàn project —
// evaluateAllProjectsForConfigChange đã xoá. PUT /api/config không đụng project
// nào (pipeline resolve config CHỈ từ project row materialized lúc tạo); đổi
// config per-project đi qua PATCH /api/projects/:id/config →
// queueEvaluateAndDispatch (path này).
