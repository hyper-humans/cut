// Prompt polish iterate-until-fit (ticket build-subtitles-refactor 04 — design
// chốt trong .scratch/build-subtitles-refactor/issues/04-polish-loop-flags.md;
// đối chiếu VideoLingo core/prompts.py @ d2d5a046: VL không có vòng fit-mẫu
// dịch — length-fit post-hoc bằng align-split; mình tự thiết kế vòng fit qua
// feedback số đo).
//
// Call granularity (quyết Q1): 1 segment = 1 call, batch TẤT CẢ chunks của
// segment — LLM thấy trọn câu (mandate reorder có nghĩa), thuật ngữ nhất quán
// giữa chunks, số call giữ mặt bằng 1-segment-1-call của translate. Ranh giới
// cue do chunker sinh sẵn (1 chunk = 1 cue) — KHÔNG còn marks `\n` cắt cue
// trong prompt (bỏ maxCueChars).
//
// Vòng lặp (quyết Q2/Q5): tối đa POLISH_MAX_FIT_ATTEMPTS attempt fit — attempt
// 1 prompt tươi, attempt kế feedback kèm bản trước + số đo thực tế vs budget,
// chỉ đánh dấu chunk VƯỢT (chunk đã đạt giữ nguyên/chỉnh tối thiểu — re-call
// cả segment, không re-call chunk lẻ để giữ ngữ cảnh câu). Budget GIỮ NGUYÊN
// qua các attempt (không ×0.9 như write-to-fit cũ) — thông tin "vượt bao
// nhiêu" là đủ, không hạ thêm đích. Hết attempt → caller nhận bản ÍT VƯỢT
// NHẤT (min overshoot) đo được per chunk — không phải bản ngắn nhất tuyệt đối
// (không cắt từ bằng code); flag do timing tính cps trên duration hiển thị
// thật (quyết Q3 — polish KHÔNG tự gắn flag).
// Tách bạch với shape-retry của callLlmJson (parsePolishChunks throw → retry
// trong call, 2 mạng — POLISH_MAX_ATTEMPTS ở stage giữ nguyên).
//
// Fast-path (quyết Q4): KHÔNG có — mọi segment đều qua polish batch call
// (translate-quality 05: literal calque không được đi thẳng lên màn hình).
//
// Module PURE — LLM call + vòng fit do stage orchestrate (lab verify:
// .scratch/build-subtitles-refactor/polish-prompt-lab.ts). Mọi phép đếm NFC
// (charLen). Đã wire vào stages/build-subtitles.ts (ticket 07).
import { charLen } from './line-split'
import { getFreeTranslationRules } from './free-translation-rules'
import { getHanVietPolicyPrompt } from './hanviet-policy'
import { languageDisplayName } from './language-display-name'

// ── Hằng số thuật toán (Phụ lục A — hardcode, không config) ─────────────────

// Attempt fit tối đa (gồm attempt đầu) — charting "tối đa ~3"; riêng shape/
// transport retry vẫn 2 mạng mỗi call trong adapter (LLM_MAX_ATTEMPTS riêng).
export const POLISH_MAX_FIT_ATTEMPTS = 3

// ── Shapes ──────────────────────────────────────────────────────────────────

// 1 chunk đã cắt từ segment — input duy nhất của prompt (stage chuẩn bị từ
// ZhChunk của chunker + merge; window/duration không cần trong prompt).
export interface PolishChunk {
	text: string // canonical zh (gồm punctuation cuối — ngữ nghĩa cho LLM)
	budgetVi: number // charBudgetVi từ chunker — đích fit của dòng vi tương ứng
}

export interface PolishBatchPromptInput {
	sourceLanguage: string
	targetLanguage: string
	chunks: readonly PolishChunk[]
	literal: string // bản dịch hiện tại nguyên câu — draft, có thể sai thứ tự từ
	theme: string // Theme — inject mọi polish call (bối cảnh thể loại, register)
	stylePrompt: string | null
	hits: ReadonlyArray<{ word: string; vi: string }> // termbase hits của segment
}

// Bản trả về của attempt trước — feedback cho attempt kế (Q5: re-call cả
// segment, chunk đã đạt giữ nguyên/chỉnh tối thiểu)
export interface PolishAttemptFeedback {
	texts: readonly string[] // NFC, đúng số chunk
	overBudget: ReadonlySet<number> // index chunk vượt (so với budget lượt đó)
	attempt: number // attempt vừa xong (1-based) — báo "lần cuối" cho LLM
}

