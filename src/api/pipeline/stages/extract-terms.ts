// Stage extract_terms (spec pipeline-step-spec §4.4 — revise 2026-12-12,
// translate-quality 03): transcript vượt token budget → cắt theo segment-group
// (biên câu, không cắt giữa câu) → 1 call/phần + KÈM 1 Theme call chạy song
// song (cùng provider entry + concurrency pool) → code gom kết quả: dedup
// `word` trùng y hệt (giữ lần đầu) — KHÔNG LLM consolidate call; biến thể khác
// chuỗi giữ 2 dòng riêng (gộp là việc người ở termbase gate). Rule extraction
// siết nguồn + cap 30 entries/chunk (lệnh trong prompt) + Hán Việt Policy
// (zh→vi) cho nhất quán render. Artifacts: terms-candidates.json =
// {entries: [{word, vi}]} (entries: [] là done hợp lệ) + theme.json =
// {text: "<tóm tắt 2 câu>"} — done ⟺ đủ 2 artifact, chỉ ghi khi MỌI call
// thành công. Transcript rỗng (không chữ) → 0 LLM call, theme.json
// {text: ''} — stage vẫn done (§4.4). Phases: load | extract. Retry tối đa
// 3 attempt trong run
// (transient + JSON hỏng, cùng counts cho call extract lẫn Theme) nằm trong
// adapter LLM; vẫn hỏng → throw phase → engine ghi error file + HALT.
import { readTranscriptRequired, termsCandidatesPath, themePath } from '../artifacts'
import type { StageContext, StageExecutor } from '../engine'
import { getHanVietPolicyPrompt } from '../pure/hanviet-policy'
import { callLlmJson, createConcurrencyLimiter, LLM_MAX_ATTEMPTS } from '../providers/llm'
import { stageError } from '../spawn'
import { type TermEntry, type ThemeFile, type TranscriptSegment } from '../types'
import { isPlainObject } from '../../shared/json'

// ── Chunking — segment-group tại biên câu, không vượt tokenBudget ───────────

export interface TranscriptChunk {
	id: string // 'chunk-001' — label log LLM call
	segmentIds: string[]
	text: string
	estTokens: number
}

// Ước lượng token theo charsPerToken (config — default 3.5 cho zh). Segment =
// câu (normalize của transcribe) — biên câu chính là biên segment: không bao
// giờ cắt giữa segment; segment đơn vượt budget → chunk riêng nguyên vẹn.
export function chunkTranscriptByBudget(
	segments: TranscriptSegment[],
	tokenBudget: number,
	charsPerToken: number
): TranscriptChunk[] {
	const chunks: TranscriptChunk[] = []
	let current: { segmentIds: string[]; texts: string[]; estTokens: number } | null = null
	let index = 0
	for (const segment of segments) {
		const estTokens = Math.ceil(segment.text.length / charsPerToken)
		if (current && current.estTokens + estTokens > tokenBudget) {
			chunks.push(finishChunk(current, ++index))
			current = null
		}
		current ??= { segmentIds: [], texts: [], estTokens: 0 }
		current.segmentIds.push(segment.id)
		current.texts.push(segment.text)
		current.estTokens += estTokens
	}
	if (current) chunks.push(finishChunk(current, ++index))
	return chunks
}

function finishChunk(
	current: { segmentIds: string[]; texts: string[]; estTokens: number },
	index: number
): TranscriptChunk {
	return {
		id: `chunk-${String(index).padStart(3, '0')}`,
		segmentIds: current.segmentIds,
		text: current.texts.join('\n'),
		estTokens: current.estTokens
	}
}

// ── Structured output contract [{word, vi}] ─────────────────────────────────

// Parse JSON thô thành entries — throw → attempt hỏng (JSON hỏng/shape sai tính
// 1 attempt). Nhận array trực tiếp lẫn wrapper {entries: [...]} (provider tùy
// biến hay gặp); item phải có word (string không rỗng) + vi (string).
export function parseTermEntries(raw: unknown): TermEntry[] {
	const list = Array.isArray(raw)
		? raw
		: isPlainObject(raw) && Array.isArray(raw.entries)
			? raw.entries
			: undefined
	if (!list) throw new Error('structured output không phải array [{word, vi}] (lẫn wrapper {entries})')
	return list.map((item, i) => {
		if (!isPlainObject(item)) throw new Error(`entries[${i}] không phải object`)
		const { word, vi } = item
		if (typeof word !== 'string' || word.trim().length === 0) {
			throw new Error(`entries[${i}].word phải là string không rỗng`)
		}
		if (typeof vi !== 'string') throw new Error(`entries[${i}].vi phải là string`)
		return { word, vi }
	})
}

