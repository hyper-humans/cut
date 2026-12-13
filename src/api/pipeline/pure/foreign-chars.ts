// FOREIGN_CHARS — ký tự ngoài Latin mở rộng (zh-leak, mềm không halt) — định
// nghĩa chung của pipeline cho "còn xót script nguồn". Consumer theo thứ tự
// dataflow: translation view flag trên literal (cảnh báo sớm ở bước translate —
// pure/translation-view.ts) rồi dub_plan flag trên textFinal (consumer đầu
// tiên trước khi tách module này). Phạm vi: CJK radicals/symbols/punctuation
// (2E80–303F), bopomofo/kana (3100–31FF), CJK ideographs + ext (3400–9FFF),
// compatibility (F900–FAFF), hangul (AC00–D7AF). Tiếng Việt Latin Extended
// (1E00–1EFF) sạch.
export const FOREIGN_CHARS_PATTERN = /[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/
