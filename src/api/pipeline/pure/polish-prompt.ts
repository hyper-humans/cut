// Prompt polish iterate-until-fit (ticket build-subtitles-refactor 04 — design
// chốt trong .scratch/build-subtitles-refactor/issues/04-polish-loop-flags.md;
// đối chiếu VideoLingo core/prompts.py @ d2d5a046: VL không có vòng fit-mẫu
// dịch — length-fit post-hoc bằng align-split; mình tự thiết kế vòng fit qua
// feedback số đo).
//
// PIVOT quality-first (post-ship feedback 2026-12-13 — user duyệt output thật
// trên gate UI: polish TỆ hơn literal do ép budget — mất từ chức năng đầu câu,
// cụt từ ghép "chiến đấu"→"chiến", mất chủ ngữ, cụm vô nghĩa "khôn cùng".
// User chốt: chấp nhận giọng đọc nhanh hơn (cps cao), quality > fit). Thứ tự
// ưu tiên ĐẢO NGƯỢC: (1) tự nhiên + đủ ý như bản dịch con người — (2) vừa
// budget. Budget là đích MỀM: cấm cắt từ chức năng/chỉ định, cấm cụt từ ghép,
// cấm bỏ chủ ngữ/vị ngữ; không vừa được mà không mất ý → trả bản đủ ý (vượt).
// Về budget side: CHAR_BUDGET_FACTOR 1.0 + cps default 20 (= ngưỡng flag —
// fit ⟺ đọc kịp SDH; ticket 06/07).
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
// cả segment, không re-call chunk lẻ để giữ ngữ cảnh câu). Feedback chỉ dẫn
// CHỈNH TỐI THIỆU (rút từ đệm — không cắt từ chức năng; không rút được mà
// không mất ý → trả nguyên bản). Budget GIỮ NGUYÊN qua các attempt. Hết
// attempt → caller nhận bản ÍT VƯỢT NHẤT (min overshoot) đo được per chunk —
// không phải bản ngắn nhất tuyệt đối (không cắt từ bằng code); flag do timing
// tính cps trên duration hiển thị thật (quyết Q3 — polish KHÔNG tự gắn flag).
// Tách bạch với shape-retry của callLlmJson (parsePolishChunks throw → retry
// trong call, 2 mạng — POLISH_MAX_ATTEMPTS ở stage giữ nguyên).
//
// Attempt cuối (trim): SOFT — bỏ đích rút âm ~3 ký tự của design cũ; chỉ liệt
// kê kỹ thuật nén từ đệm + giới hạn không mất ý (giữ thuật ngữ/khung câu) +
// zh + terms context (không cắt mù không ngữ cảnh — lab run 3 đã chứng minh
// phá thuật ngữ). Rút thêm sẽ mất ý → trả nguyên bản.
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
import { getViNaturalnessRulesPrompt } from './vi-naturalness-rules'

// ── Hằng số thuật toán (Phụ lục A — hardcode, không config) ─────────────────

// Attempt fit tối đa (gồm attempt đầu) — charting "tối đa ~3"; riêng shape/
// transport retry vẫn 2 mạng mỗi call trong adapter (LLM_MAX_ATTEMPTS riêng).
// Chỉnh 07b: lab quyết attempt 3 giữ/bỏ theo quality bar — nếu trim softened
// vẫn đốt ý thì hạ 2.
export const POLISH_MAX_FIT_ATTEMPTS = 3

// ── Shapes ──────────────────────────────────────────────────────────────────

