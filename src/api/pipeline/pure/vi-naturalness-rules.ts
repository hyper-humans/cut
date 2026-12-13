// Module VI Naturalness Rules — 3 pattern calque zh→vi phổ biến nhất còn lọt
// qua pass polish (data thật project 08a61737 — dub-quality 09): collocation
// ghép theo nghĩa chữ (配合无间 → "khít khao"), danh từ đa nghĩa bám chữ (组织
// → "tổ chức" thay "mô" theo ngữ cảnh sinh vật), vị ngữ sai cấu trúc (好狠的
// 手段 → "thật thủ đoạn tàn nhẫn"). Không có gốc port như Hán Việt Policy —
// text tự viết theo lỗi thật đã thấy, kèm ví dụ before→after (pattern trim
// prompt của VideoLingo: ví dụ cụ thể hiệu quả hơn mô tả trừu tượng).
// Pure string builder — gate exact 'zh'/'vi' giống hanviet-policy: bản chất
// chỉ chạy Chinese → Vietnamese, cặp khác trả ''.
const RULES = `### Vietnamese Naturalness Rules
Rà TỪNG dòng trước khi trả kết quả — 3 lỗi dịch máy zh→vi, gặp thì sửa ngay:
1. Collocation phải theo thói quen tiếng Việt, không ghép theo nghĩa chữ Hán. Ví dụ: "phối hợp khít khao" ✗ (khít khao chỉ dùng cho vật/khí ép sát nhau) → "phối hợp ăn ý" ✓.
2. Danh từ đa nghĩa chọn nghĩa theo NGỮ CẢNH của video, không bám chữ. Ví dụ: 组织 là "tổ chức" khi là cơ quan/tập thể người, là "mô" khi là mô sinh vật/vật liệu — trong bối cảnh chiến giáp sinh vật: "các mảng tổ chức đen kịt" ✗ → "các mảng mô đen kịt" ✓.
3. Sau "thật"/"quá" phải là tính từ; danh từ phải đưa lên làm chủ ngữ. Ví dụ: "tên này thật thủ đoạn tàn nhẫn" ✗ → "thủ đoạn của tên này thật tàn nhẫn" ✓.`

// Trả rules khi cặp ngôn ngữ là zh→vi, chuỗi rỗng cho cặp khác — caller inject
// vào prompt khi chuỗi khác rỗng (gate giống hanviet-policy).
export function getViNaturalnessRulesPrompt(sourceLanguage: string, targetLanguage: string): string {
	const src = sourceLanguage.trim().toLowerCase()
	const tgt = targetLanguage.trim().toLowerCase()
	if (src !== 'zh' || tgt !== 'vi') return ''
	return RULES
}