// ── Theme call — 1 call song song với các call extract (spec §4.4 revise) ───
// Theme (GLOSSARY) = tóm tắt 2 câu nội dung/thể loại video, bối cảnh chung cho
// translate + build_subtitles (tickets 04/05 inject). Input = các segment ĐẦU
// transcript đo bằng extractTerms.tokenBudget/charsPerToken (dùng chung budget
// với chunking; đầy budget là cắt — không chunking thêm). Cùng retry counts
// (LLM_MAX_ATTEMPTS) + cùng concurrency pool với call extract; hỏng hết attempt
// → stage failed + HALT (Translate không bao giờ chạy lặng lẽ thiếu bối cảnh).

const THEME_SYSTEM_PROMPT =
	'Bạn là chuyên gia phân tích nội dung video. Chỉ trả về JSON, không giải thích thêm.'

const THEME_LABEL = 'theme'

// Parse structured output Theme: {"text": "<tóm tắt 2 câu>"} — text rỗng vi
// phạm rule non-empty output (§2.3) → attempt hỏng. Nhận thêm string thuần
// (provider bọc lạ) — parse dứt điểm cả 2 shape.
export function parseThemeText(raw: unknown): string {
	const text =
		typeof raw === 'string'
			? raw
			: isPlainObject(raw) && typeof raw.text === 'string'
				? raw.text
				: undefined
	if (text === undefined || text.trim().length === 0) {
		throw new Error('structured output Theme phải là object {"text": "<tóm tắt 2 câu>"} với text không rỗng')
	}
	return text
}

function buildThemePrompt(sourceLanguage: string, text: string): string {
	return [
		`Dưới đây là phần đầu lời thoại của một video tiếng ${sourceLanguage}. Tóm tắt nội dung và thể loại của video trong đúng 2 câu tiếng Việt — tóm tắt (Theme) dùng làm bối cảnh chung để dịch toàn bộ lời thoại với register/giọng văn nhất quán.`,
		'Trả về JSON object đúng dạng {"text": "<tóm tắt 2 câu>"} — không thêm chữ nào ngoài JSON.',
		'',
		'Lời thoại:',
		text
	].join('\n')
}

// ── Dedup — so chuỗi `word` trùng y hệt, giữ lần đầu (không gộp biến thể) ───

function dedupKeepFirst(entries: TermEntry[]): TermEntry[] {
	const seen = new Set<string>()
	const out: TermEntry[] = []
	for (const entry of entries) {
		if (seen.has(entry.word)) continue
		seen.add(entry.word)
		out.push(entry)
	}
	return out
}

// ── Prompt extraction — liệt kê đặc danh + thuật ngữ thế giới, đề xuất vi ───
// Xin shape {"entries": [...]} (object) thay vì array: transport luôn gửi
// response_format json_object — một số provider (deepseek-flash) bó buộc
// object và móc nối output thành wrapper lạ khi prompt đòi JSON array;
// parseTermEntries nhận cả hai shape nên object an toàn ở mọi provider.

const SYSTEM_PROMPT =
	'Bạn là chuyên gia dịch thuật video và tư vấn thuật ngữ, am hiểu tiếng nguồn lẫn tiếng Việt. Chỉ trả về JSON, không giải thích thêm.'

// Cap số entries mỗi chunk trả về (Phụ lục A — hardcode, không config key):
// lệnh nằm TRONG PROMPT, không cắt code-side (pipeline-step-spec §4.4 revise).
const EXTRACT_CAP_PER_CHUNK = 30

export function buildUserPrompt(sourceLanguage: string, targetLanguage: string, text: string): string {
	const lines = [
		`Dưới đây là văn bản gốc tiếng ${sourceLanguage} (lời thoại của một video) cần dịch sang tiếng Việt. Trích xuất MỌI thuật ngữ cần thống nhất cách dịch, gồm 2 nhóm:`,
		'1. Đặc danh — tên riêng người/biệt hiệu, địa danh-vùng đất, phe phái-tổ chức-chủng tộc, tên công pháp-chiến kỹ-tác phẩm.',
		'2. Thuật ngữ chuyên ngành và thuật ngữ riêng của thế giới truyện — cấp bậc, tước vị, danh xưng chức trách, khái niệm hệ thống sức mạnh, và cụm ghép mang nghĩa đặt tên riêng (như tên một chiến trường, một trận pháp), không phải mô tả chung.',
		'Không lấy từ thường, cụm mô tả chung, hay nguyên câu thoại; ưu tiên thuật ngữ xuất hiện lặp lại hoặc giữ vai trò đặt tên.',
		`Tối đa ${EXTRACT_CAP_PER_CHUNK} mục cho phần văn bản này — nếu nhiều hơn, chỉ trả về ${EXTRACT_CAP_PER_CHUNK} mục quan trọng nhất (ưu tiên từ lặp lại, giữ vai trò đặt tên).`,
		'Với mỗi mục: "word" = nguyên văn chính xác trong văn bản (lấy cụm nguyên vẹn); "vi" = cách dịch tiếng Việt tự nhiên, viết hoa chữ đầu mỗi âm tiết; tên riêng người/biệt hiệu phiên âm Hán-Việt, không dịch nghĩa đen.'
	]
	// Hán Việt Policy (zh→vi) — module benchmark dùng chung với translate/polish,
	// inject cho nhất quán render đặc danh giữa candidates và 2 pass sau (§4.4)
	const policy = getHanVietPolicyPrompt(sourceLanguage, targetLanguage)
	if (policy) lines.push('', policy)
	lines.push(
		'Trả về JSON object đúng dạng {"entries": [{"word": "<từ nguyên bản>", "vi": "<cách dịch>"}]} — không lặp mục, không thêm chữ nào ngoài JSON.',
		'Ví dụ: {"entries": [{"word": "青云宗", "vi": "Thanh Vân Tông"}]}',
		'',
		'Văn bản:',
		text
	)
	return lines.join('\n')
}

