import { sql } from 'drizzle-orm'
import {
	bigint,
	boolean,
	check,
	index,
	integer,
	jsonb,
	pgTable,
	primaryKey,
	text,
	timestamp,
	uuid
} from 'drizzle-orm/pg-core'

// Bảng demo duy nhất của effort database-setup (xem .scratch/database-setup/map.md),
// mở rộng bởi feature create-projects (spec: Schema).
export type ProjectStatus = 'uploading' | 'ready'

// ── Module pipeline-backend (spec effort: §3 DB schema) ─────────────────────

// Trạng thái 1 stage (pipeline-step-spec §2.1) — engine evaluate tính lại toàn đồ thị.
// `stopped`: attempt bị dừng chủ ý (Stop API / restart sweep — pipeline-run-controls
// 01) — KHÔNG error file, re-run cả stage là con đường duy nhất chạy lại.
export type StageStatus = 'blocked' | 'ready' | 'running' | 'done' | 'failed' | 'stopped' | 'skipped'

// Review gate state (pipeline-step-spec §2.2) — null trên projects = gate chưa
// tới lượt trên đường đi
export type GateState = 'awaiting-review' | 'approved'

// Project config (pipeline-step-spec §3) — CHỈ fields định sẵn, không generic
// override; field thiếu/null → lấy default từ Global config lúc resolve
// (src/api/config/global-config.ts). Shape storage thô — mọi field optional.
export interface ProjectConfigData {
	sourceLanguage?: string | null
	targetLanguage?: string | null
	providerName?: string | null
	voice?: string | null
	stylePrompt?: string | null
	outputs?: { subtitles?: boolean | null; dub?: boolean | null }
	volumeVocal?: number | null
	backgroundVolume?: number | null
}

export const projects = pgTable('projects', {
	// id đồng thời là tên project dir trên disk (PROJECTS_DIR/<id>)
	id: uuid('id').defaultRandom().primaryKey(),
	name: text('name').notNull(),
	// default 'ready' chỉ để backfill rows cũ lúc migrate — không rơi vào sweep;
	// flow upload thật luôn insert 'uploading' rồi update 'ready'
	status: text('status').$type<ProjectStatus>().notNull().default('ready'),
	// lỗ cắm auth — có cột, CHƯA FK (precedent files.ownerId); auth lands sau
	// chỉ thêm FK + set giá trị
	ownerId: uuid('owner_id'),
	// ── pipeline-backend: gates + project config ──
	// null = gate chưa tới lượt trên đường đi; extract_terms/build_subtitles
	// done → 'awaiting-review'; approve (tickets 04/06) → 'approved'
	termbaseGate: text('termbase_gate').$type<GateState>(),
	subsGate: text('subs_gate').$type<GateState>(),
	config: jsonb('config').$type<ProjectConfigData>(),
	createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
})

// Global config — singleton JSONB (pipeline-step-spec §3): defaults sống trong
// code (src/api/config/global-config.ts), row chưa tồn tại → trả nguyên defaults.
// Không cột version (quyết ticket 08 map pipeline-step-spec). Ràng buộc 1 row:
// id PK default 1 + check id = 1.
export const appConfig = pgTable(
	'app_config',
	{
		id: integer('id').primaryKey().default(1),
		data: jsonb('data').$type<Record<string, unknown>>().notNull(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
	},
	(t) => [check('app_config_singleton', sql`${t.id} = 1`)]
)

// Trạng thái điều khiển của 11 stage per project — KHÔNG bảng runs/history
// (trạng thái thuộc thời điểm hiện tại, spec effort §3). pid = process spawn
// đang chạy (cho startup sweep kill); cacheKey = key của lần chạy sinh artifact
// hiện tại (done ⟺ đủ artifacts + key khớp — spec effort §5).
export const stageStates = pgTable(
	'stage_states',
	{
		projectId: uuid('project_id')
			.notNull()
			.references(() => projects.id, { onDelete: 'cascade' }),
		// 11 giá trị snake_case — canonical trong src/api/pipeline/graph.ts (STAGE_IDS)
		stageId: text('stage_id').notNull(),
		status: text('status').$type<StageStatus>().notNull(),
		phase: text('phase'),
		cacheKey: text('cache_key'),
		// HOLD (invalidation audit): stage `failed` bị demote `blocked` giữa run
		// active — chặn mọi đường tự động đưa stage về dataflow (start pipeline,
		// gate approve, config change, sweeper đều không gỡ). Chỉ gỡ bởi re-run
		// tường minh (stage-run API) + finalize success (safety net). Persistent
		// qua restart vì nằm DB.
		heldFailed: boolean('held_failed').notNull().default(false),
		pid: integer('pid'),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
	},
	(t) => [primaryKey({ columns: [t.projectId, t.stageId] })]
)

export type Project = typeof projects.$inferSelect
export type NewProject = typeof projects.$inferInsert

// ── Module upload-files (spec: Schema) ──────────────────────────────────────

export const folders = pgTable('folders', {
	id: uuid('id').defaultRandom().primaryKey(),
	name: text('name').notNull().unique(),
	createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
})

// `id` đồng thời là tên file trên disk (FILES_DIR/<id>) — originalName chỉ sống trong DB.
// ownerId: lỗ cắm auth — có cột, CHƯA FK; auth lands sau chỉ thêm FK + set giá trị.
export const files = pgTable(
	'files',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		originalName: text('original_name').notNull(),
		mime: text('mime').notNull(),
		// int4 max ≈ 2.147GB < file 2GiB nên phải bigint; mode 'number' để về JS number
		size: bigint('size', { mode: 'number' }).notNull(),
		// null = "chưa phân loại"; xoá folder → file giữ lại (set null)
		folderId: uuid('folder_id').references(() => folders.id, { onDelete: 'set null' }),
		ownerId: uuid('owner_id'),
		// chỉ video, client-side extract lúc upload; fail → null
		durationSeconds: integer('duration_seconds'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
	},
	(t) => [
		index('files_created_at_idx').on(t.createdAt), // list order (createdAt desc)
		index('files_folder_id_idx').on(t.folderId) // filter theo folder
	]
)

export type FolderRow = typeof folders.$inferSelect
export type NewFolderRow = typeof folders.$inferInsert
export type FileRow = typeof files.$inferSelect
export type NewFileRow = typeof files.$inferInsert
