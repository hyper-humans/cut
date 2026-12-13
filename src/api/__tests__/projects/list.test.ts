import { eq } from 'drizzle-orm'
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Seam đã duyệt (ticket 03): HTTP seam — api.handle(new Request(...)),
// PROJECTS_DIR → temp dir, DB dev thật + cleanup row mình tạo (không TRUNCATE —
// DB dev dùng chung với agent khác đang chạy song song).
process.env.PROJECTS_DIR = mkdtempSync(join(tmpdir(), 'hypercut-projects-list-'))

import { db } from '../../../db'
import { projects, stageStates, type NewProject, type Project } from '../../../db/schema'
import { api } from '@api/index'

// Chỉ cleanup row mình tạo — delete by id
const createdIds: string[] = []

afterAll(async () => {
	for (const id of createdIds) await db.delete(projects).where(eq(projects.id, id))
	// GET đọc-only không đụng disk; dọn temp dir cho gọn
	rmSync(process.env.PROJECTS_DIR!, { recursive: true, force: true })
})

// Tên unique (uuid prefix) để không đụng data của agent khác trên DB dev dùng chung
async function seedProject(values: NewProject): Promise<Project> {
	const [row] = await db.insert(projects).values(values).returning()
	createdIds.push(row.id)
	return row
}

// GET /api/projects (spec): order createdAt desc, không pagination,
// shape { id, name, status, createdAt } — không ownerId.
describe('GET /api/projects', () => {
	test('order createdAt desc, không pagination', async () => {
		// Insert lộn xộn ngày để order phải tự sắp
		const jan = await seedProject({
			name: 'zz-projects-list-jan',
			status: 'ready',
			createdAt: new Date('2026-01-01T00:00:00Z')
		})
		const mar = await seedProject({
			name: 'zz-projects-list-mar',
			status: 'ready',
			createdAt: new Date('2026-03-01T00:00:00Z')
		})
		const feb = await seedProject({
			name: 'zz-projects-list-feb',
			status: 'ready',
			createdAt: new Date('2026-02-01T00:00:00Z')
		})

		const res = await api.handle(new Request('http://localhost/api/projects'))

		expect(res.status).toBe(200)
		const rows = (await res.json()) as Array<{ id: string }>
		const ours = rows.filter((r) => createdIds.includes(r.id))
		expect(ours.map((r) => r.id)).toEqual([mar.id, feb.id, jan.id])
	})

	test('shape đủ cột theo spec, KHÔNG chứa ownerId', async () => {
		const project = await seedProject({
			name: 'zz-projects-list-đủ-cột',
			status: 'uploading',
			createdAt: new Date('2026-06-01T12:00:00Z')
		})

		const res = await api.handle(new Request('http://localhost/api/projects'))

		expect(res.status).toBe(200)
		const rows = (await res.json()) as Array<Record<string, unknown>>
		const row = rows.find((r) => r.id === project.id)
		expect(row).toBeDefined()
		expect(row!.id).toBe(project.id)
		expect(row!.name).toBe('zz-projects-list-đủ-cột')
		expect(row!.status).toBe('uploading')
		expect(row!.createdAt).toBe('2026-06-01T12:00:00.000Z')
		// ownerId là lỗ cắm auth — v1 luôn null, vô nghĩa với client → loại khỏi response
		expect('ownerId' in row!).toBe(false)
	})

	// ticket pipeline-ui 02 §4 — field tổng hợp đủ cho badge 5 trạng thái web-side
	test('pipeline summary per project: counts từ stage_states, zeros khi chưa chạy', async () => {
		const withStages = await seedProject({
			name: 'zz-projects-list-pipeline',
			status: 'ready',
			createdAt: new Date('2026-07-01T00:00:00Z')
		})
		const withoutStages = await seedProject({
			name: 'zz-projects-list-pipeline-trống',
			status: 'ready',
			createdAt: new Date('2026-08-01T00:00:00Z')
		})
		// stageId literal từ STAGE_IDS (graph.ts) — 2 done + 1 skipped tính vào
		// stagesDone, 1 failed, còn lại pending; KHÔNG có run active
		await db.insert(stageStates).values([
			{ projectId: withStages.id, stageId: 'demux', status: 'done' },
			{ projectId: withStages.id, stageId: 'separate', status: 'done' },
			{ projectId: withStages.id, stageId: 'transcribe', status: 'skipped' },
			{ projectId: withStages.id, stageId: 'translate', status: 'failed', phase: 'execute' },
			{ projectId: withStages.id, stageId: 'extract_terms', status: 'pending' }
		])

		const res = await api.handle(new Request('http://localhost/api/projects'))

		expect(res.status).toBe(200)
		const rows = (await res.json()) as Array<{ id: string; pipeline: Record<string, unknown> }>
		const ours = rows.filter((r) => createdIds.includes(r.id))
		expect(ours.find((r) => r.id === withStages.id)!.pipeline).toEqual({
			active: false,
			failed: 1,
			stopped: 0,
			awaitingGate: 0,
			stagesDone: 3,
			stagesTotal: 11
		})
		expect(ours.find((r) => r.id === withoutStages.id)!.pipeline).toEqual({
			active: false,
			failed: 0,
			stopped: 0,
			awaitingGate: 0,
			stagesDone: 0,
			stagesTotal: 11
		})
	})
})
