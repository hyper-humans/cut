# Map: literal-fidelity

## Destination

translation.json (lớp **literal**) trung thành tuyệt đối với transcript gốc: punctuation theo policy 1:1 (chốt sau khi research VideoLingo), không tự thêm ý/dại từ/hình ảnh; translate stage enforce có kiểm chứng (không chỉ prompt); re-run dịch cho project `833893c4` và verify bằng bộ kiểm định punctuation.

## Notes

- Domain: literal là lớp tham chiếu review, KHÔNG bao giờ lên phụ đề/lồng tiếng (GLOSSARY.md:93 — literal / textFinal). textFinal + write-to-fit thuộc build_subtitles — đã chốt out of scope (grilling Q1, user, 2026-12-14).
- Đã chốt: sau fix sẽ re-run translate cho project `833893c4` (Q5, user đồng ý) — kéo theo rebuild downstream theo đúng invalidate chain hiện có.
- Hiện trạng đã đo trên `833893c4` (124 segment): 119/124 giữ dấu phẩy 1:1; lệch tập trung ở seg-001 (2 comma→period, 1 comma→em-dash ngay trước "Sát Ý Quy Nhất"); 3 chỗ thêm quote onomatopoeia. Thủ phạm đã trace: LLM output được ghi verbatim (`src/api/pipeline/stages/translate.ts:216-222`), prompt không có rule punctuation, `parseLiteral` shape-only.
- Nghĩa drift đã phát hiện (chưa có policy): thêm đại từ "nàng" (seg-028, mâu thuẫn "hắn" seg-030), thêm simile "như vũ bão" (seg-090), `炽烈`→"Thiên Sí" (seg-082), dịch nguyên lỗi ASR ("kinh nghiệm trắng bệch" seg-031, "Tinh Tổ" seg-065, "Thao Tộc" seg-110).
- Kiểm định: script so sequence dấu ZH↔VI per segment đã chạy thành công (đếm `，`↔`,`, dấu cuối câu, dấu thêm) — dùng lại để verify sau re-run.
- Thuật ngữ chuyên ngành giữ nguyên tiếng Anh (punctuation, gate, literal, segment, prompt...).

## Decisions so far

<!-- append 1 dòng/ticket closed: [tên ticket](link): gist câu trả lời -->

- [01 — Research: VideoLingo xử lý punctuation + meaning fidelity](issues/01-research-videolingo-fidelity.md): VideoLingo không có cơ chế fidelity punctuation nào — prompt của nó chính là prompt trần cut đang dùng; nó xóa dấu CJK downstream nên sai dấu vô hình. Đáng mượn: source-echo + verify code, punctuation gate + retry (cache-bust spaces), "LLM propose — code áp", tag framing `<translation_style>`. Mapping 1:1 phải tự định nghĩa. Trick fidelity thật nằm ở split step: biến dấu thành structure trước khi LLM thấy text.
- [02 — Chính sách punctuation cho literal](issues/02-punctuation-policy.md): mapping 1:1 nghiêm ngặt (`，、`→`,`, `。`→`.`, `？`→`?`, `！`→`!`, `；`→`;`, `：`→`:`, `…`→`…`), sequence khớp 100%, cấm mark lạ, thiếu dấu cuối → không dấu cuối; do CODE áp khi ghép pieces.
- [03 — Kỹ thuật enforce](issues/03-enforcement-technique.md): Option B split-first — code tách pieces không dấu, 1 call/segment origin-echo, code insert dấu + gate (count/echo/zero-mark), retry 3 → HALT `errors/translate.json`. Gỡ một phần quyết "không enforcement nội dung" trong parseLiteral.
- [04 — Meaning drift](issues/04-meaning-drift-policy.md): prompt verbatim tường minh + origin-echo anchor; không AI-review gate — nghĩa nằm ngoài kiểm soát máy, chấp nhận.
- [05 — Implement split-first translate + re-run 833893c4](issues/05-implement-split-first-rerun.md): shipped — pure `zh-clause-split` + translate stage split-first (origin-echo + gate zero-mark + code rejoin), 919 test pass; verify **124/124 segment sequence dấu khớp 1:1, 0 mark lạ** trên translation.json mới; seg-028/090/082 drift đã hết. Effort đóng — literal giờ fidelity by construction.

## Not yet specified

<!-- trống — frontier rỗng từ 2026-12-14; implement + re-run theo ticket 05 -->

## Out of scope

- build_subtitles / textFinal / write-to-fit (grilling Q1): ràng buộc budget hiển thị là quyết định đã lock từ trước; effort này chỉ siết lớp literal.
