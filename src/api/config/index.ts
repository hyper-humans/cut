// Composition của module `config/` (ticket 02 §2): export đúng 1 Elysia
// plugin — route files giữ export plugin riêng (name 'config-get'/'config-put'
// nguyên vẹn), index chỉ `.use()` gộp.
import { Elysia } from 'elysia'

import { configGet } from './get'
import { configPut } from './put'
import { piperVoicesGet } from './piper-voices'

export const config = new Elysia({ name: 'config' }).use(configGet).use(configPut).use(piperVoicesGet)
