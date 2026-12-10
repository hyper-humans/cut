// SSE endpoint GET /api/projects/:id/events (spec effort §6): text/event-stream
// qua ReadableStream native Bun — KHÔNG thêm dependency. Connect: có header
// Last-Event-ID + buffer trọn vẹn → replay từ buffer (id > lastEventId);
// không/không replay được (restart, buffer evict) → event `snapshot` (id =
// counter hiện tại) THAY THẾ replay — không replay gì sau snapshot;
// heartbeat comment `: ping` mỗi 15 s; đóng sạch khi client abort; project
// không tồn tại → 404 TRƯỚC khi mở stream.
import { Elysia } from 'elysia'

import { findProjectRow } from '../shared/project-storage'
import { buildSnapshot } from '../pipeline/engine'
import { canReplayFrom, currentCounter, subscribe, type BusEvent } from '../pipeline/events'

// Format 1 event: `id: <n>\nevent: <type>\ndata: <json>\n\n`
function sseFormat(event: BusEvent): string {
	return `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event.payload)}\n\n`
}

const HEARTBEAT_MS = 15_000

function createEventStream(projectId: string, lastEventId: number | undefined, signal: AbortSignal): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder()
	// Dọn dẹp dùng chung — abort (client ngắt kết nối) hay stream.cancel() đều qua đây
	let cleanup: () => void = () => {}

	return new ReadableStream<Uint8Array>({
		async start(controller) {
			let closed = false
			let unsubscribe: (() => void) | null = null
			let heartbeat: ReturnType<typeof setInterval> | null = null

			cleanup = () => {
				if (closed) return
				closed = true
				if (heartbeat !== null) clearInterval(heartbeat)
				unsubscribe?.()
				try {
					controller.close()
				} catch {
					// đã close/errored — bỏ qua
				}
			}

			const send = (chunk: string) => {
				if (closed) return
				try {
					controller.enqueue(encoder.encode(chunk))
				} catch {
					cleanup() // enqueue hỏng = client đã đi rồi
				}
			}

			signal.addEventListener('abort', cleanup, { once: true })

			// Snapshot khi không có Last-Event-ID hoặc không replay được; id của
			// snapshot = counter hiện tại — client reconnect sau đó replay đúng phần
			// mới (snapshot đại diện trạng thái tới thời điểm counter này).
			// Snapshot THAY THẾ replay (spec §6): replay được → buffer trọn vẹn, ko
			// snapshot; không replay được (restart/evict) → snapshot và KHÔNG replay
			// phần buffer còn lại — events cũ hơn snapshot chen sau sẽ regress client.
			const canReplay = lastEventId !== undefined && canReplayFrom(projectId, lastEventId)
			if (!canReplay) {
				const snapshot = await buildSnapshot(projectId)
				if (snapshot) {
					send(sseFormat({ id: currentCounter(projectId), type: 'snapshot', payload: snapshot }))
				}
			}

			if (closed) return // client abort ngay trong lúc build snapshot

			// Replay (chỉ khi buffer trọn vẹn) + live
			unsubscribe = subscribe(projectId, canReplay ? lastEventId : undefined, (event) => send(sseFormat(event)))

			heartbeat = setInterval(() => send(': ping\n\n'), HEARTBEAT_MS)
		},
		// Client ngắt stream (đóng kết nối) — dọn sạch listener + heartbeat
		cancel() {
			cleanup()
		}
	})
}

export const projectsEvents = new Elysia({ name: 'projects-events' }).get(
	'/projects/:id/events',
	async ({ params, request, status }) => {
		// 404 trước khi mở stream (spec §6)
		if (!(await findProjectRow(params.id))) return status(404)

		const raw = request.headers.get('last-event-id')
		const lastEventId = raw !== null && /^\d+$/.test(raw) ? Number(raw) : undefined

		const stream = createEventStream(params.id, lastEventId, request.signal)
		return new Response(stream, {
			headers: {
				'content-type': 'text/event-stream',
				'cache-control': 'no-cache',
				connection: 'keep-alive'
			}
		})
	}
)
