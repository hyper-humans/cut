# 02 — Chính sách punctuation cho literal

Type: grilling
Status: resolved

## Question

Chính sách dấu câu cho literal chốt thế nào, dựa trên findings của ticket 01 + stance của user ("không chấp nhận đổi dấu"): mapping 1:1 nào (`，`↔`,`, `。`↔`.`, `？`↔`?`, `！`↔`!`, `；`↔`;`, `：`↔`:`, `…`), số lượng + thứ tự có bắt buộc khớp không, ngoại lệ nào được phép (ZH thiếu dấu cuối do ASR cắt, chuỗi dấu liền)?

## Answer

User đồng ý (2026-12-14). Chính sách chốt:

- **Mapping 1:1**: `，`→`,`, `、`→`,`, `。`→`.`, `？`→`?`, `！`→`!`, dự phòng `；`→`;`, `：`→`:`, `…`→`…`
- **Sequence khớp 100%**: số lượng + thứ tự dấu trong literal = sequence dấu câu nguồn sau mapping
- **Cấm mark lạ**: mọi dấu không có trong nguồn (quote, em-dash, ngoặc...) → fail
- **ZH thiếu dấu cuối (ASR cắt) → literal không dấu cuối**
- Locus áp dụng: **code** insert dấu khi ghép pieces (theo ticket 03 Option B) — không phải yêu cầu LLM giữ dấu
