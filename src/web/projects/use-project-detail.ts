// State orchestrator của detail page (ticket pipeline-ui 04): snapshot REST
// (GET /pipeline — gốc, có cacheKey/updatedAt) + SSE apply tăng dần (stage/
// gate/pipeline/log) + metadata + selection node. Snapshot event từ SSE thay
// TOÀN BỘ status (guard regress) nhưng GIỮ cacheKey/updatedAt đã load từ REST
// — SSE payload không mang 2 field đó.
import { useCallback, useEffect, useRef, useState } from 'react'

import {
	getMetadata,
	getPipeline,
	type PipelineDetail,
	type PipelineStage,
	type ProjectMetadata
} from './api-client'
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

export function useProjectDetail(projectId: string) {
	const [snapshot, setSnapshot] = useState<PipelineDetail | null>(null)
	const [loadError, setLoadError] = useState<string | null>(null)
	const [metadata, setMetadata] = useState<ProjectMetadata | null>(null)
	const [logs, setLogs] = useState<Record<string, string[]>>({})
	// progress per stage — chỉ đến qua SSE event `stage`, không có trong REST snapshot
	const [progress, setProgress] = useState<Record<string, number>>({})
	const [explicitSelection, setExplicitSelection] = useState<NodeSelection | null>(null)
	const [reloadTick, setReloadTick] = useState(0)
	// SSE badge header: EventSource tự reconnect, hook báo status qua onStatus
	const [sseStatus, setSseStatus] = useState<SseStatus>('connecting')

	const reload = useCallback(() => setReloadTick((tick) => tick + 1), [])

	// Xoá runtime state của ĐÚNG 1 stage (logs + progress) — demote failed →
	// blocked giữa run: info attempt cũ không đeo sang lần chạy kế
	const clearStageRuntime = (stageId: string) => {
		setLogs((current) => {
			if (!(stageId in current)) return current
			const { [stageId]: _dropped, ...rest } = current
			return rest
		})
		setProgress((current) => {
			if (!(stageId in current)) return current
			const { [stageId]: _dropped, ...rest } = current
			return rest
		})
	}

	// REST load lần đầu / khi reload() — cùng lúc đó SSE vẫn nối (EventSource
	// riêng per projectId, không phụ thuộc tick này). ĐỔI project → xoá sạch
	// state (click của project trước không níu project mới); reload() CÙNG
	// project → giữ snapshot/logs/progress hiện có, refetch ngầm thay thế khi
	// xong (stale-while-revalidate) — không unmount DAG/card gây nháy màn hình.
	const projectIdRef = useRef(projectId)
	useEffect(() => {
		let cancelled = false
		const projectChanged = projectIdRef.current !== projectId
		projectIdRef.current = projectId
		if (projectChanged) {
			setSnapshot(null)
			setMetadata(null)
			setLogs({})
			setProgress({})
			setExplicitSelection(null)
		}
		setLoadError(null)
		getPipeline(projectId)
			.then((detail) => {
				if (!cancelled) setSnapshot(detail)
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

	// SSE: snapshot thay toàn bộ (giữ cacheKey/updatedAt từ REST); còn lại patch
	usePipelineEvents(projectId, {
		onStatus: setSseStatus,
		onSnapshot: (incoming) => {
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
							cacheKey: prior?.cacheKey ?? null,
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
					// failed → blocked (demote giữa run — invalidation audit 03): xoá
					// sạch logs + progress của ĐÚNG stage đó ngay, attempt cũ không đeo
					// sang lần chạy kế (stage khác không đụng). Status prior đọc từ
					// snapshot render cuối — handler qua handlersRef luôn mới, và
					// failed → demote blocked của cùng stage cách nhau cả một action
					// user nên kịp render giữa hai event.
					if (status === 'blocked' && snapshot?.stages.find((s) => s.stageId === stageId)?.status === 'failed') {
						clearStageRuntime(stageId)
					}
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

	// Bám step đang chạy: user click chọn node running (hoặc node sắp chạy —
	// re-run) → khi node đó xong và run nhảy sang bước kế, selection đổi theo
	// step running mới. Ref "đang bám" chỉ bật khi selected đang running; click
	// node tĩnh (done/blocked/failed — xem artifact/error) → không bao giờ bị
	// giật theo. Node vừa xong thành 'done' mới bám — 'failed' giữ lại xem error.
	const followingRunRef = useRef(false)
	useEffect(() => {
		const selected = snapshot?.stages.find((s) => s.stageId === explicitSelection?.stageId)
		if (selected?.status === 'running') {
			followingRunRef.current = true
			return
		}
		if (!followingRunRef.current || selected?.status !== 'done') return
		// Event `stage` đổ về tuần tự (done → ready → running của bước kế) nên
		// ngay lúc node xong có thể chưa thấy running nào — giữ ref chờ event
		// running kế thay vì reset, chỉ khi bám được mới chuyển selection
		const running = snapshot?.stages.find((s) => s.status === 'running')
		if (running) setExplicitSelection({ kind: 'stage', stageId: running.stageId })
	}, [snapshot, explicitSelection])

	// Click user reset "đang bám" — effect trên quyết lại ngay sau render: chọn
	// node running → bám lại từ node đó; chọn node khác → đứng yên
	const select = useCallback((sel: NodeSelection | null) => {
		followingRunRef.current = false
		setExplicitSelection(sel)
	}, [])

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
