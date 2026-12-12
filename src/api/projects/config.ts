// GET/PATCH /api/projects/:id/config (spec effort §9): GET trả resolved
// (field nullable → default global); PATCH chỉ nhận fields định sẵn — key lạ →
// 400. PATCH → evaluate + dispatch lại project (config nằm trong cache key →
// re-run tự nhiên). Validate + merge là service `config/project-config.ts`
// (boundary ticket 06 §1) — route chỉ orchestration HTTP, đối xứng config-put.
import { eq } from 'drizzle-orm'
import { Elysia } from 'elysia'

import { db } from '../../db'
import { projects } from '../../db/schema'
import { findProjectRow } from '../shared/project-storage'
import { readJsonBody } from '../shared/json'
import { mergeProjectConfig, validateProjectConfigPatch } from '../config/project-config'
import { getGlobalConfig, resolveProjectConfig } from '../config/global-config'
import { queueEvaluateAndDispatch } from '../pipeline/engine'

export const projectConfig = new Elysia({ name: 'project-config' })
	.get('/projects/:id/config', async ({ params, status }) => {
		if (!(await findProjectRow(params.id))) return status(404)
		const [row] = await db.select({ config: projects.config }).from(projects).where(eq(projects.id, params.id))
		// Lenient provider: GET hiển thị resolved state kể cả khi providerName hiện
		// tại đã lạ (entry bị xoá khỏi global) — provider null; lỗi cấu hình sẽ
		// surface ở runtime stage (error file), không chặn đọc config
		const global = await getGlobalConfig()
		return resolveProjectConfig(global, { config: row?.config ?? null }, { lenientProvider: true })
	})
	.patch('/projects/:id/config', async ({ params, request, status }) => {
		if (!(await findProjectRow(params.id))) return status(404)
		const raw = await readJsonBody(request)
		const result = validateProjectConfigPatch(raw)
		if (!result.ok) return status(400, { error: result.error })

		// providerName lạ → 400 (lỗi cấu hình tường minh — không đợi runtime
		// resolveProvider mới throw khi stage chạy)
		const global = await getGlobalConfig()
		if (result.value.providerName !== undefined && result.value.providerName !== null) {
			const known = global.llmProviders.entries.some((e) => e.name === result.value.providerName)
			if (!known) {
				return status(400, {
					error: `providerName "${result.value.providerName}" không tồn tại trong llmProviders.entries`
				})
			}
		}

		const [row] = await db.select({ config: projects.config }).from(projects).where(eq(projects.id, params.id))
		const merged = mergeProjectConfig(row?.config, result.value)
		await db.update(projects).set({ config: merged }).where(eq(projects.id, params.id))
		// Config nằm trong cache key → evaluate lại; run đang active → dispatch
		// NGAY các stage ready (spec §4: đổi config → re-run tự nhiên)
		await queueEvaluateAndDispatch(params.id)
		const [updated] = await db.select({ config: projects.config }).from(projects).where(eq(projects.id, params.id))
		return resolveProjectConfig(global, { config: updated?.config ?? null }, { lenientProvider: true })
	})
