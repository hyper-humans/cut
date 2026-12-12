// Event bus in-memory của pipeline (spec effort §6 + ADR 0002): per-project
// subscriber set + ring buffer ~1000 events; event id nguyên tăng dần per
// project (in-memory counter — reset khi restart server; client nối lại với
// Last-Event-ID lớn hơn counter → coi như không replay, nhận snapshot mới).
// Events KHÔNG persist v1. Pure module — không db, không Elysia.
import type { GateState, StageStatus } from '../../db/schema'
import type { GateId } from './types'

// ── Event types + payloads (bảng spec §6) ───────────────────────────────────

export interface SnapshotPayload {
	projectId: string
	active: boolean
	// Lúc bắt đầu run đang active (engine activeRuns giữ sẵn) — null khi không
	// active; run done không giữ, UI xấp xỉ elapsed từ updatedAt range
	startedAt: string | null
	gates: { termbase: GateState | null; subs: GateState | null }
	stages: Array<{ stageId: string; status: StageStatus; phase: string | null; error: boolean }>
}

export type BusEvent =
	| { id: number; type: 'snapshot'; payload: SnapshotPayload }
	| {
			id: number
			type: 'stage'
			// error flag đi qua 3 publish point (fail → true; xoá error lúc re-run bắt
			// đầu / thành công → false) — UI bật/tắt error box live không cần refresh
			payload: { stageId: string; status?: StageStatus; phase?: string | null; progress?: number; error?: boolean }
	  }
	| { id: number; type: 'log'; payload: { stageId: string; line: string } }
	// state null: gate reset về "chưa tới lượt" (re-run v2 đè subtree chứa stage
	// giữ gate — review cũ áp cho artifacts đã xoá, vô nghĩa)
	| { id: number; type: 'gate'; payload: { gateId: GateId; state: GateState | null } }
	| { id: number; type: 'pipeline'; payload: { active: boolean; startedAt?: string } }
	// Re-run v2 (pipeline-run-controls 02): reset EAGER subtree — publish ĐÚNG 1
	// event/reset mỗi lượt re-run, stageIds = subtree bị reset (kể cả stage re-run).
	// Client xoá logs + progress của các stage này; idempotent + replay-safe
	// (ring buffer replay lại đúng event, handler phải không gây side-effect kép).
	| { id: number; type: 'reset'; payload: { stageIds: string[] } }

export type BusListener = (event: BusEvent) => void

// ── Bus state ───────────────────────────────────────────────────────────────

const RING_BUFFER_SIZE = 1000

interface ProjectBus {
	counter: number
	buffer: BusEvent[] // ring — evict oldest khi vượt RING_BUFFER_SIZE
	subscribers: Set<BusListener>
}

const buses = new Map<string, ProjectBus>()

function busOf(projectId: string): ProjectBus {
	let bus = buses.get(projectId)
	if (!bus) {
		bus = { counter: 0, buffer: [], subscribers: new Set() }
		buses.set(projectId, bus)
	}
	return bus
}

// ── Publish: id tự gán + push buffer + fan-out ──────────────────────────────

export function publish(
	projectId: string,
	type: BusEvent['type'],
	payload: BusEvent['payload']
): BusEvent {
	const bus = busOf(projectId)
	const event = { id: ++bus.counter, type, payload } as BusEvent
	bus.buffer.push(event)
	if (bus.buffer.length > RING_BUFFER_SIZE) bus.buffer.shift()
	for (const listener of bus.subscribers) {
		try {
			listener(event)
		} catch (error) {
			// 1 subscriber hỏng không được làm rơi publisher (stage đang chạy)
			console.error('[events] subscriber listener threw:', error)
		}
	}
	return event
}

// ── Subscribe: replay từ buffer (id > fromId) + live ────────────────────────
// fromId undefined → chỉ live (client không có Last-Event-ID → SSE tự gửi
// snapshot trước rồi mới subscribe live). fromId >= counter (server restart)
// hoặc buffer đã evict event cần replay → SSE layer (projects/events.ts) gửi
// snapshot VÀ subscribe lại với undefined — snapshot THAY THẾ replay, không
// bao giờ replay phần buffer cũ sau snapshot (client sẽ regress trạng thái).

export function subscribe(projectId: string, fromId: number | undefined, listener: BusListener): () => void {
	const bus = busOf(projectId)
	if (fromId !== undefined && fromId < bus.counter) {
		// Buffer có thể đã evict phần đầu — chỉ replay những event còn trong buffer
		for (const event of bus.buffer) {
			if (event.id > fromId) listener(event)
		}
	}
	bus.subscribers.add(listener)
	return () => {
		bus.subscribers.delete(listener)
	}
}

// ── Replay eligibility (SSE connect với header Last-Event-ID) ───────────────

// Counter hiện tại của project — SSE dùng làm id cho event snapshot tổng hợp
export function currentCounter(projectId: string): number {
	return buses.get(projectId)?.counter ?? 0
}

// True nếu mọi event sau `fromId` vẫn còn trong buffer (replay trọn vẹn):
// - fromId > counter → server đã restart (counter reset) → KHÔNG replay, client
//   nhận snapshot mới (spec §6)
// - buffer đã evict event fromId+1 → có gap → snapshot
// - fromId === counter → không miss gì → live subscription là đủ
export function canReplayFrom(projectId: string, fromId: number): boolean {
	const bus = buses.get(projectId)
	if (!bus) return fromId <= 0 // chưa có bus: counter 0 — fromId <= 0 là đủ
	const { counter, buffer } = bus
	if (fromId > counter) return false
	if (fromId === counter) return true
	if (buffer.length === 0) return false // fromId < counter mà buffer trống → gap
	return buffer[0].id <= fromId + 1
}

// ── Test seam — xoá sạch bus state giữa các test (bus là module-level state) ─

export function clearProjectBusForTests(): void {
	buses.clear()
}