// ── Executor ────────────────────────────────────────────────────────────────

export const extractTermsStage: StageExecutor = {
	async run(ctx: StageContext): Promise<void> {
		// Phase load — config snapshot từ ctx (nguyên tắc 13: giữ nguyên tới khi xong)
		await ctx.setPhase('load')
		const entry = ctx.config.provider
		if (!entry) {
			throw stageError(
				'load',
				'project chưa trỏ được LLM provider entry — thêm entry vào Global config (llmProviders) và chọn providerName của project'
			)
		}
		const transcript = await readTranscriptRequired(
			ctx.projectId,
			'load',
			'transcript.json không đọc/parse được — extract_terms cần output của transcribe'
		)
		await ctx.setPhase('extract')

		const { tokenBudget, charsPerToken } = ctx.config.extractTerms // ticket 05 — project config
		const chunks = chunkTranscriptByBudget(transcript.segments, tokenBudget, charsPerToken)
		const limiter = createConcurrencyLimiter(entry.concurrency)

		// Transcript rỗng (0 segment hoặc toàn segment rỗng chữ) → 0 LLM call —
		// semantic cũ trước Theme: entries: [] là done hợp lệ; không bao giờ xin
		// LLM tóm tắt/trích xuất văn bản rỗng (Theme call với '' là phí provider).
		// Vẫn ghi đủ 2 artifact (theme.json text rỗng là JSON hợp lệ) → done.
		const hasText = chunks.some((chunk) => chunk.text.trim().length > 0)
		let perChunk: Awaited<ReturnType<typeof callLlmJson<TermEntry[]>>>[]
		let theme: string
		if (!hasText) {
			perChunk = []
			theme = ''
		} else {
			try {
				// 1 call/phần + 1 Theme call — song song cùng concurrency pool, retry
				// trong run của callLlmJson (LLM_MAX_ATTEMPTS, cùng counts cho 2 loại
				// call); call nào hỏng hết attempt → stage fail (HALT)
				const themeInput = chunks[0]?.text ?? ''
				const [chunkResults, themeResult] = await Promise.all([
					Promise.all(
						chunks.map((chunk) =>
							limiter.run(() =>
								callLlmJson(entry, {
									system: SYSTEM_PROMPT,
									user: buildUserPrompt(ctx.config.sourceLanguage, ctx.config.targetLanguage, chunk.text),
									parse: parseTermEntries,
									label: chunk.id,
									onLog: ctx.publishLog,
									maxAttempts: LLM_MAX_ATTEMPTS
								})
							)
						)
					),
					limiter.run(() =>
						callLlmJson(entry, {
							system: THEME_SYSTEM_PROMPT,
							user: buildThemePrompt(ctx.config.sourceLanguage, themeInput),
							parse: parseThemeText,
							label: THEME_LABEL,
							onLog: ctx.publishLog,
							maxAttempts: LLM_MAX_ATTEMPTS
						})
					)
				])
				perChunk = chunkResults
				theme = themeResult.value
			} catch (error) {
				// LlmCallError mang label chunk/'theme' + số attempt — gắn phase 'extract'
				// cho engine ghi đúng errors/extract_terms.json
				const message = error instanceof Error ? error.message : String(error)
				throw stageError('extract', message)
			}
		}

		const entries = dedupKeepFirst(perChunk.flatMap((r) => r.value))
		// Ghi CẢ 2 artifact chỉ khi MỌI call thành công (không nửa vời — §2.1).
		// Ghi đè in-place (re-entry — re-run sinh lại cả Theme cùng lượt; terms.json
		// cũ do gate quản, stage không đụng)
		await Bun.write(termsCandidatesPath(ctx.projectId), JSON.stringify({ entries }, null, 2))
		await Bun.write(themePath(ctx.projectId), JSON.stringify({ text: theme } satisfies ThemeFile, null, 2))
	}
}
