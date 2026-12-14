import { sql } from 'drizzle-orm'
import {
	bigint,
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

// Trạng thái 1 stage (state machine v2 — pipeline-run-controls 02) — engine
// evaluate tính lại toàn đồ thị mỗi lượt. `pending` thay cho cả `blocked` lẫn
// `ready` cũ; `skipped` derived theo outputs config; `stopped`: attempt bị dừng
// chủ ý (Stop API / restart sweep — pipeline-run-controls 01) — KHÔNG error
// file, re-run cả stage là con đường duy nhất chạy lại.
export type StageStatus = 'pending' | 'running' | 'done' | 'failed' | 'stopped' | 'skipped'

// Review gate state (pipeline-step-spec §2.2) — null trên projects = gate chưa
// tới lượt trên đường đi
export type GateState = 'awaiting-review' | 'approved'

// Subtitle constraint theo ngôn ngữ (map key = targetLanguage) + style burn-in
// ASS — shape storage dùng chung bởi Global config lẫn Project config
// materialized (ticket 05); định nghĩa ở schema (layer db) để cả 2 phía import
// không cycle. Giá trị canonical trong DEFAULT_GLOBAL_CONFIG (global-config.ts).
export interface SubtitleConstraint {
	maxCharsPerLine: number
	cps: number
	// Ngưỡng FLAG `CPS_VIOLATION` per cue (cps thực trên duration hiển thị >
	// cpsFlagThreshold mới flag) — tách khỏi `cps` (budget polish + ceiling):
	// cps 17 chuẩn Netflix VN adult, flag 20 chuẩn SDH (ticket 06 — region
	// 17–20 term-dense được chấp nhận, không flag). Row legacy thiếu field tự
	// resolve default qua deep merge — không migration.
	cpsFlagThreshold: number
	minCueDuration: number
	maxCueDuration: number
	extensionMin: number
	extensionMax: number
}

export interface SubtitleStyle {
	fontName: string
	fontSize: number
	outline: number
	blur: number
	// MarginH — khoảng cách 2 cạnh trái/phải (force_style MarginL/MarginR, set
	// CÙNG giá trị 2 bên). Vắng trong force_style → libass default 10 (~33px/bên
	// 720p) — quá rộng theo user feedback 2026-12-14.
	marginH: number
	marginV: number
	primaryColour: string
	outlineColour: string
	// Backdrop blur — sigma gblur nền video phía sau cue (khối mask BorderStyle=4
	// của libass, just-fit theo text, chỉ hiện khi cue hiển thị). 0 = tắt (burn
	// -vf đơn giản như cũ). Khác `blur`: đó là làm mềm cạnh CHỮ, không đụng nền.
	backdropBlur: number
}

// Project config (pipeline-step-spec §3) — CHỈ fields định sẵn, không generic
// override. Ticket 05 (pipeline-run-controls): global config chỉ là DEFAULT
// TEMPLATE — lúc tạo project, config được materialize ĐẦY ĐỦ từ global defaults
// lên row này (kể cả các section pipeline: demux/separate/transcribe — KHÔNG
// apiKey — credential toàn cục); pipeline resolve CHỈ từ project row. Field
// thiếu/null chỉ còn trên row legacy (trước ticket 05) → resolve lấy default
// CODE (src/api/config/global-config.ts). Shape storage thô — mọi field optional.
export interface ProjectConfigData {
	sourceLanguage?: string | null
	targetLanguage?: string | null
	// Provider entry LLM trong Global config; model cụ thể chọn qua modelName
	// (null → defaultModel global / models[0] của entry lúc resolve)
	providerName?: string | null
	modelName?: string | null
	// ASR provider entry trong Global config — credentials global-only, entry
	// tra từ global lúc stage transcribe chạy
	asrProviderName?: string | null
	voice?: string | null
	stylePrompt?: string | null
	outputs?: { subtitles?: boolean | null; dub?: boolean | null }
	// Review gate flags — chốt LÚC TẠO (không PATCH được sau): false = pipeline
	// TỰ duyệt gate tương ứng (stage giữ gate done → gate approved luôn, không
	// dừng awaiting-review); thiếu/null → true (phải duyệt như thường)
	review?: { extractTerms?: boolean | null; buildSubtitles?: boolean | null }
	volumeVocal?: number | null
	backgroundVolume?: number | null
	// ── Sections pipeline materialized từ global lúc tạo (ticket 05) ──
	demux?: { maxDuration?: number }
	separate?: { model?: string; device?: string }
	// KHÔNG apiKey/model — credential + model ASR tra từ asrProviders lúc chạy
	// (legacy row còn transcribe.model materialized — resolve bỏ qua)
	transcribe?: { pollIntervalMs?: number; timeoutMs?: number }
	extractTerms?: { tokenBudget?: number; charsPerToken?: number }
	subtitles?: { constraints?: Record<string, SubtitleConstraint>; style?: SubtitleStyle }
	dubPlan?: { minUnitDur?: number; maxMergeGap?: number; cpsTTS?: Record<string, number> }
	// dub-rhythm 02 — shape mới (chunkGap/acceptSpeed); legacy row còn
	// absorbRatio/gapFloor → deepMergeConfig bỏ qua keys lạ, keys mới từ defaults
	dubFit?: { chunkGap?: number; speedTolerance?: number; acceptSpeed?: number; maxSpeed?: number }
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
// đang chạy (cho startup sweep kill). Model v2 (pipeline-run-controls 02) bỏ
// cơ chế cache: `done` ⟺ lần chạy gần nhất thành công + outputs còn trên disk
// (integrity check mỗi lượt evaluate — không còn cacheKey/held_failed).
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
