import { defineConfig } from 'drizzle-kit'

export default defineConfig({
	dialect: 'postgresql',
	schema: './src/db/schema.ts',
	out: './drizzle',
	dbCredentials: {
		// `bun run` tự load .env nên biến này có sẵn khi chạy db:generate / db:migrate
		url: process.env.DATABASE_URL!
	}
})
