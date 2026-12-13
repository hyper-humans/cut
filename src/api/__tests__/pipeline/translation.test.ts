// Tests GET /api/projects/:id/translation (review panel của step translate):
// join transcript + translation per segmentId (timing + nguyên văn + literal +
// flags mềm server tính); 404 khi project không tồn tại / translation.json hoặc
// transcript.json chưa có (translate chưa chạy xong). Eden-typed qua `api`
// thật (api.handle). DB dev dùng chung — cleanup đúng rows mình tạo.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { eq, like } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { db } from '../../../db/index'
import { projects } from '../../../db/schema'
import { api } from '@api/index'

let tempDir: string
let runPrefix: string
const projectRowIds: string[] = []

beforeEach(async () => {
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-translation-'))
	process.env.PROJECTS_DIR = tempDir
	runPrefix = `hypercut-translation-${crypto.randomUUID().slice(0, 8)}-`
})

afterEach(async () => {
	for (const id of projectRowIds) await db.delete(projects).where(eq(projects.id, id))
	await db.delete(projects).where(like(projects.name, `${runPrefix}%`))
	projectRowIds.length = 0
	delete process.env.PROJECTS_DIR
	await rm(tempDir, { recursive: true, force: true })
})

const dirOf = (pid: string) => path.join(tempDir, pid)

async function put(pid: string, relPath: string, content: string): Promise<void> {
	const abs = path.join(dirOf(pid), relPath)
	await mkdir(path.dirname(abs), { recursive: true })
	await writeFile(abs, content)
}

async function makeProject(): Promise<string> {
	const [row] = await db
		.insert(projects)
		.values({ name: `${runPrefix}${crypto.randomUUID().slice(0, 8)}`, status: 'ready' })
		.returning()
	projectRowIds.push(row.id)
	return row.id
}

const getTranslation = (pid: string) =>
	api.handle(new Request(`http://localhost/api/projects/${pid}/translation`))

describe('GET /api/projects/:id/translation', () => {
	test('200 — join đúng: thứ tự + timing + source từ transcript, literal + flags mềm', async () => {
		const pid = await makeProject()
		await put(
			pid,
			'transcript.json',
			JSON.stringify({
				language: 'zh',
				duration: 60,
				segments: [
					{ id: 'seg-001', start: 0.28, end: 17.52, text: '星源古墟之内', speakerId: null, words: [] },
					{ id: 'seg-002', start: 55.14, end: 59.98, text: '生物战甲', speakerId: null, words: [] }
				]
			})
		)
		await put(
			pid,
			'translation.json',
			JSON.stringify({
				segments: [
					{ segmentId: 'seg-001', literal: 'Trong Tinh Nguyên Cổ Khư' },
					{ segmentId: 'seg-002', literal: 'nhưng lại始终.' }
				]
			})
		)
		const res = await getTranslation(pid)
		expect(res.status).toBe(200)
		const data = (await res.json()) as { segments: Array<Record<string, unknown>> }
		expect(data.segments).toEqual([
			{
				segmentId: 'seg-001',
				start: 0.28,
				end: 17.52,
				source: '星源古墟之内',
				literal: 'Trong Tinh Nguyên Cổ Khư',
				flags: []
			},
			{
				segmentId: 'seg-002',
				start: 55.14,
				end: 59.98,
				source: '生物战甲',
				literal: 'nhưng lại始终.',
				flags: ['FOREIGN_CHARS']
			}
		])
	})

	test('404 — translation.json chưa có (translate chưa chạy xong)', async () => {
		const pid = await makeProject()
		await put(
			pid,
			'transcript.json',
			JSON.stringify({ language: 'zh', duration: 1, segments: [] })
		)
		const res = await getTranslation(pid)
		expect(res.status).toBe(404)
	})

	test('404 — transcript.json chưa có (transcribe chưa chạy)', async () => {
		const pid = await makeProject()
		await put(pid, 'translation.json', JSON.stringify({ segments: [{ segmentId: 'seg-001', literal: 'x' }] }))
		const res = await getTranslation(pid)
		expect(res.status).toBe(404)
	})

	test('404 — project không tồn tại', async () => {
		const res = await getTranslation('99999999-9999-4999-8999-999999999999')
		expect(res.status).toBe(404)
	})
})
