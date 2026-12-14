// Stage translate (ticket 04 — spec pipeline-step-spec §4.5 revise; split-first
// literal-fidelity 02/03/05): 1 segment = 1 call (không batch — latency xử bởi
// concurrency), các call song song theo concurrency của provider entry.
//
// Split-first (literal-fidelity 03 — user chốt sau research VideoLingo):
// punctuation thuộc CODE, LLM không emit dấu nào cả. Text segment được
// pure/zh-clause-split tách thành pieces KHÔNG dấu + marks theo thứ tự; LLM
// dịch danh sách pieces với origin-echo (bắt model đọc lại đúng nguyên văn
// từng piece — pattern VideoLingo {origin, direct}, biến thành gate thật mà
// VideoLingo không có); code ghép pieces + insert dấu đã map 1:1 (ticket 02:
// `，、`→`,`, `。`→`.`, `？`→`?`, `！`→`!`, `；`→`;`, `：`→`:`, `…`→`…`) rồi mới
// ghi translation.json — schema {segments: [{segmentId, literal}]} KHÔNG đổi
// (ADR 0003), consumer không biết gì thay đổi. Gate trong parse: đúng số
// pieces, origin echo chính xác từng ký tự (NFC), literal piece không chứa
// mark nào — lệch bất kỳ → attempt hỏng → retry (LLM_MAX_ATTEMPTS) → hết →
// HALT errors/translate.json (gỡ một phần quyết "không enforcement nội dung"
// cũ — chỉ ở mức cấu trúc + dấu, meaning vẫn prompt-mandate: literal-fidelity
// 04 — không thêm đại từ/giống/hình ảnh, dịch sát từng piece).
//
// Prompt mandate FAITHFULNESS: persona dịch giả phụ đề chuyên nghiệp fluent
// cả 2 tiếng + nguyên tắc sát nghĩa (port benchmark từ creator
// prompts.py:404-435) + Hán Việt Policy (chỉ zh→vi, module dùng chung
// pure/hanviet-policy.ts) + Theme inject mọi call (theme.json, output
// extract_terms — thiếu/hỏng → fail rõ ràng phase load + HALT). Prompt kèm
// NGUYÊN VĂN câu trước + câu sau (nếu có, còn dấu — chỉ tham khảo) — không
// kèm bản dịch câu trước (chạy song song, chưa chắc xong); biên đầu/cuối
// transcript chỉ có 1 phía context. Term retrieval code-side: exact substring
// match `word` (từ terms.json) trên text nguyên vẹn của segment → inject CHỈ
// các hit (word = vi, lệnh BẮT BUỘC dùng đúng); termbase rỗng hoặc không hit
// → dịch tự do theo nguyên tắc sát nghĩa + Policy (không phải dịch trôi).
// segmentId do request quy định, LLM không trả lại (map kết quả theo thứ tự
// request). Phases: load | translate. Retry tối đa 3 attempt trong run
// (transient + JSON hỏng + gate vi phạm) nằm trong adapter LLM; vẫn hỏng →
// throw phase → engine ghi error file + HALT. Re-run cả step, không per-call
// cache.
import { readTheme, readTerms, readTranscriptRequired, translationPath } from '../artifacts'
import type { StageContext, StageExecutor } from '../engine'
import { callLlmJson, createConcurrencyLimiter, LLM_MAX_ATTEMPTS } from '../providers/llm'
import { getHanVietPolicyPrompt } from '../pure/hanviet-policy'
import { languageDisplayName } from '../pure/language-display-name'
import {
	findForbiddenMark,
	joinLiteralPieces,
	normalizePieceLiteral,
	splitZhClauses
} from '../pure/zh-clause-split'
import { stageError } from '../spawn'
import type { TermEntry, TranslationFile } from '../types'

// ── Term retrieval — exact substring match, chỉ hit mới inject ──────────────

