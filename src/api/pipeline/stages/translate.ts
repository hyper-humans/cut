// Stage translate (ticket 04 — spec pipeline-step-spec §4.5 revise): 1 segment
// = 1 call (không batch — latency xử bởi concurrency), các call song song theo
// concurrency của provider entry. Prompt mandate FAITHFULNESS: persona dịch giả
// phụ đề chuyên nghiệp fluent cả 2 tiếng + nguyên tắc sát nghĩa (port benchmark
// từ creator prompts.py:404-435) + Hán Việt Policy (chỉ zh→vi, module dùng
// chung pure/hanviet-policy.ts) + Theme inject mọi call (theme.json, output
// extract_terms — thiếu/hỏng → fail rõ ràng phase load + HALT: Translate không
// bao giờ lặng lẽ chạy thiếu bối cảnh). Prompt kèm NGUYÊN VĂN câu trước + câu
// sau (nếu có) — không kèm bản dịch câu trước (chạy song song, chưa chắc xong);
// biên đầu/cuối transcript chỉ có 1 phía context. Term retrieval code-side:
// exact substring match `word` (từ terms.json) trên text của segment → inject
// CHỈ các hit (word = vi, lệnh BẮT BUỘC dùng đúng); termbase rỗng hoặc không
// hit → dịch tự do theo nguyên tắc sát nghĩa + Policy (không phải dịch trôi).
// Response structured output chỉ {textLiteral} — segmentId do request quy định,
// LLM không trả lại (map kết quả theo thứ tự request). Enforcement chỉ prompt —
// KHÔNG code post-check, không corrective retry, không flag vi phạm (quyết
// user đã lock). Artifact translation.json = {segments: [{segmentId,
// textLiteral}]} — không timing (mọi consumer tra transcript qua segmentId).
// Phases: load | translate. Retry tối đa 3 attempt trong run (transient + JSON
// hỏng) nằm trong adapter LLM; vẫn hỏng → throw phase → engine ghi error file
// + HALT. Re-run cả step, không per-call cache.
import { readTheme, readTerms, readTranscriptRequired, translationPath } from '../artifacts'
import type { StageContext, StageExecutor } from '../engine'
import { callLlmJson, createConcurrencyLimiter, LLM_MAX_ATTEMPTS } from '../providers/llm'
import { getHanVietPolicyPrompt } from '../pure/hanviet-policy'
import { languageDisplayName } from '../pure/language-display-name'
import { stageError } from '../spawn'
import type { TermEntry, TranslationFile } from '../types'

// ── Term retrieval — exact substring match, chỉ hit mới inject ──────────────

// `word` khớp nguyên chuỗi con trong text segment (String.includes — exact
// substring, spec §4.5); word rỗng không bao giờ hit. Thứ tự kết quả giữ thứ
// tự termbase — prompt ổn định theo terms.json.
export function findTermHits(segmentText: string, entries: TermEntry[]): TermEntry[] {
	return entries.filter((e) => e.word.length > 0 && segmentText.includes(e.word))
}

// ── Structured output contract {textLiteral} ────────────────────────────────

// Parse JSON thô thành textLiteral — throw → attempt hỏng (JSON hỏng/shape sai
// tính 1 attempt). Shape-only: string rỗng vẫn hợp lệ (không enforcement nội
// dung — quyết user đã lock).
export function parseTextLiteral(raw: unknown): string {
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
		throw new Error('structured output không phải object {textLiteral}')
	}
	const { textLiteral } = raw as Record<string, unknown>
	if (typeof textLiteral !== 'string') throw new Error('structured output thiếu textLiteral (string)')
	return textLiteral
}

// ── Prompt per segment — mandate faithfulness (spec §4.5 revise, ticket 04) ──
// Persona dịch giả phụ đề chuyên nghiệp + nguyên tắc sát nghĩa port benchmark
// từ creator (hypers/creator/app/steps/prompts.py:404-435 — đã benchmark C2);
// generalize theo cặp ngôn ngữ qua display name (creator dùng display name
// trong câu chữ persona). Hán Việt Policy inject qua module dùng chung (chỉ
// zh→vi, module tự trả ''); Theme section inject khi có (bối cảnh chung,
// register thống nhất toàn video). Giữ nguyên plumbing hiện có: Termbase hits
// BẮT BUỘC, nguyên văn câu trước/sau, 1 câu/call, JSON {"textLiteral"}.

