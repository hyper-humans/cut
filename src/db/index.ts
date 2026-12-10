import { SQL } from 'bun'
import { drizzle } from 'drizzle-orm/bun-sql'

import * as schema from './schema'

// Bun tự load .env — không cần dotenv. Driver bun-sql là native binding của runtime,
// đã verify sống sót qua bun build --compile (xem .scratch/database-setup/issues/01).
const url = process.env.DATABASE_URL
if (!url) throw new Error('DATABASE_URL chưa set — copy .env.example thành .env')

const client = new SQL(url)

export const db = drizzle({ client, schema })
