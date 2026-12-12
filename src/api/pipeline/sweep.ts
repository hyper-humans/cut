// Startup sweep (spec effort §8 + pipeline-run-controls 01): server restart
// giữa Run = mọi stage_states status 'running' lúc start là process chết/mồ côi
// → mark `stopped` (restart ≡ stop của user — cùng semantics, KHÔNG error file
// "interrupted" như model cũ). pid còn sống (kill(pid, 0) ok) → SIGTERM → chờ
// thoát (poll 100ms, tối đa 5s) → SIGKILL (killByPid — spawn.ts). Chạy TRƯỚC
// .listen (src/index.ts, cùng khối fail-fast) — client nối vào thấy trạng thái
// đã dọn. Chạy lại stage = re-run tường minh.
import { and, eq } from 'drizzle-orm'

import { db } from '../../db'
import { stageStates } from '../../db/schema'
import { killByPid } from './spawn'

// Trả số row đã sweep (để log khi start)
export async function sweepInterruptedStages(): Promise<number> {
	const stale = await db.select().from(stageStates).where(eq(stageStates.status, 'running'))
	let swept = 0
	for (const row of stale) {
		if (row.pid !== null) await killByPid(row.pid)
		await db
			.update(stageStates)
			.set({ status: 'stopped', phase: null, pid: null, updatedAt: new Date() })
			.where(and(eq(stageStates.projectId, row.projectId), eq(stageStates.stageId, row.stageId)))
		swept++
	}
	return swept
}