// `word` khớp nguyên chuỗi con trong text segment NGUYÊN VĂN (String.includes
// — exact substring, spec §4.5); word rỗng không bao giờ hit. Thứ tự kết quả
// giữ thứ tự termbase — prompt ổn định theo terms.json.
export function findTermHits(segmentText: string, entries: TermEntry[]): TermEntry[] {
	return entries.filter((e) => e.word.length > 0 && segmentText.includes(e.word))
}

// ── Structured output contract {pieces: [{origin, literal}]} + gate ─────────

// Parse + gate pieces cho 1 segment — throw → attempt hỏng (JSON hỏng/shape
// sai/gate vi phạm cùng tính 1 attempt, retry trong callLlmJson). Gate
// (literal-fidelity 03): đúng số pieces, origin echo chính xác (NFC), literal
// piece sạch dấu (punctuation thuộc code) và không rỗng.
export function makePiecesParser(expected: readonly string[]): (raw: unknown) => string[] {
	return (raw) => {
		if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
			throw new Error('structured output không phải object {pieces}')
		}
		const { pieces } = raw as Record<string, unknown>
		if (!Array.isArray(pieces)) throw new Error('structured output thiếu pieces (array)')
		if (pieces.length !== expected.length) {
			throw new Error(`pieces sai số phần tử: nhận ${pieces.length}, cần ${expected.length}`)
		}
		return pieces.map((item, i) => {
			if (typeof item !== 'object' || item === null || Array.isArray(item)) {
				throw new Error(`pieces[${i}] không phải object {origin, literal}`)
			}
			const { origin, literal } = item as Record<string, unknown>
			if (typeof origin !== 'string') throw new Error(`pieces[${i}] thiếu origin (string)`)
			if (typeof literal !== 'string') throw new Error(`pieces[${i}] thiếu literal (string)`)
			if (origin.normalize('NFC') !== expected[i].normalize('NFC')) {
				throw new Error(`pieces[${i}] origin không khớp nguyên văn (echo sai)`)
			}
			const clean = normalizePieceLiteral(literal)
			if (clean.length === 0) throw new Error(`pieces[${i}] literal rỗng`)
			const mark = findForbiddenMark(clean)
			if (mark !== null) {
				throw new Error(`pieces[${i}] literal chứa mark '${mark}' — LLM không được emit dấu câu`)
			}
			return clean
		})
	}
}

// ── Prompt per segment (pieces + origin-echo) — mandate faithfulness ────────
// Persona dịch giả phụ đề chuyên nghiệp + nguyên tắc sát nghĩa port benchmark
// từ creator (hypers/creator/app/steps/prompts.py:404-435 — đã benchmark C2);
// generalize theo cặp ngôn ngữ qua display name. Hán Việt Policy inject qua
// module dùng chung (chỉ zh→vi, module tự trả ''); Theme section inject khi có
// (bối cảnh chung, register thống nhất toàn video). Termbase hits BẮT BUỘC,
// nguyên văn câu trước/sau, 1 câu/call (danh sách pieces trong 1 call), JSON
// {"pieces": [{origin, literal}]}.

const SYSTEM_PROMPT =
	'Bạn là dịch giả phụ đề chuyên nghiệp. Chỉ trả về JSON, không giải thích thêm.'

export interface TranslatePromptInput {
	sourceLanguage: string
	targetLanguage: string
	theme?: string // Theme (tóm tắt 2 câu) — inject mọi call khi có (§4.5 revise)
	prev?: string // nguyên văn câu trước (còn dấu) — KHÔNG kèm bản dịch (chạy song song)
	next?: string // nguyên văn câu sau (còn dấu)
	pieces: string[] // các clause KHÔNG dấu của câu cần dịch (pure/zh-clause-split)
	hits: TermEntry[] // chỉ các hit — termbase rỗng/không hit → mảng rỗng (dịch tự do + Policy)
}

