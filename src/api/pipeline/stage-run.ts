// POST /api/projects/:id/stages/:stageId/run — re-run 1 stage (spec effort §9):
// mark ready + evaluate; engine dispatch nếu stage thực sự chạy được. Lỗi:
// 404 project; 400 stageId lạ; 409 run active.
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
						? 'pipeline run already active for this project'
						: 'project is still uploading'
			})
		}
		return buildSnapshot(params.id)
	}
)
