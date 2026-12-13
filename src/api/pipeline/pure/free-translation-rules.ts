// Module Free Translation Rules — port VERBATIM 3-rule từ creator
// (hypers/creator/app/steps/prompts.py:298-301, generalize :304-312) — text
// rules là spec verbatim đã benchmark C2 bên creator, KHÔNG sửa chữ nếu không
// re-benchmark. Pure string builder, không state, không import config/db —
// module dùng chung cho prompt pass tự do/expressiveness (consume hiện tại:
// polish/build_subtitles — translate-quality 05; pass faithfulness của
// translate KHÔNG inject — pass sát nghĩa phải giữ trung thực).
// Generalize theo target language = rule 3 nhắc "Vietnamese" → string-replace
// thành display name ngôn ngữ đích qua module dùng chung
// `language-display-name` (cùng map ISO → tên — dedupe, review standards) theo
// pattern creator get_free_translation_rules; target = vi (display name
// "Vietnamese") → trả NGUYÊN VĂN hằng, không replace (byte-identical benchmark
// C2 — không drift).
import { languageDisplayName } from './language-display-name'

const FREE_TRANSLATION_RULES = `### Rules for the Free Translation
1. Keep each line's content within its own translation. Never move content between numbered lines, and never import content from a neighbouring line to complete a fragment: if a line begins or ends mid-word or mid-clause, translate exactly that fragment and nothing more.
2. Never invent, add, or "repair" content that the original line does not state. If a line is incomplete or cuts off mid-thought, translate exactly what is there; do not complete the sentence or smooth it over.
3. Prefer natural, fluent Vietnamese over compression: keep connectives and mild intensifiers so each line reads like natural speech rather than a telegraphed summary. A slightly longer rendering that reads naturally is better than a shortened one.`

// Trả rules với rule 3 đúng ngôn ngữ đích — target = vi trả nguyên hằng
// verbatim (không replace — byte-identical benchmark C2), target khác replace
// "Vietnamese" → display name (pattern creator prompts.py:304-312).
//
// opts.dropCompressionBias (ticket build-subtitles-refactor 04): bỏ rule 3 —
// bias "prefer longer over compression" đánh thẳng vào char budget của vòng
// iterate-until-fit (lab run 1: chunk 44 ký tự KHÔNG đổi qua 2 attempt feedback
// vì rule này; cùng cơ chế gây "write-to-fit thường xuyên vượt" của pipeline
// cũ). Rule 1–2 (line isolation, không bịa nội dung) giữ nguyên — chống drift
// đúng nhiệm vụ gốc. Polish pass fit-constrained truyền true; consumer khác
// (không có hôm nay) mặc định giữ nguyên 3 rules verbatim.
export function getFreeTranslationRules(
	targetLanguage: string,
	opts: { dropCompressionBias?: boolean } = {},
): string {
	const tgt = languageDisplayName(targetLanguage)
	const rules = opts.dropCompressionBias
		? FREE_TRANSLATION_RULES.replace(/\n3\. Prefer natural[^\n]*\n?/, '\n')
		: FREE_TRANSLATION_RULES
	if (tgt === 'Vietnamese') return rules
	return rules.replaceAll('Vietnamese', tgt)
}
