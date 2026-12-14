// Prompt LLM split cho chunk overCapNoPunct (build-subtitles-refactor 03 điểm 4
// + 07 wire; pattern VideoLingo `_3_2_split_meaning` @ d2d5a046: đề xuất điểm
// cắt bằng marks `[br]`, 2 phương án chọn 1, prompt có theme context — mình map
// về bằng WORD INDICES (words là atom có sẵn) thay SequenceMatcher của VL:
// option được tokenize trên chính words của chunk, token ≠ word → null →
// mechanical fallback. Cắt phải có nghĩa là điều kiện LLM (VL cắt comma qua
// spacy parser S+V — không copy được vì cấm thêm dependency).
//
// Module PURE — LLM call + applyLlmSplit do stage orchestrate (zh-chunk.ts).
// Caps piece validate ở applyLlmSplit theo MAX_ZH_CHARS_PER_CUE (chars zh).
import { MAX_ZH_CHARS_PER_CUE, type ZhChunk } from './zh-chunk'
import type { TranscriptWord } from '../types'

export const ZH_SPLIT_SYSTEM_PROMPT =
	'Bạn là biên tập viên phụ đề chuyên nghiệp, am hiểu nhịp câu tiếng nguồn. Chỉ trả về JSON, không giải thích thêm.'

export interface ZhSplitPromptInput {
	// words của chunk (slice theo wordRange) — nguyên văn được đánh số spacing
	words: ReadonlyArray<TranscriptWord>
	theme: string // Theme — bối cảnh để chọn điểm cắt có nghĩa
}

// Prompt 1 chunk = 1 call: nguyên văn words cách nhau bằng space, chèn `[br]`
// VÀO GIỮA CÁC TỪ (không cắt trong từ) tại điểm cần cắt, trả về 2 phương án —
// stage thử option1 rồi option2 (applyLlmSplit validate caps), hết → mechanical.
export function buildZhSplitPrompt(input: ZhSplitPromptInput): string {
	const spaced = input.words.map((w) => w.text + (w.punctuation ?? '')).join(' ')
	const lines: string[] = []
	lines.push(
		`Đoạn tiếng nguồn dưới đây dài quá mức cho 1 cue phụ đề (≤ ${MAX_ZH_CHARS_PER_CUE} ký tự kể cả dấu câu) và không có dấu câu dùng được để cắt — cần chia thành các cue nhỏ hơn.`,
	)
	lines.push('')
	lines.push('Đoạn nguyên văn (từng từ cách nhau bằng space):')
	lines.push(spaced)
	lines.push('')
	lines.push(
		`Chèn marker [br] VÀO GIỮA HAI TỪ (không cắt trong từ, không đầu/cuối đoạn) tại điểm cần cắt — mỗi mảnh sau cắt PHẢI ≤ ${MAX_ZH_CHARS_PER_CUE} ký tự (khoảng trắng không tính, dấu câu tính), số mảnh ít nhất có thể.`,
	)
	lines.push('Ưu tiên cắt tại ranh giới ngữ nghĩa có nghĩa nhất (giữa các mệnh đề/cụm — đọc nghĩa là biết chỗ ngắt).')
	lines.push(
		'CẤM cắt giữa động từ và tân ngữ của nó, giữa danh từ và bổ ngữ đứng sau, giữa định ngữ và danh từ trung tâm — vd "终于找到 [br] 你了", "悬停于…最近 [br] 的位置" là SAI. Điểm cắt tốt: TRƯỚC chủ ngữ của mệnh đề kế, TRƯỚC/sau trạng ngữ thời gian-không gian đứng đầu mệnh đề, sau một cụm danh từ hoàn chỉnh đã làm đủ tân ngữ.',
	)
	if (input.theme.trim().length > 0) {
		lines.push('')
		lines.push('Theme (tóm tắt nội dung video — chọn điểm cắt hợp ngữ cảnh):')
		lines.push(input.theme.trim())
	}
	lines.push('')
	lines.push(
		'Trả về JSON đúng dạng {"option1": "<đoạn có [br]>", "option2": "<đoạn có [br] khác>"} — đúng 2 trường, mỗi trường nguyên văn GIỮ NGUYÊN TỪNG TỰ (chỉ thêm space giữa từ + marker [br]).',
	)
	return lines.join('\n')
}

// ── Parse + map option → word indices ───────────────────────────────────────

// Shape-only: object {option1, option2}, mỗi trường string non-empty — lệch →
// throw (shape-retry trong callLlmJson xử lý). NFC từng trường.
export function parseZhSplitOptions(raw: unknown): { option1: string; option2: string } {
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
		throw new Error('structured output không phải object {option1, option2}')
	}
	const { option1, option2 } = raw as Record<string, unknown>
	if (typeof option1 !== 'string' || option1.trim().length === 0) {
		throw new Error('structured output thiếu option1 (string không rỗng)')
	}
	if (typeof option2 !== 'string' || option2.trim().length === 0) {
		throw new Error('structured output thiếu option2 (string không rỗng)')
	}
	return { option1: option1.normalize('NFC'), option2: option2.normalize('NFC') }
}

// Map 1 option `[br]` về danh sách cutBefore (word index TUYỆT ĐỐI vào
// segment.words — đầu vào của applyLlmSplit): tokenize trên space, `[br]` = cắt
// TRƯỚC word kế; token thường phải khớp NGUYÊN VĂN word.text + punctuation
// (LLM xáo/đổi chữ → null — không đoán mò). Cut trước word đầu / sau word cuối
// / 2 [br] liền nhau → null (piece rỗng, applyLlmSplit cũng chặn).
export function zhSplitCutsFromOption(
	option: string,
	chunk: ZhChunk,
	words: ReadonlyArray<TranscriptWord>
): readonly number[] | null {
	const tokens = option.split(/\s+/).filter((t) => t.length > 0)
	const [i0, j0] = chunk.wordRange
	const localCount = j0 - i0 + 1
	const cuts: number[] = []
	let local = 0 // số words đã khớp
	for (const token of tokens) {
		if (token === '[br]') {
			const absolute = i0 + local // cắt trước word local (0-based) → index tuyệt đối
			if (local === 0 || local === localCount) return null // đầu/cuối đoạn → piece rỗng
			if (cuts.length > 0 && absolute <= cuts[cuts.length - 1]) return null // [br] liền nhau
			cuts.push(absolute)
			continue
		}
		if (local >= localCount) return null // thừa token
		const word = words[i0 + local]
		const expected = word.text + (word.punctuation ?? '')
		if (token !== expected) return null // LLM không tôn trọng nguyên văn → mechanical
		local++
	}
	if (local !== localCount) return null // thiếu token
	if (cuts.length === 0) return null // không cắt thì không gọi
	return cuts
}