export const SYSTEM_PROMPT =
	'Bạn là chuyên gia trau chuốt phụ đề phim (pass expressiveness), fluent cả tiếng nguồn lẫn tiếng đích, am hiểu văn hoá hai bên — viết lại bản dịch cho tự nhiên theo từng chunk đã cắt sẵn, vừa khít thời lượng từng chunk. Chỉ trả về JSON, không giải thích thêm.'

// ── Prompt attempt 1 — tươi ─────────────────────────────────────────────────

export function buildPolishBatchPrompt(input: PolishBatchPromptInput): string {
	// Display name cho câu chữ mandate ("tiếng vi" → "tiếng Vietnamese") — ISO
	// code làm câu chữ kém tự nhiên cho LLM, cùng pattern translate (ticket 04)
	const tgt = languageDisplayName(input.targetLanguage)
	const src = languageDisplayName(input.sourceLanguage)
	const lines: string[] = []
	lines.push(
		`Viết lại bản dịch tiếng ${tgt} dưới đây thành phụ đề tự nhiên — bản dịch đã được chia sẵn thành ${input.chunks.length} chunk, mỗi chunk trở thành 1 cue hiển thị riêng biệt.`,
	)
	lines.push('')
	lines.push('MANDATE EXPRESSIVENESS — reflect từng câu trên bản dịch hiện tại trước khi viết lại:')
	lines.push(
		'1. Rà bản dịch hiện tại: chỉ ra chỗ calque (dịch từng chữ theo tiếng nguồn), chỗ cứng (mang cấu trúc ngữ pháp tiếng nguồn), chỗ dịch word-by-word.',
	)
	lines.push(
		`2. Viết lại chỗ đó tự nhiên theo thói quen nói tiếng ${tgt}; câu đã đọc trôi tự nhiên thì giữ nguyên ý và giọng.`,
	)
	lines.push(
		`3. Ưu tiên câu đọc trôi tự nhiên — TRONG GIỚI HẠN budget: phụ đề người xem phải ĐỌC KỊP, rút gọn mà vẫn đọc trôi thì hơn vượt budget.`,
	)
	lines.push('')
	lines.push(
		`MANDATE REORDER — bản dịch hiện tại là literal dịch máy, có thể SAI thứ tự từ (dịch word-by-word theo tiếng ${src}). Nguyên văn tiếng ${src} là nguồn nghĩa duy nhất: hiểu nghĩa qua nguyên văn, viết tiếng ${tgt} tự nhiên theo ngữ pháp tiếng ${tgt}, KHÔNG bám thứ tự từ của bản dịch hiện tại.`,
	)
	lines.push('')
	lines.push(
		`Nguyên văn tiếng ${src} đã cắt thành ${input.chunks.length} chunk (kèm budget ký tự) — viết ĐÚNG 1 dòng tiếng ${tgt} cho MỖI chunk, giữ thứ tự, không gộp chunk, không bỏ chunk:`,
	)
	input.chunks.forEach((chunk, i) => {
		lines.push(`[${i + 1}] (≤ ${chunk.budgetVi} ký tự) ${chunk.text}`)
	})
	lines.push('')
	lines.push('Bản dịch hiện tại (literal — tham khảo ý; có thể sai thứ tự từ):')
	lines.push(input.literal)
	if (input.stylePrompt && input.stylePrompt.trim().length > 0) {
		lines.push('')
		lines.push(`Style (bắt buộc theo): ${input.stylePrompt.trim()}`)
	}
	if (input.theme.trim().length > 0) {
		lines.push('')
		lines.push('Theme (tóm tắt nội dung video — giữ giọng văn, xưng hô nhất quán với Theme):')
		lines.push(input.theme.trim())
	}
	const hanVietPolicy = getHanVietPolicyPrompt(input.sourceLanguage, input.targetLanguage)
	if (hanVietPolicy) {
		lines.push('')
		lines.push(hanVietPolicy)
	}
	// Free Rules chống drift (line isolation + không bịa) — NHƯNG bỏ rule 3 bias
	// "prefer longer": đánh thẳng vào budget, nguyên nhân loop không hội tụ (lab
	// run 1). Budget rule riêng thay thế.
	lines.push('')
	lines.push(getFreeTranslationRules(input.targetLanguage, { dropCompressionBias: true }))
	if (input.hits.length > 0) {
		lines.push('')
		lines.push('Thuật ngữ BẮT BUỘC — khi các từ dưới đây xuất hiện, dùng ĐÚNG cách dịch đã chốt, không cắt ngắn thuật ngữ để vừa budget:')
		for (const hit of input.hits) lines.push(`- ${hit.word} = ${hit.vi}`)
	}
	lines.push('')
	lines.push(BUDGET_RULE_VI)
	lines.push('')
	lines.push(
		`Trả về JSON đúng dạng {"chunks": ["dòng chunk 1", "dòng chunk 2", ...]} — đúng ${input.chunks.length} chuỗi, đúng thứ tự, không chuỗi rỗng, không thêm trường nào khác.`,
	)
	return lines.join('\n')
}

