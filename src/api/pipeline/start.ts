// POST /api/projects/:id/pipeline/start — evaluate + dispatch toàn đồ thị
// (spec effort §9). Lỗi: 404 không có project; 409 khi run active hoặc project
// đang uploading. Thành công trả snapshot hiện tại (status 200).
import { Elysia } from 'elysia'

import { findProjectRow } from '../shared/project-storage'
import { buildSnapshot, startPipeline } from './engine'

export const pipelineStart = new Elysia({ name: 'pipeline-start' }).post(
	'/projects/:id/pipeline/start',
	async ({ params, status }) => {
		// 404 trước khi đụng engine (guard chung project-storage)
		if (!(await findProjectRow(params.id))) return status(404)
		const result = await startPipeline(params.id)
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
