// Startup sweep (spec effort §8): server restart giữa Run = mọi stage_states
// status 'running' lúc start là process chết/mồ côi → mark `failed` phase
// 'interrupted' + ghi errors/<stageId>.json. pid còn sống (kill(pid, 0) ok) →
// SIGTERM → chờ thoát (poll 100ms, tối đa 5s) → SIGKILL. Chạy TRƯỚC .listen
// (src/index.ts, cùng khối fail-fast) — client nối vào thấy trạng thái đã dọn.
import { and, eq } from 'drizzle-orm'

import { db } from '../../db'
import { stageStates } from '../../db/schema'
import { writeStageError } from './artifacts'
import type { StageId } from './graph'

const TERMINATE_GRACE_MS = 5000
const POLL_INTERVAL_MS = 100

// pid còn sống → SIGTERM → chờ thoát → SIGKILL nếu vẫn trơ ra
async function terminateOrphan(pid: number): Promise<void> {
	let alive: boolean
	try {
		process.kill(pid, 0) // signal 0 = probe tồn tại
		alive = true
	} catch {
		return // ESRCH — đã chết, không còn gì để kill
	}
	if (!alive) return
	try {
		process.kill(pid, 'SIGTERM')
	} catch {
		return // không kill được (quyền) — bỏ qua, vẫn mark failed
	}
	const deadline = Date.now() + TERMINATE_GRACE_MS
	while (Date.now() < deadline) {
		await Bun.sleep(POLL_INTERVAL_MS)
		try {
			process.kill(pid, 0)
		} catch {
			return // đã thoát sau SIGTERM
		}
	}
	try {
		process.kill(pid, 'SIGKILL')
	} catch {
		// đã chết giữa chừng — bỏ qua
	}
}

// Trả số row đã sweep (để log khi start)
export async function sweepInterruptedStages(): Promise<number> {
	const stale = await db.select().from(stageStates).where(eq(stageStates.status, 'running'))
	let swept = 0
	for (const row of stale) {
		if (row.pid !== null) await terminateOrphan(row.pid)
		await db
			.update(stageStates)
			.set({ status: 'failed', phase: 'interrupted', pid: null, updatedAt: new Date() })
			.where(and(eq(stageStates.projectId, row.projectId), eq(stageStates.stageId, row.stageId)))
		await writeStageError(row.projectId, row.stageId as StageId, {
			phase: 'interrupted',
			message: 'server restarted mid-run',
			detail: { stageId: row.stageId }
		})
		swept++
	}
	return swept
}