// Rule budget — vị trí CUỐI trước JSON shape (recency: attempt 1 lab run
// bị bias "câu dài tự nhiên" thắng instruction cắt)
const BUDGET_RULE_VI =
	'CHAR BUDGET — ràng buộc CAO NHẤT: dòng của chunk nào PHẢI ≤ budget ghi ở chunk đó (khoảng trắng tính), không vượt kể cả 1 ký tự. ' +
	'Khi cần rút: bỏ từ đệm/intensifier nhẹ/modifier suy được từ ngữ cảnh trước, giữ thuật ngữ BẮT BUỘC + ý chính; câu ngắn gọn kiểu phụ đề là chấp nhận được. ' +
	'Riêng khi budget nhỏ hơn cả thuật ngữ BẮT BUỘC + nghĩa tối thiểu: trả bản ngắn nhất còn đọc được — đừng xáo câu vô nghĩa hay cắt thuật ngữ để ép vừa.'

// ── Prompt attempt ≥ 2 — feedback số đo ─────────────────────────────────────

// Attempt giữa: re-call cả segment (Q5) — chunk đã đạt giữ nguyên/chỉnh tối
// thiểu; chunk VƯỢT → chỉ dẫn cắt với số dư cụ thể. Budget giữ nguyên (Q2).
export function buildPolishRetryPrompt(
	input: PolishBatchPromptInput,
	previous: PolishAttemptFeedback,
): string {
	const base = buildPolishBatchPrompt(input)
	const lines: string[] = [base, '']
	lines.push(
		`KẾT QUẢ LẦN TRƯỚC (attempt ${previous.attempt}) — chunk đánh dấu ✗ vẫn vượt budget; viết lại TOÀN BỘ theo chỉ dẫn từng dòng, ĐẾM ký tự từng dòng trước khi trả lời:`,
	)
	previous.texts.forEach((text, i) => {
		const budget = input.chunks[i]?.budgetVi
		const measured = charLen(text)
		const mark =
			previous.overBudget.has(i) && budget !== undefined
				? ` ✗ VƯỢT: ${measured}/${budget} ký tự — phải cắt bớt ít nhất ${measured - budget} ký tự (bỏ từ đệm, modifier không thiết yếu; GIỮ thuật ngữ BẮT BUỘC nguyên vẹn + ý chính)`
				: ` ✓ đã đạt ${measured}/${budget} — giữ nguyên hoặc chỉ chỉnh tối thiểu`
		lines.push(`[${i + 1}]${mark} ${text}`)
	})
	return lines.join('\n')
}

// ── Prompt attempt cuối — trim-style (pattern get_subtitle_trim_prompt VL) ──

