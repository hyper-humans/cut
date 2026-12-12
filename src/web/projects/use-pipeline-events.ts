// SSE client pipeline (ticket pipeline-ui 04) — native EventSource TỰ gửi
// Last-Event-ID lúc reconnect; server replay từ ring buffer hoặc thay bằng
// event snapshot khi không replay được (semantics src/api/pipeline/events.ts).
// Client chỉ áp event: snapshot thay TOÀN BỘ state (guard regress — không
// replay gì sau snapshot), còn lại patch tăng dần.
//
// EventSource không đi qua Eden (fetch API không có event-stream client) —
// shapes payload dưới đây mirror src/api/pipeline/events.ts tại biên này;
// đổi shape bên server phải cập nhật tương ứng (SSE là exception có chủ ý,
// như /media bytes cho <video>).
import { useEffect, useRef } from 'react'

export type EventSnapshot = {
	projectId: string
	active: boolean
	startedAt: string | null
	gates: { termbase: GateStateView; subs: GateStateView }
	stages: Array<{ stageId: string; status: string; phase: string | null; error: boolean }>
}

export type GateStateView = 'awaiting-review' | 'approved' | null

export type PipelineEvent =
	| { type: 'stage'; payload: { stageId: string; status?: string; phase?: string | null; progress?: number; error?: boolean } }
	| { type: 'log'; payload: { stageId: string; line: string } }
	// state null: gate reset về "chưa tới lượt" (re-run v2 đè subtree chứa stage
	// giữ gate) — mirror BusEvent gate payload server-side
	| { type: 'gate'; payload: { gateId: 'termbase' | 'subs'; state: GateStateView } }
	| { type: 'pipeline'; payload: { active: boolean; startedAt?: string } }
	// Re-run v2 reset EAGER subtree — payload mirror server-side ĐÚNG 1 event/
	// re-run; client xoá logs + progress của stageIds từ event này (handler —
	// ticket 03; listener đã đăng ký ở đây để không bỏ sót event khi replay)
	| { type: 'reset'; payload: { stageIds: string[] } }

const EVENT_TYPES = ['snapshot', 'stage', 'log', 'gate', 'pipeline', 'reset'] as const

// Trạng thái kết nối SSE cho badge header: connecting = EventSource đang nối /
// tự reconnect (browser giữ Last-Event-ID), live = đã nối, offline = EventSource
// bỏ cuộc (readyState CLOSED — không tự nối lại).
export type SseStatus = 'connecting' | 'live' | 'offline'

export function usePipelineEvents(
	projectId: string,
	handlers: {
		onSnapshot: (snapshot: EventSnapshot) => void
		onEvent: (event: PipelineEvent) => void
		onStatus: (status: SseStatus) => void
	}
) {
	// Handlers ở ref — EventSource mở 1 lần per project, không tái tạo khi
	// caller render lại với callback identity mới (re-render mỗi event).
	const handlersRef = useRef(handlers)
	handlersRef.current = handlers

	useEffect(() => {
		handlersRef.current.onStatus('connecting')
		const source = new EventSource(`/api/projects/${projectId}/events`)
		source.onopen = () => handlersRef.current.onStatus('live')
		source.onerror = () =>
			handlersRef.current.onStatus(source.readyState === EventSource.CLOSED ? 'offline' : 'connecting')
		for (const type of EVENT_TYPES) {
			source.addEventListener(type, (raw) => {
				try {
					const payload = JSON.parse((raw as MessageEvent).data)
					if (type === 'snapshot') handlersRef.current.onSnapshot(payload as EventSnapshot)
					else handlersRef.current.onEvent({ type, payload } as PipelineEvent)
				} catch {
					// payload hỏng — bỏ qua event, snapshot kế tiếp sẽ kéo state về đúng
				}
			})
		}
		return () => source.close()
	}, [projectId])
}