// 1 chunk đã cắt từ segment — input duy nhất của prompt (stage chuẩn bị từ
// ZhChunk của chunker + merge; window/duration không cần trong prompt).
export interface PolishChunk {
	text: string // canonical zh (gồm punctuation cuối — ngữ nghĩa cho LLM)
	budgetVi: number // charBudgetVi từ chunker — đích fit của dòng vi tương ứng
	// Chunk gộp fragment bị clamp budget ở ceiling hiển thị (dub-quality 10):
	// prompt cấp GIẤY PHÉP NÉN — bỏ modifier/chi tiết phụ, vì 1 cue ≤ 84 ký tự
	// đọc được thắng cue flash mảnh và thắng phụ đề tràn 2 dòng. Mặc định false
	// (chunk thường: quality-first "đừng đốt ý để vừa chữ" giữ nguyên).
	hardCeiling?: boolean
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
	'Bạn là chuyên gia trau chuốt phụ đề phim (pass expressiveness), fluent cả tiếng nguồn lẫn tiếng đích, am hiểu văn hoá hai bên — viết lại bản dịch cho tự nhiên và ĐỦ Ý như bản dịch của con người theo từng chunk đã cắt sẵn; vừa budget ký tự là mục tiêu thứ hai, không bao giờ đốt ý (mất từ, cụt câu) để vừa chữ. Chỉ trả về JSON, không giải thích thêm.'

// ── Prompt attempt 1 — tươi ─────────────────────────────────────────────────

export function buildPolishBatchPrompt(input: PolishBatchPromptInput): string {
	// Display name cho câu chữ mandate ("tiếng vi" → "tiếng Vietnamese") — ISO
	// code làm câu chữ kém tự nhiên cho LLM, cùng pattern translate (ticket 04)
	const tgt = languageDisplayName(input.targetLanguage)
	const src = languageDisplayName(input.sourceLanguage)
	const lines: string[] = []
	lines.push(
		`Viết lại bản dịch tiếng ${tgt} dưới đây thành phụ đề tự nhiên, đủ ý — bản dịch đã được chia sẵn thành ${input.chunks.length} chunk, mỗi chunk trở thành 1 cue hiển thị riêng biệt.`,
	)
	lines.push('')
	lines.push(
		'MANDATE EXPRESSIVENESS — thứ tự ưu tiên TUYỆT ĐỐI: (1) bản dịch TỰ NHIÊN và ĐỦ Ý như của con người thật; (2) mới đến vừa budget ký tự. Reflect từng câu trên bản dịch hiện tại trước khi viết lại:',
	)
	lines.push(
		'1. Rà bản dịch hiện tại: chỉ ra chỗ calque (dịch từng chữ theo tiếng nguồn), chỗ cứng (mang cấu trúc ngữ pháp tiếng nguồn), chỗ dịch word-by-word, chỗ bị cắt mất từ (mất từ chức năng đầu câu, mất chủ ngữ, cụt từ ghép).',
	)
	lines.push(
		`2. Viết lại chỗ đó tự nhiên theo thói quen nói tiếng ${tgt} — ĐỦ Ý theo nguyên văn: chọn cách điệu quen thuộc (collocation) của tiếng ${tgt}, không ghép chữ theo kiểu tiếng nguồn, dấu câu theo chuẩn tiếng ${tgt} (không mang dấu câu tiếng nguồn sang); giữ chủ ngữ và vị ngữ, giữ từ chức năng/từ chỉ định (trong, đã, đang, sẽ, của, người, cái, này, kia…), không cụt từ ghép ("chiến đấu" cắt còn "chiến" là SAI); câu đã đọc trôi tự nhiên thì giữ nguyên ý và giọng.`,
	)
	lines.push(
		'3. Nếu phải chọn giữa vừa-chữ và đủ-ý: GIỮ ĐỦ Ý — vượt vài ký tự vẫn hơn mất từ hay câu cụt (người xem đọc nhanh hơn một chút là chấp nhận được, câu mất ý thì không).',
	)
	lines.push('')
	lines.push(
		`MANDATE REORDER — bản dịch hiện tại là literal dịch máy, có thể SAI thứ tự từ (dịch word-by-word theo tiếng ${src}). Nguyên văn tiếng ${src} là nguồn nghĩa duy nhất: hiểu nghĩa qua nguyên văn, viết tiếng ${tgt} tự nhiên theo ngữ pháp tiếng ${tgt}, KHÔNG bám thứ tự từ của bản dịch hiện tại.`,
	)
	// VI Naturalness Rules — 3 pattern calque zh→vi thật đã lọt qua polish cũ
	// (dub-quality 09): gate zh→vi như Hán Việt Policy, cặp khác bỏ trống.
	const viNaturalness = getViNaturalnessRulesPrompt(input.sourceLanguage, input.targetLanguage)
	if (viNaturalness) {
		lines.push(viNaturalness)
		lines.push('')
	}
	lines.push('')
	lines.push(
		`Nguyên văn tiếng ${src} đã cắt thành ${input.chunks.length} chunk (kèm budget ký tự) — viết ĐÚNG 1 dòng tiếng ${tgt} cho MỖI chunk, giữ thứ tự, không gộp chunk, không bỏ chunk; nội dung của chunk nào ở nguyên chunk đó (không chuyển từ/ý sang chunk khác):`,
	)
	input.chunks.forEach((chunk, i) => {
		const ceiling = chunk.hardCeiling
			? ' — CHẶN CỨNG HIỂN THỊ: nén còn ≤ budget (được bỏ modifier/chi tiết phụ, GIỮ trục chủ–vị–ý + thuật ngữ)'
			: ''
		lines.push(`[${i + 1}] (≤ ${chunk.budgetVi} ký tự${ceiling}) ${chunk.text}`)
	})
	if (input.chunks.some((c) => c.hardCeiling)) {
		lines.push('')
		lines.push(
			'Chunk đánh dấu CHẶN CỨNG HIỂN THỊ: giới hạn 2 dòng phụ đề là rào cứng kỹ thuật (không viết quá được) — với chunk này, nén thậm chí bỏ chi tiết phụ vẫn hơn phụ đề tràn màn hình. Ngoại lệ duy nhất của nguyên tắc "đừng đốt ý để vừa chữ".',
		)
	}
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

// Rule budget — vị trí CUỐI trước JSON shape (recency). Pivot quality-first:
// budget là ĐÍCH MỀM (ưu tiên sau chất lượng) — cấm đốt ý để vừa chữ; duy nhất
// kỹ thuật rút được phép là bỏ từ đệm/intensifier/modifier suy được.
const BUDGET_RULE_VI =
	'CHAR BUDGET — đích MỀM, ưu tiên SAU chất lượng bản dịch: dòng của chunk nhắm ≤ budget ghi ở chunk đó (khoảng trắng tính). ' +
	'Khi cần rút: CHỈ bỏ từ đệm/intensifier nhẹ/modifier suy được từ ngữ cảnh — KHÔNG bao giờ cắt từ chức năng/từ chỉ định, không cụt từ ghép, không bỏ chủ ngữ/vị ngữ, không cắt thuật ngữ BẮT BUỘC. ' +
	'Không rút được mà vẫn đủ ý → trả bản đủ ý (chấp nhận vượt budget), đừng đốt ý để vừa chữ.'

// ── Prompt attempt ≥ 2 — feedback số đo ─────────────────────────────────────

// Attempt giữa: re-call cả segment (Q5) — chunk đã đạt giữ nguyên/chỉnh tối
// thiểu; chunk VƯỢT → chỉnh TỐI THIỆU: chỉ rút từ đệm/intensifier, KHÔNG cắt
// từ chức năng; không rút được mà không mất ý → trả nguyên bản (pivot 07b —
// quality-first: không ép cắt bằng mọi giá). Budget giữ nguyên (Q2).
export function buildPolishRetryPrompt(
	input: PolishBatchPromptInput,
	previous: PolishAttemptFeedback,
): string {
	const base = buildPolishBatchPrompt(input)
	const lines: string[] = [base, '']
	lines.push(
		`KẾT QUẢ LẦN TRƯỚC (attempt ${previous.attempt}) — chunk đánh dấu ✗ vẫn vượt budget; chỉnh TỐI THIỆU từng dòng: CHỈ rút từ đệm/intensifier, không bao giờ cắt từ chức năng/cụt từ ghép/bỏ chủ ngữ; không rút được mà không mất ý thì trả nguyên bản:`,
	)
	previous.texts.forEach((text, i) => {
		const budget = input.chunks[i]?.budgetVi
		const measured = charLen(text)
		const hard = input.chunks[i]?.hardCeiling === true
		const mark =
			previous.overBudget.has(i) && budget !== undefined
				? hard
					? ` ✗ VƯỢT: ${measured}/${budget} ký tự — NÉN còn ≤ ${budget} (chunk CHẶN CỨNG HIỂN THỊ): bỏ modifier/chi tiết phụ, GIỮ trục chủ–vị–ý + thuật ngữ BẮT BUỘC`
					: ` ✗ VƯỢT: ${measured}/${budget} ký tự — rút nhẹ ~${measured - budget} ký tự CHỈ từ từ đệm/intensifier (GIỮ nguyên từ chức năng + chủ ngữ + thuật ngữ BẮT BUỘC); không rút được mà không mất ý thì giữ nguyên bản`
				: ` ✓ đã đạt ${measured}/${budget} — giữ nguyên hoặc chỉ chỉnh tối thiểu`
		lines.push(`[${i + 1}]${mark} ${text}`)
	})
	return lines.join('\n')
}

// ── Prompt attempt cuối — trim-style softened (pattern get_subtitle_trim_prompt VL) ──

// Attempt cuối không lặp lại thân bài đầy đủ (model đã có 2 lượt mà vẫn vượt
// — mandate dài làm loãng); chỉ việc rút trong giới hạn KHÔNG MẤT Ý: liệt kê
// chunk vượt + kỹ thuật nén từ đệm + ví dụ before→after (anchor hành vi như 4
// ví dụ của VL). Pivot 07b: BỎ đích rút âm ~3 ký tự (ép cắt mù); rút thêm sẽ
// mất ý → trả nguyên bản (chấp nhận vượt). Vẫn kèm nguyên văn zh + terms: cắt
// không ngữ cảnh đã phá thuật ngữ ("Chiến Giáp" thay "Sinh Vật Chiến Giáp")
// và xáo trật tự ở lab run 3. Chunk ✓ copy nguyên.
export function buildPolishTrimPrompt(
	input: PolishBatchPromptInput,
	previous: PolishAttemptFeedback,
): string {
	const lines: string[] = []
	lines.push(
		'Đây là lượt RÚT GỌN cho phụ đề — các dòng dưới đây vẫn vượt budget ký tự. Rút trong giới hạn KHÔNG MẤT Ý: dòng nào rút thêm sẽ mất ý thì giữ nguyên dòng đó (chấp nhận vượt budget).',
	)
	lines.push('')
	lines.push('Cách rút, theo thứ tự ưu tiên:')
	lines.push('1. Bỏ từ đệm ("đã", "rồi", "cùng", "thì"), bỏ intensifier nhẹ ("khá", "hơi", "lắm"), bỏ modifier suy được từ ngữ cảnh.')
	lines.push('2. Nén cụm từ dài thành từ ngắn đồng nghĩa ("quay đầu lại nhìn về phía sau" → "quay đầu nhìn lại").')
	lines.push('3. Giữ nguyên thuật ngữ BẮT BUỘC (đúng từng chữ như liệt kê dưới đây), giữ đúng nghĩa theo nguyên văn, giữ chủ ngữ + vị ngữ + từ chức năng, không cụt từ ghép — rút hết mọi thứ còn rút được mà vẫn vượt thì trả nguyên bản, đừng cắt tiếp vào ý.')
	lines.push('')
	lines.push('Ví dụ mức rút kỳ vọng (chỉ rút từ đệm — không mất ý):')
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
			const hard = input.chunks[i]?.hardCeiling === true
			lines.push(
				`[${i + 1}] (${measured} ký tự — nhắm ≤ ${budget}${
					hard
						? '; chunk CHẶN CỨNG HIỂN THỊ — nén mạnh được phép: bỏ cả chi tiết phụ, chỉ giữ trục ý'
						: '; không rút được mà không mất ý thì giữ nguyên'
				}) ${text}`,
			)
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
	lines.push('SAU KHI RÚT, ĐẾM LẠI ký tự từng dòng cần rút; dòng nào không rút được thêm mà không mất ý thì trả nguyên dòng đó.')
	lines.push('')
	lines.push(
		`Trả về JSON đúng dạng {"chunks": ["dòng chunk 1", "dòng chunk 2", ...]} — đủ ${input.chunks.length} chuỗi đúng thứ tự (dòng đã đạt giữ nguyên), không thêm trường nào khác.`,
	)
	return lines.join('\n')
}

// ── Prompt nén 1 chunk (dub-quality 10 vòng 3) — call tập trung cuối cùng ───
// Nén qua batch (hardCeiling) không đủ với một số chunk: model giữ bản dài
// khuôn mẫu qua mọi attempt (case thật seg-001: 92–93/76 × 3 attempt). Call
// ĐƠN 1 chunk — toàn bộ ngữ cảnh dồn cho việc nén; vẫn vượt → guard HALT.

export interface PolishCompressPromptInput {
	sourceLanguage: string
	targetLanguage: string
	chunkZh: string // nguyên văn chunk (nguồn nghĩa duy nhất khi nén)
	current: string // bản hiện tại vượt ceiling
	budget: number // đích nén (ceiling − headroom)
}

export function buildPolishCompressPrompt(input: PolishCompressPromptInput): string {
	const tgt = languageDisplayName(input.targetLanguage)
	const src = languageDisplayName(input.sourceLanguage)
	const lines: string[] = []
	lines.push(
		`Dòng phụ đề tiếng ${tgt} dưới đây VƯỢT giới hạn hiển thị cứng (2 dòng × 42 ký tự) — cần NÉN còn ≤ ${input.budget} ký tự (khoảng trắng tính, dấu câu tính).`,
	)
	lines.push('')
	lines.push(`Nguyên văn tiếng ${src} của chunk:`)
	lines.push(input.chunkZh)
	lines.push('')
	lines.push('Bản hiện tại (vượt hạn):')
	lines.push(input.current)
	lines.push('')
	lines.push('Cách nén, theo thứ tự ưu tiên:')
	lines.push('1. Bỏ modifier/intensifier/chi tiết phụ suy được từ ngữ cảnh ("hoàn toàn", "một cách", "thật sự", mô tả trang trí).')
	lines.push('2. Gọn hóa collocation dài ("cuối cùng cũng trùng phùng" → "trùng phùng lại").')
	lines.push('3. GIỮ: trục chủ–vị–ý chính, thuật ngữ/tên riêng đúng Hán Việt Policy, không mất chủ ngữ hoặc vị ngữ chính.')
	lines.push('')
	lines.push(
		'Nén là được phép mất chi tiết phụ — đây là ràng buộc hiển thị cứng: bản quá dài thì KHÔNG hiển thị được, không có phương án "giữ nguyên".',
	)
	lines.push('')
	lines.push(
		`Trả về JSON đúng dạng {"chunks": ["<1 dòng đã nén>"]} — đúng 1 chuỗi; ĐẾM ký tự trước khi trả: phải ≤ ${input.budget}.`,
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
