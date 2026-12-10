import { mkdtemp, rm } from 'node:fs/promises'
import * as path from 'node:path'
import { afterEach, describe, expect, test } from 'bun:test'

import {
	getProjectsDir,
	inputPartPath,
	inputPath,
	projectDirPath,
	thumbnailPath
} from '@api/shared/project-storage'

// Seam đã duyệt (ticket 01): storage service đọc PROJECTS_DIR lúc gọi hàm,
// test trỏ sang temp dir qua env — không đụng .data/ thật.
describe('getProjectsDir', () => {
	afterEach(() => {
		delete process.env.PROJECTS_DIR
	})

	test('trả về PROJECTS_DIR khi đã set — đọc env lúc gọi hàm, không cache lúc import', async () => {
		const tempDir = await mkdtemp(path.join('/tmp', 'hypercut-projects-'))
		try {
			process.env.PROJECTS_DIR = tempDir
			expect(getProjectsDir()).toBe(tempDir)

			// Đổi env giữa chừng → lần gọi sau phải thấy giá trị mới (bằng chứng không cache)
			const anotherDir = await mkdtemp(path.join('/tmp', 'hypercut-projects-'))
			try {
				process.env.PROJECTS_DIR = anotherDir
				expect(getProjectsDir()).toBe(anotherDir)
			} finally {
				await rm(anotherDir, { recursive: true, force: true })
			}
		} finally {
			await rm(tempDir, { recursive: true, force: true })
		}
	})

	test('unset PROJECTS_DIR → mặc định .data/projects tương đối repo root (spec: Storage layout)', () => {
		expect(getProjectsDir()).toBe(path.join(process.cwd(), '.data', 'projects'))
	})
})

// Layout theo spec: PROJECTS_DIR/<projectId>/input.<ext> (+ .part lúc stream)
// + PROJECTS_DIR/<projectId>/thumbnail.jpg. inputPath/inputPartPath nhận ext
// đã resolve (kèm dấu chấm, ví dụ '.mp4') từ resolveInputExtension.
describe('path helpers', () => {
	afterEach(() => {
		delete process.env.PROJECTS_DIR
	})

	test('projectDirPath(id) → PROJECTS_DIR/<id> (project dir riêng từng project)', async () => {
		const tempDir = await mkdtemp(path.join('/tmp', 'hypercut-projects-'))
		try {
			process.env.PROJECTS_DIR = tempDir
			expect(projectDirPath('abc-123')).toBe(path.join(tempDir, 'abc-123'))
		} finally {
			await rm(tempDir, { recursive: true, force: true })
		}
	})

	test('inputPath(id, ext) → PROJECTS_DIR/<id>/input.<ext> (tên cố định để glob input.*)', async () => {
		const tempDir = await mkdtemp(path.join('/tmp', 'hypercut-projects-'))
		try {
			process.env.PROJECTS_DIR = tempDir
			expect(inputPath('abc-123', '.mp4')).toBe(path.join(tempDir, 'abc-123', 'input.mp4'))
		} finally {
			await rm(tempDir, { recursive: true, force: true })
		}
	})

	test('inputPartPath(id, ext) → PROJECTS_DIR/<id>/input.<ext>.part (đang stream)', async () => {
		const tempDir = await mkdtemp(path.join('/tmp', 'hypercut-projects-'))
		try {
			process.env.PROJECTS_DIR = tempDir
			expect(inputPartPath('abc-123', '.mkv')).toBe(path.join(tempDir, 'abc-123', 'input.mkv.part'))
		} finally {
			await rm(tempDir, { recursive: true, force: true })
		}
	})

	test('thumbnailPath(id) → PROJECTS_DIR/<id>/thumbnail.jpg (client sinh, POST lên)', async () => {
		const tempDir = await mkdtemp(path.join('/tmp', 'hypercut-projects-'))
		try {
			process.env.PROJECTS_DIR = tempDir
			expect(thumbnailPath('abc-123')).toBe(path.join(tempDir, 'abc-123', 'thumbnail.jpg'))
		} finally {
			await rm(tempDir, { recursive: true, force: true })
		}
	})
})
