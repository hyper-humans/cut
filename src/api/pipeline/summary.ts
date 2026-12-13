// Tổng hợp pipeline per project cho list badge (ticket pipeline-ui 02 §4) —
// đủ cho badge web-side tự derive, không over-build. Nguồn: stage_states (DB) +
// activeRuns (engine) + cột gate trên projects. stagesDone đếm 'done' +
// 'skipped': skipped là kết thúc thành công (outputs tắt) — không tính thì badge
// kẹt trạng thái dở dang vĩnh viễn dù pipeline đã xong. `stopped` đếm RIÊNG
// khỏi failed (pipeline-run-controls 02): stopped chết chủ ý (Stop all /
// restart sweep — không error file) → badge "Tạm dừng", không phải "Lỗi".
// `awaitingGate` đếm gate đang 'awaiting-review' → badge "Chờ duyệt".
import { inArray } from 'drizzle-orm'

import { db } from '../../db'
import { projects, stageStates } from '../../db/schema'
import { activeRunExists } from './engine'
import { STAGE_IDS } from './graph'

export interface PipelineSummary {
	active: boolean
	failed: number
	stopped: number
	awaitingGate: number
	stagesDone: number
	stagesTotal: number
}

export async function summarizePipelines(projectIds: string[]): Promise<Map<string, PipelineSummary>> {
	if (projectIds.length === 0) return new Map()
	const rows = await db
		.select({ projectId: stageStates.projectId, status: stageStates.status })
		.from(stageStates)
		.where(inArray(stageStates.projectId, projectIds))
	const counts = new Map(projectIds.map((id) => [id, { failed: 0, stopped: 0, done: 0 }]))
	for (const row of rows) {
		const count = counts.get(row.projectId)
		if (!count) continue
		if (row.status === 'failed') count.failed++
		else if (row.status === 'stopped') count.stopped++
		else if (row.status === 'done' || row.status === 'skipped') count.done++
	}
	// Gate sống trên row projects (null = chưa tới lượt) — 1 query riêng rẻ
	const gateRows = await db
		.select({ id: projects.id, termbaseGate: projects.termbaseGate, subsGate: projects.subsGate })
		.from(projects)
		.where(inArray(projects.id, projectIds))
	const awaitingOf = new Map(
		gateRows.map((r) => [
			r.id,
			(r.termbaseGate === 'awaiting-review' ? 1 : 0) + (r.subsGate === 'awaiting-review' ? 1 : 0)
		])
	)
	const summaries = new Map<string, PipelineSummary>()
	for (const [id, count] of counts) {
		summaries.set(id, {
			active: activeRunExists(id),
			failed: count.failed,
			stopped: count.stopped,
			awaitingGate: awaitingOf.get(id) ?? 0,
			stagesDone: count.done,
			stagesTotal: STAGE_IDS.length
		})
	}
	return summaries
}
