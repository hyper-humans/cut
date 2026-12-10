import { count } from 'drizzle-orm'
import { Elysia } from 'elysia'

import { db } from '../db'
import { projects as projectsTable } from '../db/schema'
import { files } from './files'
import { projects } from './projects'
import { config } from './config'
import { pipeline } from './pipeline'
import { gates } from './gates'

export const api = new Elysia({ prefix: '/api' }).use(files)
	.get('/hello', () => ({
		message: 'Hello from hypercut API'
	}))
	// Endpoint demo round-trip DB qua drizzle query-builder
	.get('/health/db', async ({ status }) => {
		try {
			const [{ total }] = await db.select({ total: count() }).from(projectsTable)
			return status(200, { database: 'up', projects: total })
		} catch (error) {
			// Không echo error ra response (có thể chứa connection string); log phía server
			console.error('DB health check failed:', error)
			return status(503, { database: 'down' })
		}
	})
	.use(projects)
	.use(config)
	.use(pipeline)
	.use(gates)

// Expose type này cho Eden Treaty để gọi type-safe từ phía web
export type App = typeof api
