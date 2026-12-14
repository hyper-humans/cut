// State orchestrator của detail page (ticket pipeline-ui 04): snapshot REST
// (GET /pipeline — gốc, có updatedAt) + SSE apply tăng dần (stage/gate/pipeline/
// log/reset) + metadata + selection node. Snapshot event từ SSE thay TOÀN BỘ
// status (guard regress) nhưng GIỮ updatedAt đã load từ REST — SSE payload
// không mang field đó. Xoá logs/progress khi re-run reset xử lý ở event `reset`
// (pipeline-run-controls 03); follow v2 (quyết định nhảy selection) là pure
// function ở follow-selection.ts, book thứ tự start sống ở ref dưới đây.
import { useCallback, useEffect, useRef, useState } from 'react'

import {
	getMetadata,
	getPipeline,
	type PipelineDetail,
	type PipelineStage,
	type ProjectMetadata
} from './api-client'
import { createStartOrder, nextFollowJump, noteStageStatus } from './follow-selection'
import { usePipelineEvents, type SseStatus } from './use-pipeline-events'

export type GateIdView = 'termbase' | 'subs'

// Chỉ chọn được stage — gate không có node riêng (gộp vào step ngay trước,
// review sống trong chi tiết step đó)
export type NodeSelection = { kind: 'stage'; stageId: PipelineStage['stageId'] }

const LOG_TAIL = 200

// Default node khi mở trang (map quyết 4): stage running đầu theo thứ tự
// dataflow; không running mà gate chờ duyệt → mở ngay step giữ gate (review
// thuật ngữ / cue sống trong đó); còn không thì stage đầu (demux).
export function defaultSelectionOf(snapshot: PipelineDetail | null): NodeSelection | null {
	if (!snapshot || snapshot.stages.length === 0) return null
	const running = snapshot.stages.find((s) => s.status === 'running')
	if (running) return { kind: 'stage', stageId: running.stageId }
	if (snapshot.gates.termbase === 'awaiting-review') return { kind: 'stage', stageId: 'extract_terms' }
	if (snapshot.gates.subs === 'awaiting-review') return { kind: 'stage', stageId: 'build_subtitles' }
	return { kind: 'stage', stageId: snapshot.stages[0].stageId }
}