export function buildUserPrompt(input: TranslatePromptInput): string {
	const src = languageDisplayName(input.sourceLanguage)
	const tgt = languageDisplayName(input.targetLanguage)
	const lines: string[] = []

	// Persona + Task (creator prompts.py:404-420) — giữ persona benchmark; Task
	// chuyển sang danh sách pieces (split-first — literal-fidelity 03)
	lines.push('## Role')
	lines.push(
		`You are a professional Netflix subtitle translator, fluent in both ${src} and ${tgt}, as well as their respective cultures.`,
		`Your expertise lies in accurately understanding the semantics and structure of the original ${src} text and faithfully translating it into ${tgt} while preserving the original meaning.`,
		'',
		'## Task',
		`We have ONE line of original ${src} video dialogue that needs to be translated into ${tgt}. The line is pre-split into an ORDERED list of clauses below — punctuation has been stripped and will be re-attached programmatically from the original line.`,
		'',
		'<translation_principles>',
		'1. Faithful to the original: Accurately convey the content and meaning of the original text, without arbitrarily changing, adding, or omitting content.',
		'2. Accurate terminology: Use professional terms correctly and maintain consistency in terminology.',
		'3. Understand the context: Fully comprehend and reflect the background and contextual relationships of the text.',
		'</translation_principles>',
		'',
		'<output_rules>',
		`1. Return EXACTLY ${input.pieces.length} clause translations, in the SAME order as the input list.`,
		'2. Each clause translation must contain NO punctuation at all — no commas, periods, question/exclamation marks, colons, semicolons, quotes, dashes, parentheses, or ellipses.',
		'3. Do not add pronouns, gender markers, connectives, or imagery absent from the original clause — translate only what the clause says.',
		'4. Copy each clause back character-for-character in its "origin" field.',
		'</output_rules>',
		''
	)

	// Ngữ cảnh nguyên văn câu trước/sau (creator: previous/subsequent content) —
	// còn dấu, chỉ để tham khảo (giữ flow giữa các câu; pieces trong câu thì do
	// thứ tự + origin echo giữ)
	if (input.prev !== undefined || input.next !== undefined) {
		lines.push('Ngữ cảnh nguyên văn (chỉ để tham khảo — KHÔNG dịch, KHÔNG đưa vào kết quả):')
		if (input.prev !== undefined) lines.push(`Câu trước: ${input.prev}`)
		if (input.next !== undefined) lines.push(`Câu sau: ${input.next}`)
		lines.push('')
	}

	// Theme (creator: Content Summary) — inject mọi call khi có artifact
	if (input.theme !== undefined && input.theme.trim().length > 0) {
		lines.push('Theme của video (bối cảnh chung — giữ register/giọng văn thống nhất trên toàn video):')
		lines.push(input.theme.trim())
		lines.push('')
	}

	// Termbase hits BẮT BUỘC (creator: Points to Note) — cơ chế hiện có giữ nguyên
	if (input.hits.length > 0) {
		lines.push('Thuật ngữ BẮT BUỘC — khi các từ dưới đây xuất hiện trong câu, dùng ĐÚNG cách dịch đã chốt:')
		for (const hit of input.hits) lines.push(`- ${hit.word} = ${hit.vi}`)
		lines.push('')
	}

	// Hán Việt Policy (creator inject cuối shared_prompt) — module trả '' khi
	// cặp không phải zh→vi → lặng lẽ bỏ qua
	const policy = getHanVietPolicyPrompt(input.sourceLanguage, input.targetLanguage)
	if (policy) lines.push(policy, '')

	// Danh sách pieces nguyên văn + định dạng output — origin echo bắt model
	// đọc lại đúng text từng clause trước khi dịch nó
	lines.push(`Câu gốc (${src}) đã tách clause — mỗi dòng 1 clause, KHÔNG dấu câu:`)
	input.pieces.forEach((piece, i) => {
		lines.push(`[${i + 1}] ${piece}`)
	})
	lines.push('')
	lines.push(
		`Trả về JSON đúng dạng {"pieces": [{"origin": "<clause nguyên văn>", "literal": "<bản dịch ${tgt} của clause, KHÔNG dấu câu>"}]} — đúng ${input.pieces.length} phần tử đúng thứ tự, không thêm trường nào khác.`
	)
	return lines.join('\n')
}

