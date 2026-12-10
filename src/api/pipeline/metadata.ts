// GET /api/projects/:id/metadata — MetadataFile typed (duration/resolution
// cho UI header). Nguồn truth artifact metadata.json do demux ghi — chưa có
// (demux chưa chạy) → 404. Lỗi: 404 project — guard chung project-storage.
import { Elysia } from 'elysia'

import { findProjectRow } from '../shared/project-storage'
import { readMetadata } from './artifacts'

export const metadataGet = new Elysia({ name: 'metadata-get' }).get(
	'/projects/:id/metadata',
	async ({ params, status }) => {
		if (!(await findProjectRow(params.id))) return status(404)
		const metadata = await readMetadata(params.id)
		if (!metadata) return status(404)
		return metadata
	}
)
