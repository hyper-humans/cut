import { asc, eq } from 'drizzle-orm'
import { Elysia, t } from 'elysia'

import { db } from '../../db'
// Alias `foldersTable` — plugin export trùng tên `folders` (review round 11:
// bỏ đuôi Plugin cho đồng nhất với các plugin còn lại)
import { folders as foldersTable } from '../../db/schema'

// SQLSTATE 23505 = unique_violation; Bun SQL bọc lỗi Postgres trong DrizzleQueryError.cause
// (đã verify: PostgresError.errno = '23505', constraint = folders_name_unique)
function isUniqueViolation(error: unknown): boolean {
	const errno = (error as { cause?: { errno?: unknown } } | null)?.cause?.errno
	return String(errno) === '23505'
}

// GET /folders (list cho dropdown) + PATCH /folders/:id (rename) — spec: GET /api/folders
export const folders = new Elysia({ name: 'folders' })
	.get('/folders', async () => {
		const rows = await db.select().from(foldersTable).orderBy(asc(foldersTable.name))

		return rows
	})
	// Rename 1 row — không đụng disk; trùng unique name → 409 (spec: PATCH /api/folders/:id)
	.patch(
		'/folders/:id',
		async ({ params, body, status }) => {
			const name = body.name.trim()
			try {
				const [row] = await db
					.update(foldersTable)
					.set({ name })
					.where(eq(foldersTable.id, params.id))
					.returning()

				if (!row) return status(404)
				return row
			} catch (error) {
				if (isUniqueViolation(error)) return status(409)
				throw error
			}
		},
		{ body: t.Object({ name: t.String() }) }
	)
