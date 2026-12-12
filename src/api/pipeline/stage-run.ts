// POST /api/projects/:id/stages/:stageId/run — re-run 1 stage (v2 — pipeline-
// run-controls 02): guard 409 khi BẤT KỶ stage đang running (message liệt kê
// danh sách) hoặc project đang uploading; ok → engine reset EAGER subtree
// (pending + xoá artifacts/error logs, gate subtree → null) + 1 event `reset`
// + mở run + dispatch. Lỗi: 404 project; 400 stageId lạ; 409 running/uploading.
import { Elysia } from 'elysia'

import { findProjectRow } from '../shared/project-storage'
import { buildSnapshot, runStage } from './engine'
import { STAGE_IDS, type StageId } from './graph'

export const stageRun = new Elysia({ name: 'stage-run' }).post(
	'/projects/:id/stages/:stageId/run',
	async ({ params, status }) => {
		if (!(await findProjectRow(params.id))) return status(404)
		// stageId lạ → 400 (không phải 404 — giá trị sai shape input, spec §9)
		if (!STAGE_IDS.includes(params.stageId as StageId)) {
			return status(400, { error: `unknown stageId — hợp lệ: ${STAGE_IDS.join(', ')}` })
		}
		const result = await runStage(params.id, params.stageId as StageId)
		if (!result.ok) {
			if (result.reason === 'not-found') return status(404)
			return status(409, {
				error:
					result.reason === 'active'
						? result.runningStages && result.runningStages.length > 0
							? `stages currently running: ${result.runningStages.join(', ')}`
							: 'pipeline run already active for this project'
						: 'project is still uploading'
			})
		}
		return buildSnapshot(params.id)
	}
)
