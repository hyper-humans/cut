// ISO code → tên ngôn ngữ tự nhiên cho prompt — port `language_display_name`
// từ creator (hypers/creator/app/steps/prompts.py:56-71, stdlib-only map đã
// benchmark C2 bên đó). Pure string map, không state, không import config/db —
// module dùng chung các prompt builder trong pipeline (translate dùng trước,
// ticket 04; polish/build_subtitles dùng lại ở ticket 05). Consumer: persona
// mandate benchmark dùng display name trong câu chữ ("fluent in both Chinese
// and Vietnamese") — prompt giữ ISO code ("tiếng zh") làm câu chữ kém tự nhiên
// cho LLM.
const LANG_ISO_TO_NAME: Record<string, string> = {
	zh: 'Chinese',
	en: 'English',
	yue: 'Cantonese',
	ar: 'Arabic',
	de: 'German',
	fr: 'French',
	es: 'Spanish',
	pt: 'Portuguese',
	id: 'Indonesian',
	it: 'Italian',
	ko: 'Korean',
	ru: 'Russian',
	th: 'Thai',
	vi: 'Vietnamese',
	ja: 'Japanese',
	tr: 'Turkish',
	hi: 'Hindi',
	ms: 'Malay',
	nl: 'Dutch',
	sv: 'Swedish',
	da: 'Danish',
	fi: 'Finnish',
	pl: 'Polish',
	cs: 'Czech',
	fil: 'Filipino',
	fa: 'Persian',
	el: 'Greek',
	ro: 'Romanian',
	hu: 'Hungarian',
	mk: 'Macedonian'
}

// ISO 639-1 → tên ngôn ngữ tự nhiên cho prompt (`zh` → `Chinese`); mã lạ → trả
// nguyên mã (đã strip + lowercase) — giống creator prompts.py:91-95.
export function languageDisplayName(code: string): string {
	const key = code.trim().toLowerCase()
	return LANG_ISO_TO_NAME[key] ?? key
}
