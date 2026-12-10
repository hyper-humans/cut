import { eq } from 'drizzle-orm'
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Seam đã duyệt (ticket 06): HTTP seam — api.handle(new Request(...)),
// FILES_DIR → temp dir, DB dev thật + cleanup row mình tạo (không TRUNCATE —
// DB dev dùng chung với agent khác).
process.env.FILES_DIR = mkdtempSync(join(tmpdir(), 'hypercut-folders-'))

import { db } from '../../../db'
import { folders, type FolderRow } from '../../../db/schema'
import { api } from '@api/index'

// Chỉ cleanup row mình tạo — delete by id
const createdFolderIds: string[] = []

afterAll(async () => {
	for (const id of createdFolderIds) await db.delete(folders).where(eq(folders.id, id))
	// Endpoints của ticket này không đụng disk; dọn temp dir cho gọn
	rmSync(process.env.FILES_DIR!, { recursive: true, force: true })
})

// Tên unique (uuid) để không đụng data của agent khác trên DB dev dùng chung
async function seedFolder(name: string): Promise<FolderRow> {
	const [folder] = await db
		.insert(folders)
		.values({ name: `${name}-${crypto.randomUUID()}` })
		.returning()
	createdFolderIds.push(folder.id)
	return folder
}

describe('GET /api/folders', () => {
	test('list order theo name asc', async () => {
		// Cùng prefix, insert lộn xộn — chỉ chữ cái suffix quyết định thứ tự tương đối
		const c = await seedFolder('zz-folders-list-c')
		const a = await seedFolder('zz-folders-list-a')
		const b = await seedFolder('zz-folders-list-b')

		const res = await api.handle(new Request('http://localhost/api/folders'))

		expect(res.status).toBe(200)
		const rows = (await res.json()) as Array<{ id: string }>
		// DB dev dùng chung — assert thứ tự tương đối của 3 folder mình tạo
		const ids = rows.map((r) => r.id)
		expect(ids.indexOf(a.id)).toBeLessThan(ids.indexOf(b.id))
		expect(ids.indexOf(b.id)).toBeLessThan(ids.indexOf(c.id))
	})
})

describe('PATCH /api/folders/:id', () => {
	test('rename thành công → 200 với tên mới đã trim, thấy trong list tiếp theo', async () => {
		const folder = await seedFolder('zz-patch-before')
		const newName = `zz-patch-renamed-${crypto.randomUUID()}`

		// Gửi tên có khoảng trắng thừa — server phải trim
		const res = await api.handle(
			new Request(`http://localhost/api/folders/${folder.id}`, {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ name: `  ${newName}  ` })
			})
		)

		expect(res.status).toBe(200)
		const row = (await res.json()) as { id: string; name: string }
		expect(row.id).toBe(folder.id)
		expect(row.name).toBe(newName)

		// Tên mới xuất hiện trong list tiếp theo
		const listRes = await api.handle(new Request('http://localhost/api/folders'))
		const mine = ((await listRes.json()) as Array<{ id: string; name: string }>).filter(
			(f) => f.id === folder.id
		)
		expect(mine).toHaveLength(1)
		expect(mine[0].name).toBe(newName)
	})

	test('rename trùng unique name của folder khác → 409', async () => {
		const holder = await seedFolder('zz-patch-dup-holder')
		const target = await seedFolder('zz-patch-dup-target')

		const res = await api.handle(
			new Request(`http://localhost/api/folders/${target.id}`, {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ name: holder.name }) // tên đã bị folder khác chiếm
			})
		)

		expect(res.status).toBe(409)
	})

	test('id không tồn tại → 404', async () => {
		const res = await api.handle(
			new Request(`http://localhost/api/folders/${crypto.randomUUID()}`, {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ name: `zz-patch-404-${crypto.randomUUID()}` })
			})
		)

		expect(res.status).toBe(404)
	})
})
