// POST /api/projects/:id/pipeline/stop-all — Stop MỌI stage đang running (ticket
// pipeline-run-controls 01; nút Stop all trên header UI). Không có gì chạy →
// no-op vô hại (vẫn 200 snapshot). Lỗi: 404 project. Thành công trả snapshot.
import { Elysia } from 'elysia'

import { findProjectRow } from '../shared/project-storage'
import { buildSnapshot, stopAllStages } from './engine'

export const pipelineStopAll = new Elysia({ name: 'pipeline-stop-all' }).post(
	'/projects/:id/pipeline/stop-all',
	async ({ params, status }) => {
		if (!(await findProjectRow(params.id))) return status(404)
		const result = await stopAllStages(params.id)
		if (!result.ok) return status(404)
		return buildSnapshot(params.id)
	}
)
