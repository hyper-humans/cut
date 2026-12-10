import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import * as path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'

import { db } from '../../../db'
import { projects } from '../../../db/schema'
import { api } from '@api/index'
import { projectDirPath } from '@api/shared/project-storage'

// Seam đã duyệt (ticket 03): HTTP seam qua api.handle — PROJECTS_DIR trỏ sang
// temp dir, DB thật + chỉ xoá đúng row mình tạo (DB chia sẻ với agents khác).
let projectsDir = ''

beforeAll(async () => {
	projectsDir = await mkdtemp(path.join('/tmp', 'hypercut-projects-delete-'))
	process.env.PROJECTS_DIR = projectsDir
})

afterAll(async () => {
	await rm(projectsDir, { recursive: true, force: true })
})

let createdIds: string[] = []

afterEach(async () => {
	for (const id of createdIds) {
		await db.delete(projects).where(eq(projects.id, id))
	}
	createdIds = []
})

async function insertProjectRow(name: string): Promise<string> {
	const id = randomUUID()
	await db.insert(projects).values({ id, name, status: 'ready' })
	createdIds.push(id)
	return id
}

async function exists(p: string): Promise<boolean> {
	try {
		await stat(p)
		return true
	} catch {
		return false
	}
}

async function deleteRequest(id: string): Promise<Response> {
	return api.handle(new Request(`http://localhost/api/projects/${id}`, { method: 'DELETE' }))
}

// DELETE project (spec: DELETE /api/projects/:id): row là source of truth — xoá
// row TRƯỚC, rồi rm -rf project dir best-effort; lỗi rm bất kỳ vẫn 204 để UI
// không kẹt vì dir mồ côi.
describe('DELETE /api/projects/:id', () => {
	test('row + project dir trên disk → 204 và cả hai biến mất', async () => {
		const id = await insertProjectRow('zz-projects-delete-có-dir')
		await Bun.write(path.join(projectDirPath(id), 'input.mp4'), 'video-bytes')

		const res = await deleteRequest(id)

		expect(res.status).toBe(204)
		expect(await res.text()).toBe('') // 204 không body
		expect(await exists(projectDirPath(id))).toBe(false)
		// Row biến mất — kiểm chứng qua interface: DELETE lần nữa phải 404
		expect((await deleteRequest(id)).status).toBe(404)
	})

	test('chỉ có row (project dir đã mất thủ công) → vẫn 204 + warn, không crash', async () => {
		const id = await insertProjectRow('zz-projects-delete-dir-mồ-côi')
		// Manual spy — mock(console, 'warn') của bun:test không intercept được
		// console (host-bound method), spy thay thế trực tiếp mới bắt được call
		const originalWarn = console.warn
		let warnCalls = 0
		console.warn = () => {
			warnCalls++
		}

		try {
			const res = await deleteRequest(id)

			expect(res.status).toBe(204)
			expect((await deleteRequest(id)).status).toBe(404)
			// ENOENT không nuốt im lặng — phải rơi vào warn (spec: log warn, vẫn 204)
			expect(warnCalls).toBeGreaterThanOrEqual(1)
		} finally {
			console.warn = originalWarn
		}
	})

	test('row không tồn tại (uuid hợp lệ) → 404', async () => {
		const res = await deleteRequest(randomUUID())

		expect(res.status).toBe(404)
	})

	test('id sai shape (không phải uuid) → 404, không ném lỗi pg', async () => {
		const res = await deleteRequest('abc')

		expect(res.status).toBe(404)
	})
})