const SYSTEM_PROMPT =
	'Bạn là dịch giả phụ đề chuyên nghiệp. Chỉ trả về JSON, không giải thích thêm.'

export interface TranslatePromptInput {
	sourceLanguage: string
	targetLanguage: string
	theme?: string // Theme (tóm tắt 2 câu) — inject mọi call khi có (§4.5 revise)
	prev?: string // nguyên văn câu trước — KHÔNG kèm bản dịch (chạy song song)
	text: string // câu cần dịch
	next?: string // nguyên văn câu sau
	hits: TermEntry[] // chỉ các hit — termbase rỗng/không hit → mảng rỗng (dịch tự do + Policy)
}

export function buildUserPrompt(input: TranslatePromptInput): string {
	const src = languageDisplayName(input.sourceLanguage)
	const tgt = languageDisplayName(input.targetLanguage)
	const lines: string[] = []

	// Persona + Task (creator prompts.py:404-420) — cut dịch 1 câu/call nên
	// Task chữ "line" thay vì chunk "line by line" của creator
	lines.push('## Role')
	lines.push(
		`You are a professional Netflix subtitle translator, fluent in both ${src} and ${tgt}, as well as their respective cultures.`,
		`Your expertise lies in accurately understanding the semantics and structure of the original ${src} text and faithfully translating it into ${tgt} while preserving the original meaning.`,
		'',
		'## Task',
		`We have a line of original ${src} video dialogue that needs to be directly translated into ${tgt}. This line comes from a specific context and may contain specific themes and terminology.`,
		'',
		`1. Translate the original ${src} line into ${tgt}`,
		'2. Ensure the translation is faithful to the original, accurately conveying the original meaning',
		'3. Consider the context and professional terminology',
		''
	)

	// Ngữ cảnh nguyên văn câu trước/sau (creator: previous/subsequent content)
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

	// Nguyên tắc sát nghĩa (creator: translation_principles, verbatim)
	lines.push(
		'<translation_principles>',
		'1. Faithful to the original: Accurately convey the content and meaning of the original text, without arbitrarily changing, adding, or omitting content.',
		'2. Accurate terminology: Use professional terms correctly and maintain consistency in terminology.',
		'3. Understand the context: Fully comprehend and reflect the background and contextual relationships of the text.',
		'</translation_principles>',
		'',
		'Câu cần dịch:',
		input.text,
		'',
		'Trả về JSON đúng dạng {"textLiteral": "<bản dịch>"} — chỉ có trường textLiteral, không thêm trường nào khác.'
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

		const limiter = createConcurrencyLimiter(entry.concurrency)

		// 1 segment = 1 call, song song theo concurrency — retry trong run của
		// callLlmJson (LLM_MAX_ATTEMPTS = 3); segment hỏng hết attempt → stage
		// fail (HALT). Promise.all + limiter giữ đúng thứ tự request → map kết
		// quả theo index (segmentId do request quy định, LLM không trả lại).
		// Theme inject vào MỌI call (bối cảnh chung toàn video).
		let results: Array<Awaited<ReturnType<typeof callLlmJson<string>>>>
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
								text: segment.text,
								next: i < transcript.segments.length - 1 ? transcript.segments[i + 1]?.text : undefined,
								hits: findTermHits(segment.text, terms.entries)
							}),
							parse: parseTextLiteral,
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

		// Ghi đè in-place (re-entry — re-run cả step, không per-call cache).
		// Không timing: mọi consumer (build_subtitles, dub) tra transcript qua
		// segmentId (spec §4.5 + nguyên tắc 10).
		const translation: TranslationFile = {
			segments: transcript.segments.map((segment, i) => ({
				segmentId: segment.id,
				textLiteral: results[i]?.value ?? ''
			}))
		}
		await Bun.write(translationPath(ctx.projectId), JSON.stringify(translation, null, 2))
	}
}
