// TEST-ONLY (file `.test-helper.ts` — bun test không chạy, production không
// import): fixture Theme dùng chung các test gate/engine (translate-quality
// 03–05). `chat` + `chatWithTheme` = mock reply LLM dispatch 2 loại call song
// song của extract_terms (call extract trả entries, Theme call trả {text} —
// phân loại qua output-shape line trong prompt); `themeJsonContent` = body
// theme.json JSON hợp lệ cho fingerprintJson cache key translate/
// build_subtitles (file junk chỉ hợp ở chỗ không ai đọc shape).
export const chat = (content: string) => ({ choices: [{ message: { role: 'assistant', content } }] })

// Reply chuẩn cho cả 2 loại call: entries cho call extract, {text} cho Theme
export const THEME_CONTENT = 'Video cổ trang tu tiên, giọng kể chuyện hào hùng.'
export const chatWithTheme = (entries: string) => (_call: number, user: string): { status: number; body: unknown } =>
	user.includes('{"text"')
		? { status: 200, body: chat(JSON.stringify({ text: THEME_CONTENT })) }
		: { status: 200, body: chat(entries) }

// theme.json fixture JSON hợp lệ — mặc định 'Theme fixture'; content theo run
// truyền vào (`Theme lần ${n}`) khi re-run cần Theme đổi
export const themeJsonContent = (text = 'Theme fixture'): string => JSON.stringify({ text })
