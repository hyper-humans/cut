// Follow decision v2 (pipeline-run-controls 03 — spec Q7), tách pure để test
// trực tiếp: follow bật khi selected đang running; selected done → chỉ nhảy
// sang stage running BẮT ĐẦU SAU nó. Mốc "sau" = thứ tự các stage-start event
// client quan sát được (không cần timestamp server — event SSE đổ về tuần tự,
// replay từ ring buffer cũng giữ thứ tự đó). Running cũ ở nhánh song song
// (start trước selected) không hút selection; selected failed/stopped giữ
// nguyên để đọc error.
//
// Book thứ tự start sống ở hook (ref) — ghi qua noteStageStatus cho từng
// `stage` event + reconcile cả snapshot (REST lần đầu / SSE snapshot thay
// state): stage đang running chưa có seq → nhận seq mới theo thứ tự mảng.
// Re-run một stage done → nó running LẦN NỮA → seq MỚI (start event mới) —
// điều này làm selected done cũ có thể bị running "trước đó" vượt lên.

export interface StageLike {
	stageId: string
	status: string
}

export interface StartOrder {
	// stageId → seq tăng dần theo thứ tự start event client đã thấy
	order: Map<string, number>
	counter: number
	// Stage đang running theo quan sát gần nhất — chốt transition running để
	// snapshot reconcile không cấp seq lại cho stage vẫn đang chạy
	runningSeen: Set<string>
}

export function createStartOrder(): StartOrder {
	return { order: new Map(), counter: 0, runningSeen: new Set() }
}

// Ghi 1 quan sát status (từ `stage` event — status undefined là event
// progress-only, không đụng book; hoặc từ snapshot qua loop reconcile)
export function noteStageStatus(state: StartOrder, stageId: string, status: string | undefined): void {
	if (status === undefined) return
	if (status === 'running') {
		if (state.runningSeen.has(stageId)) return
		state.runningSeen.add(stageId)
		state.counter += 1
		state.order.set(stageId, state.counter)
		return
	}
	state.runningSeen.delete(stageId)
}

export function nextFollowJump(
	state: StartOrder,
	args: { following: boolean; selectedStageId: string; stages: StageLike[] }
): string | null {
	if (!args.following) return null
	const selected = args.stages.find((s) => s.stageId === args.selectedStageId)
	// Chỉ nhảy khi selected VỪA xong thành done (running = vẫn bám;
	// failed/stopped giữ selection; pending = đang chờ re-run)
	if (!selected || selected.status !== 'done') return null
	const selectedSeq = state.order.get(args.selectedStageId)
	if (selectedSeq === undefined) return null
	// Ứng viên: stage đang running với start seq SAU selected — lấy start sớm
	// nhất ("step running kế"); running không có mốc (chưa từng quan sát) bỏ qua
	// thay vì đoán thứ tự
	let jumpTo: string | null = null
	let jumpSeq = Number.POSITIVE_INFINITY
	for (const s of args.stages) {
		if (s.status !== 'running') continue
		const seq = state.order.get(s.stageId)
		if (seq === undefined || seq <= selectedSeq) continue
		if (seq < jumpSeq) {
			jumpSeq = seq
			jumpTo = s.stageId
		}
	}
	return jumpTo
}
