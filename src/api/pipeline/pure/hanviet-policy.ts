// Module Hán Việt Policy — port VERBATIM 4-rule từ creator
// (hypers/creator/app/steps/prompts.py:278-283, gate :286-295) — text policy là
// spec verbatim đã benchmark C2 bên creator, KHÔNG sửa chữ nếu không
// re-benchmark. Pure string builder, không state, không import config/db —
// module dùng chung 3 stage trong pipeline (consume theo thứ tự):
//   - extract_terms (translate-quality 03): inject prompt extract zh→vi cho
//     nhất quán render candidates với 2 pass sau (pipeline-step-spec §4.4).
//   - translate (ticket 04): inject prompt faithfulness.
//   - polish/build_subtitles (ticket 05): pass 2 quyết định cách render đặc
//     danh cuối cùng.
// Generalize theo target language = signature nhận (sourceLanguage,
// targetLanguage) và trả '' khi cặp không phải zh→vi; text giữ nguyên vì policy
// bản chất chỉ chạy Chinese → Vietnamese (gate exact 'zh'/'vi' — yue không
// tính, giống creator).
const HANVIET_POLICY = `### Hán Việt (Sino-Vietnamese) Rendering Policy
When translating Chinese into Vietnamese:
1. Proper nouns — names of characters, places, organizations, and named artifacts — must be rendered with the standard Sino-Vietnamese (Hán Việt) reading of each Chinese character, kept as one compound. Never semantically translate a proper noun.
2. Ranks, titles, techniques, and concepts specific to the video's world follow the same rule: render the Sino-Vietnamese reading of each character as a compound.
3. Ordinary words that are not proper nouns or world-specific terms take their normal Vietnamese meaning.
4. Do not invent new Sino-Vietnamese renderings for ordinary words; if unsure whether a word is a proper noun, use its normal meaning.`

// Trả policy khi cặp ngôn ngữ là zh→vi, chuỗi rỗng cho cặp khác — caller inject
// vào prompt khi chuỗi khác rỗng (mã ngôn ngữ strip + lowercase trước khi so,
// giống creator prompts.py:286-295).
export function getHanVietPolicyPrompt(sourceLanguage: string, targetLanguage: string): string {
	const src = sourceLanguage.trim().toLowerCase()
	const tgt = targetLanguage.trim().toLowerCase()
	if (src !== 'zh' || tgt !== 'vi') return ''
	return HANVIET_POLICY
}
