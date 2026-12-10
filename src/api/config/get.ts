// GET /api/config — full merged global config (spec effort §9). Không che
// apiKey — tool cá nhân tailnet-only (spec §4).
import { Elysia } from 'elysia'

import { getGlobalConfig } from './global-config'

export const configGet = new Elysia({ name: 'config-get' }).get('/config', async () => {
	return getGlobalConfig()
})
