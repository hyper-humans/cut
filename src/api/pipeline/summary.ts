// Tổng hợp pipeline per project cho list badge (ticket pipeline-ui 02 §4) —
// đủ cho badge web-side tự derive, không over-build. Nguồn: stage_states (DB) +
// activeRuns (engine). stagesDone đếm 'done' + 'skipped': skipped là kết thúc
// thành công (outputs tắt) — không tính thì badge kẹt trạng thái dở dang vĩnh
// viễn dù pipeline đã xong. `stopped` đếm riêng (pipeline-run-controls 02):
// nhóm "cần chú ý" của badge gồm failed + stopped — stopped không phải failed
// (chết chủ ý, không error file).
import { inArray } from 'drizzle-orm'

import { db } from '../../db'
import { stageStates } from '../../db/schema'
import { activeRunExists } from './engine'
import { STAGE_IDS } from './graph'

export interface PipelineSummary {
	active: boolean
	failed: number
	stopped: number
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
	const summaries = new Map<string, PipelineSummary>()
	for (const [id, count] of counts) {
		summaries.set(id, {
			active: activeRunExists(id),
			failed: count.failed,
			stopped: count.stopped,
			stagesDone: count.done,
			stagesTotal: STAGE_IDS.length
		})
	}
	return summaries
}
