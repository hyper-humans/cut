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
export function getFreeTranslationRules(targetLanguage: string): string {
	const tgt = languageDisplayName(targetLanguage)
	if (tgt === 'Vietnamese') return FREE_TRANSLATION_RULES
	return FREE_TRANSLATION_RULES.replaceAll('Vietnamese', tgt)
}