// ── Executor ────────────────────────────────────────────────────────────────

export const translateStage: StageExecutor = {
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
			'transcript.json không đọc/parse được — translate cần output của transcribe'
		)
		const terms = await readTerms(ctx.projectId)
		if (!terms) {
			throw stageError(
				'load',
				'terms.json không đọc/parse được — translate cần terms (output của extract_terms); re-run extract_terms để sinh lại'
			)
		}
		// Theme (§4.5 revise) — thiếu/hỏng shape → HALT ngay ở load: Translate
		// không bao giờ lặng lẽ chạy thiếu bối cảnh (spec effort, user story 12)
		const theme = await readTheme(ctx.projectId)
		if (!theme) {
			throw stageError(
				'load',
				'theme.json không đọc/parse được — translate cần Theme (output extract_terms) làm bối cảnh chung; re-run extract_terms để sinh lại'
			)
		}
		await ctx.setPhase('translate')

		// Split-first (literal-fidelity 03): tách TRƯỚC mọi call — text degenerate
		// (rỗng / bắt đầu bằng dấu) → HALT với segment id, không lặng lẽ dịch piece rỗng
		const splits = transcript.segments.map((segment) => {
			const split = splitZhClauses(segment.text)
			if (!split) {
				throw stageError(
					'translate',
					`segment ${segment.id}: text rỗng hoặc bắt đầu bằng dấu câu — không tách được pieces (split-first yêu cầu piece đầu không rỗng)`
				)
			}
			return split
		})

		const limiter = createConcurrencyLimiter(entry.concurrency)

		// 1 segment = 1 call (danh sách pieces của segment nằm trong cùng call),
		// song song theo concurrency — retry trong run của callLlmJson
		// (LLM_MAX_ATTEMPTS = 3; gate vi phạm cũng tính 1 attempt). Promise.all +
		// limiter giữ đúng thứ tự request → map kết quả theo index (segmentId do
		// request quy định, LLM không trả lại). Theme inject vào MỌI call.
		let results: Array<Awaited<ReturnType<typeof callLlmJson<string[]>>>>
		try {
			results = await Promise.all(
				transcript.segments.map((segment, i) =>
					limiter.run(() =>
						callLlmJson(entry, {
							system: SYSTEM_PROMPT,
							user: buildUserPrompt({
								sourceLanguage: ctx.config.sourceLanguage,
								targetLanguage: ctx.config.targetLanguage,
								theme: theme.text,
								prev: i > 0 ? transcript.segments[i - 1]?.text : undefined,
								next: i < transcript.segments.length - 1 ? transcript.segments[i + 1]?.text : undefined,
								pieces: splits[i].pieces,
								hits: findTermHits(segment.text, terms.entries)
							}),
							parse: makePiecesParser(splits[i].pieces),
							label: segment.id,
							onLog: ctx.publishLog,
							maxAttempts: LLM_MAX_ATTEMPTS
						})
					)
				)
			)
		} catch (error) {
			// LlmCallError mang label segment + số attempt — gắn phase 'translate'
			// cho engine ghi đúng errors/translate.json
			const message = error instanceof Error ? error.message : String(error)
			throw stageError('translate', message)
		}

		// Ghép pieces + insert dấu đã map (ticket 02) — punctuation thuộc code,
		// LLM không emit dấu nào. Ghi đè in-place (re-entry — re-run cả step,
		// không per-call cache). Không timing: mọi consumer (build_subtitles, dub)
		// tra transcript qua segmentId (spec §4.5 + nguyên tắc 10).
		const translation: TranslationFile = {
			segments: transcript.segments.map((segment, i) => ({
				segmentId: segment.id,
				literal: joinLiteralPieces(results[i].value, splits[i].marks)
			}))
		}
		await Bun.write(translationPath(ctx.projectId), JSON.stringify(translation, null, 2))
	}
}