export function useProjectDetail(
	projectId: string,
	opts?: {
		// ?step= từ URL — seed selection tường minh lúc mount (deep-link/refresh
		// mở đúng node; route wrapper đã validate id qua mirror STAGES)
		initialStep?: string
		// Mirror selection lên URL (?step=) — wrapper navigate replace
		onSelectStep?: (stageId: PipelineStage['stageId'] | null) => void
	}
) {
	const [snapshot, setSnapshot] = useState<PipelineDetail | null>(null)
	const [loadError, setLoadError] = useState<string | null>(null)
	const [metadata, setMetadata] = useState<ProjectMetadata | null>(null)
	const [logs, setLogs] = useState<Record<string, string[]>>({})
	// progress per stage — chỉ đến qua SSE event `stage`, không có trong REST snapshot
	const [progress, setProgress] = useState<Record<string, number>>({})
	// Selection tường minh: seed từ ?step= lúc mount (coi như user click —
	// follow v2 không bám nữa), null = selection default (defaultSelectionOf)
	const [explicitSelection, setExplicitSelection] = useState<NodeSelection | null>(() =>
		opts?.initialStep ? { kind: 'stage', stageId: opts.initialStep as PipelineStage['stageId'] } : null
	)
	const [reloadTick, setReloadTick] = useState(0)
	// SSE badge header: EventSource tự reconnect, hook báo status qua onStatus
	const [sseStatus, setSseStatus] = useState<SseStatus>('connecting')

	const reload = useCallback(() => setReloadTick((tick) => tick + 1), [])

	// Book thứ tự stage-start (mốc "bắt đầu sau" của follow v2) — ref sống hết
	// page, ghi từ REST/SSE snapshot + stage event theo đúng thứ tự event đến
	const startOrderRef = useRef(createStartOrder())

	// REST load lần đầu / khi reload() — cùng lúc đó SSE vẫn nối (EventSource
	// riêng per projectId, không phụ thuộc tick này). reload() CÙNG project →
	// giữ snapshot/logs/progress hiện có, refetch ngầm thay thế khi xong.
	// ĐỔI project → xoá logs/progress/selection (click của project trước không
	// níu project mới) nhưng GIỮ snapshot/metadata: reset về null sẽ unmount
	// DAG/card/RightPanel rồi mount lại khi fetch xong — nháy màn hình mỗi lần
	// click rail. Snapshot cũ đè mờ (dim) ở page khi projectId không khớp cho
	// tới khi snapshot mới về (stale-while-revalidate như nhánh reload).
	const projectIdRef = useRef(projectId)
	useEffect(() => {
		let cancelled = false
		const projectChanged = projectIdRef.current !== projectId
		projectIdRef.current = projectId
		if (projectChanged) {
			setLogs({})
			setProgress({})
			setExplicitSelection(null)
			// Book start-order thuộc project — project mới mở trang sách mới (mốc
			// "bắt đầu sau" của project cũ không ngành sang project này)
			startOrderRef.current = createStartOrder()
		}
		setLoadError(null)
		getPipeline(projectId)
			.then((detail) => {
				if (!cancelled) {
					setSnapshot(detail)
					// Snapshot REST lần đầu/lần reload — running hiện có nhận mốc start
					// theo thứ tự mảng (topo) khi chưa từng quan sát; stage đã có seq giữ
					// nguyên (reconcile không cấp lại — book chỉ có client tự ghi)
					for (const st of detail.stages) noteStageStatus(startOrderRef.current, st.stageId, st.status)
				}
			})
			.catch(() => {
				if (!cancelled) setLoadError('Không tải được pipeline — server chưa chạy hoặc project vừa bị xoá.')
			})
		getMetadata(projectId)
			.then((m) => {
				if (!cancelled) setMetadata(m)
			})
			.catch(() => {
				/* 404 demux chưa chạy — header tự render '—' */
			})
		return () => {
			cancelled = true
		}
	}, [projectId, reloadTick])

	// SSE: snapshot thay toàn bộ state status (guard regress — SSE payload v2
	// đủ thông tin trạng thái, không còn cacheKey để giữ); còn lại patch tăng dần
	usePipelineEvents(projectId, {
		onStatus: setSseStatus,
		onSnapshot: (incoming) => {
			// Reconcile book start-order TRƯỚC khi state thay — running mới trong
			// snapshot (chưa từng thấy) nhận seq theo thứ tự mảng; reconnect giữa
			// run không làm stage vẫn đang chạy nhảy seq
			for (const st of incoming.stages) noteStageStatus(startOrderRef.current, st.stageId, st.status)
			setSnapshot((current) => {
				const byId = new Map<string, PipelineStage>(current?.stages.map((s) => [s.stageId as string, s]) ?? [])
				return {
					projectId: incoming.projectId,
					active: incoming.active,
					startedAt: incoming.startedAt,
					// inputFile chỉ có trên REST GET /pipeline (SSE snapshot không mang) —
					// giữ giá trị đã load (input đổi chỉ khi project tạo lại → reload cả hook)
					inputFile: current?.inputFile ?? null,
					gates: incoming.gates,
					stages: incoming.stages.map((st) => {
						const prior = byId.get(st.stageId)
						return {
							stageId: st.stageId as PipelineStage['stageId'],
							status: st.status as PipelineStage['status'],
							phase: st.phase,
							error: st.error,
							updatedAt: prior?.updatedAt ?? null
						} as PipelineStage
					})
				}
			})
		},
		onEvent: (event) => {
			switch (event.type) {
				case 'stage': {
					const { stageId, status, phase, error } = event.payload
					// Status transition vào `running` = 1 stage-start event — ghi mốc
					// start order cho follow v2 (progress-only event không có status,
					// không đụng book)
					noteStageStatus(startOrderRef.current, stageId, status)
					if (event.payload.progress !== undefined) {
						setProgress((current) => ({ ...current, [stageId]: event.payload.progress! }))
					}
					setSnapshot((current) =>
						current
							? {
									...current,
									stages: current.stages.map((s) =>
										s.stageId === stageId
											? {
													...s,
													status: (status ?? s.status) as PipelineStage['status'],
													phase: phase !== undefined ? phase : s.phase,
													error: error ?? s.error
												}
											: s
									)
								}
							: current
					)
					break
				}
				case 'log': {
					const { stageId, line } = event.payload
					setLogs((current) => {
						const tail = [...(current[stageId] ?? []), line]
						if (tail.length > LOG_TAIL) tail.splice(0, tail.length - LOG_TAIL)
						return { ...current, [stageId]: tail }
					})
					break
				}
				case 'reset': {
					// Re-run v2 (pipeline-run-controls 02/03): 1 event mang subtree bị
					// reset (self + downstream, topo order) — xoá logs + progress của
					// ĐÚNG stageIds. Handler idempotent; replay từ ring buffer sau
					// refresh áp tuần tự — log cũ ghi TRƯỚC reset bị xoá (không hồi
					// sinh), log mới sau reset sống. Status/phase/error của subtree
					// tới qua các stage event `pending` ngay sau event này (server
					// publish reset TRƯỚC) — không đụng snapshot ở đây.
					const ids = new Set(event.payload.stageIds)
					setLogs((current) => {
						const next = { ...current }
						for (const id of ids) delete next[id]
						return next
					})
					setProgress((current) => {
						const next = { ...current }
						for (const id of ids) delete next[id]
						return next
					})
					break
				}
				case 'gate': {
					const { gateId, state } = event.payload
					setSnapshot((current) =>
						current ? { ...current, gates: { ...current.gates, [gateId]: state } } : current
					)
					break
				}
				case 'pipeline': {
					const { active, startedAt } = event.payload
					setSnapshot((current) =>
						current
							? {
									...current,
									active,
									startedAt: startedAt !== undefined ? startedAt : current.startedAt
								}
							: current
					)
					break
				}
			}
		}
	})

	// Bám step đang chạy (follow v2 — spec Q7, pipeline-run-controls 03): ref
	// "đang bám" bật khi selected running; selected done → nhảy CHỈ sang stage
	// running BẮT ĐẦU SAU nó (mốc = book thứ tự start event ở startOrderRef —
	// nhánh song song start trước không hút selection). Chưa thấy running nào
	// lúc node vừa xong → đứng yên GIỮ ref chờ event running kế (event đổ tuần
	// tự). Click tay tắt follow; click node running → effect bật lại từ node đó;
	// failed/stopped giữ selection xem error.
	const followingRunRef = useRef(false)
	useEffect(() => {
		const stages = snapshot?.stages ?? []
		const selected = stages.find((s) => s.stageId === explicitSelection?.stageId)
		if (selected?.status === 'running') {
			followingRunRef.current = true
			return
		}
		if (!followingRunRef.current || !explicitSelection) return
		const jump = nextFollowJump(startOrderRef.current, {
			following: true,
			selectedStageId: explicitSelection.stageId,
			stages
		})
		if (jump) setExplicitSelection({ kind: 'stage', stageId: jump as PipelineStage['stageId'] })
	}, [snapshot, explicitSelection])

	// Click user reset "đang bám" — effect trên quyết lại ngay sau render: chọn
	// node running → bám lại từ node đó; chọn node khác → đứng yên
	const select = useCallback((sel: NodeSelection | null) => {
		followingRunRef.current = false
		setExplicitSelection(sel)
	}, [])

	// Mirror selection tường minh lên URL ?step= — đặt ở effect thay vì trong
	// select để cover CẢ follow jump (URL luôn khớp node đang mở khi
	// refresh/share). Chạy lần đầu khi seed từ URL — navigate replace cùng giá
	// trị, vô hại. Selection default (null) không đụng URL: đổi project qua
	// Link đã tự rơi param.
	useEffect(() => {
		if (explicitSelection) opts?.onSelectStep?.(explicitSelection.stageId)
	}, [explicitSelection, opts?.onSelectStep])

	const selection = explicitSelection ?? defaultSelectionOf(snapshot)

	return {
		snapshot,
		loadError,
		metadata,
		logs,
		progress,
		selection,
		sseStatus,
		select,
		reload
	}
}
