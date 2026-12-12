// POST /api/projects/:id/stages/:stageId/stop — Stop 1 stage đang chạy (ticket
// pipeline-run-controls 01): set cancel flag + kill process con qua pid đã lưu,
// finalize `stopped` (không error file), xoá outputs nửa vời. Lỗi: 404 project;
// 400 stageId lạ; 409 stage không đang running. Thành công trả snapshot.
import { Elysia } from 'elysia'

import { findProjectRow } from '../shared/project-storage'
import { buildSnapshot, stopStage } from './engine'
import { STAGE_IDS, type StageId } from './graph'

export const stageStop = new Elysia({ name: 'stage-stop' }).post(
	'/projects/:id/stages/:stageId/stop',
	async ({ params, status }) => {
		if (!(await findProjectRow(params.id))) return status(404)
		// stageId lạ → 400 (không phải 404 — giá trị sai shape input, như stage-run)
		if (!STAGE_IDS.includes(params.stageId as StageId)) {
			return status(400, { error: `unknown stageId — hợp lệ: ${STAGE_IDS.join(', ')}` })
		}
		const result = await stopStage(params.id, params.stageId as StageId)
		if (!result.ok) {
			if (result.reason === 'not-found') return status(404)
			return status(409, { error: 'stage is not running' })
		}
		return buildSnapshot(params.id)
	}
)
