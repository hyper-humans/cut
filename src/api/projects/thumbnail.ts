// Thumbnail của Project (spec: POST /api/projects/:id/thumbnail) — ảnh client
// tự sinh lúc tạo (GLOSSARY: Thumbnail); server không processing, chỉ ghi đè
// bytes vào PROJECTS_DIR/<id>/thumbnail.jpg.
import { Elysia } from 'elysia'

import { findProjectRow, thumbnailPath } from '../shared/project-storage'

export const projectsThumbnail = new Elysia({ name: 'projects-thumbnail' }).post(
	'/projects/:id/thumbnail',
	async ({ params, request, status }) => {
		// Project chưa tồn tại (hoặc id sai shape uuid) → 404 (spec; guard chung
		// project-storage — chặn sớm trước khi đụng disk, không echo path)
		if (!(await findProjectRow(params.id))) return status(404)

		// Body là jpeg bytes nhị phân — không parse, đọc thẳng từ request
		const bytes = Buffer.from(await request.arrayBuffer())
		await Bun.write(thumbnailPath(params.id), bytes)
		return status(204)
	},
	{
		// Không parse body (như files-thumbnail) — bytes đến nguyên vẹn
		parse: 'none'
	}
)