// Attempt cuối không lặp lại thân bài đầy đủ (model đã có 2 lượt mà vẫn vượt
// — mandate dài làm loãng); chỉ việc cắt: liệt kê chunk vượt + số dư + ví dụ
// before→after (anchor hành vi như 4 ví dụ của VL). Vẫn kèm nguyên văn zh +
// terms: cắt không ngữ cảnh đã phá thuật ngữ ("Chiến Giáp" thay "Sinh Vật
// Chiến Giáp") và xáo trật tự ở lab run 3. Chunk ✓ copy nguyên.
// Không xáo vô nghĩa: structural (budget < thuật ngữ) trả ngắn nhất còn đọc.
export function buildPolishTrimPrompt(
	input: PolishBatchPromptInput,
	previous: PolishAttemptFeedback,
): string {
	const lines: string[] = []
	lines.push(
		'Đây là lượt RÚT GỌN CUỐI CÙNG cho phụ đề — các dòng dưới đây vẫn vượt budget ký tự (người xem phải đọc kịp thời gian hiển thị).',
	)
	lines.push('')
	lines.push('Cách rút, theo thứ tự ưu tiên:')
	lines.push('1. Bỏ từ đệm ("đã", "rồi", "cùng", "thì"), bỏ intensifier nhẹ ("khá", "hơi", "lắm"), bỏ modifier suy được từ ngữ cảnh.')
	lines.push('2. Nén cụm từ dài thành từ ngắn đồng nghĩa ("quay đầu lại nhìn về phía sau" → "quay đầu nhìn lại").')
	lines.push('3. Giữ nguyên thuật ngữ BẮT BUỘC (đúng từng chữ như liệt kê dưới đây), giữ đúng nghĩa theo nguyên văn, giữ trật tự câu tự nhiên — nếu rút hết mọi thứ còn rút được mà vẫn vượt: trả bản ngắn nhất còn đọc được, đừng xáo câu vô nghĩa hay cắt thuật ngữ.')
	lines.push('')
	lines.push('ĐÍCH RÚT: mỗi dòng nhắm VƯỢT TỎI ~3 ký tự dưới budget (không đuổi sát limit — đếm sai 1-2 ký tự là vỡ); không chắc chắn thì rút thêm 1-2 từ nữa.')
	lines.push('')
	lines.push('Ví dụ mức rút kỳ vọng:')
	lines.push('- "hắn chậm rãi quay đầu lại nhìn về phía sau" → "hắn quay đầu nhìn lại"')
	lines.push('- "một luồng sát khí lạnh lẽo lan tỏa khắp bốn phía" → "sát khí lạnh tỏa ra bốn phía"')
	if (input.hits.length > 0) {
		lines.push('')
		lines.push('Thuật ngữ BẮT BUỘC (không cắt ngắn):')
		for (const hit of input.hits) lines.push(`- ${hit.word} = ${hit.vi}`)
	}
	lines.push('')
	lines.push('Nguyên văn tiếng nguồn từng chunk (rút vẫn phải đúng nghĩa đây):')
	input.chunks.forEach((chunk, i) => {
		lines.push(`[${i + 1}] ${chunk.text}`)
	})
	lines.push('')
	lines.push('Các dòng cần rút:')
	previous.texts.forEach((text, i) => {
		const budget = input.chunks[i]?.budgetVi
		const measured = charLen(text)
		if (previous.overBudget.has(i) && budget !== undefined) {
			lines.push(`[${i + 1}] (${measured} ký tự — rút xuống ≤ ${budget}) ${text}`)
		}
	})
	lines.push('')
	lines.push('Các dòng đã đạt — COPY NGUYÊN VĂN, không đổi một ký tự:')
	previous.texts.forEach((text, i) => {
		const budget = input.chunks[i]?.budgetVi
		if (!previous.overBudget.has(i)) {
			lines.push(`[${i + 1}] (đã đạt ${charLen(text)}/${budget}) ${text}`)
		}
	})
	lines.push('')
	lines.push('SAU KHI RÚT, ĐẾM LẠI ký tự từng dòng cần rút — trả lời còn vượt là sai yêu cầu.')
	lines.push('')
	lines.push(
		`Trả về JSON đúng dạng {"chunks": ["dòng chunk 1", "dòng chunk 2", ...]} — đủ ${input.chunks.length} chuỗi đúng thứ tự (dòng đã đạt giữ nguyên), không thêm trường nào khác.`,
	)
	return lines.join('\n')
}

// ── Parse structured output {"chunks": [...]} ───────────────────────────────

// Shape nghiêm: object {chunks}, đúng số phần tử, mỗi phần tử string non-empty
// — lệch bất kỳ → throw (attempt hỏng trong callLlmJson, shape-retry xử lý).
// NFC normalize từng phần tử ở đây; KHÔNG collapse whitespace (serialize tự
// xử ở split-line; dấu câu vi giữ nguyên).
export function parsePolishChunks(raw: unknown, expectedCount: number): string[] {
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
		throw new Error('structured output không phải object {chunks}')
	}
	const { chunks } = raw as Record<string, unknown>
	if (!Array.isArray(chunks)) throw new Error('structured output thiếu chunks (array)')
	if (chunks.length !== expectedCount) {
		throw new Error(`chunks sai số phần tử: nhận ${chunks.length}, cần ${expectedCount}`)
	}
	return chunks.map((item, i) => {
		if (typeof item !== 'string') throw new Error(`chunks[${i}] không phải string`)
		const text = item.normalize('NFC')
		if (text.trim().length === 0) throw new Error(`chunks[${i}] rỗng`)
		return text
	})
}
