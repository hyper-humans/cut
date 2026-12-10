import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { db } from '../../../db'
import { appConfig } from '../../../db/schema'
import { api } from '@api/index'
import { DEFAULT_GLOBAL_CONFIG } from '@api/config/global-config'

// app_config singleton — save & restore quanh test (DB dev dùng chung)
let priorRow: { id: number; data: Record<string, unknown>; updatedAt: Date } | null = null

beforeEach(async () => {
	const [row] = await db.select().from(appConfig).where(eq(appConfig.id, 1))
	priorRow = row ?? null
	if (row) await db.delete(appConfig).where(eq(appConfig.id, 1))
})

afterEach(async () => {
	await db.delete(appConfig).where(eq(appConfig.id, 1))
	if (priorRow) {
		await db.insert(appConfig).values({ id: priorRow.id, data: priorRow.data, updatedAt: priorRow.updatedAt })
		priorRow = null
	}
})

function get(): Promise<Response> {
	return api.handle(new Request('http://localhost/api/config'))
}

describe('GET /api/config', () => {
	test('row chưa tồn tại → 200 defaults full merged', async () => {
		const res = await get()
		expect(res.status).toBe(200)
		const cfg = (await res.json()) as unknown
		expect(cfg).toEqual(DEFAULT_GLOBAL_CONFIG)
	})

	test('row đã có data → trả merged (defaults + data)', async () => {
		await db.insert(appConfig).values({ id: 1, data: { demux: { maxDuration: 600 } } })
		const res = await get()
		expect(res.status).toBe(200)
		const cfg = (await res.json()) as { demux: { maxDuration: number }; mux: { volumeVocal: number } }
		expect(cfg.demux.maxDuration).toBe(600)
		expect(cfg.mux.volumeVocal).toBe(1.0)
	})
})
