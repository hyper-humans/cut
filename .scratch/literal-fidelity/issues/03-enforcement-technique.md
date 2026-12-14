# 03 — Kỹ thuật enforce literal fidelity ở translate stage

Type: grilling
Status: resolved

## Question

Chọn kiến trúc enforce cho translate stage, 2 option (Addendum ticket 01 là căn cứ chính):

- **Option A — Prompt + gate trên nguyên segment** (đề xuất round đầu): LLM giữ nguyên duty punctuation, prompt thêm rule, gate trong `parseLiteral` so sequence dấu, lệch → retry → HALT. Đúng suất phụ thuộc compliance của LLM ×124 segment.
- **Option B — Split-first, "punctuation → structure"** (học từ split step của VideoLingo): code tách text ZH của segment tại clause marks (`，。？！、`) thành pieces KHÔNG dấu; 1 call/segment dịch danh sách pieces (JSON array, origin-echo từng piece); **code tự ghép lại + insert dấu đã map** (`，→,`…). LLM không emit mark nào cả → fidelity punctuation by construction. Gate chỉ cần check: số pieces = số marks + 1, từng piece echo đúng origin, piece không chứa mark lạ. translation.json schema `{segmentId, literal}` giữ nguyên; 1 call/segment giữ nguyên; build_subtitles không đụng (Q1).

Ràng buộc hiện có: `LLM_MAX_ATTEMPTS = 3`, shape-retry của `callLlmJson`, `parseLiteral` shape-only với comment "không enforcement nội dung — quyết user đã lock" (sẽ được gỡ một phần).

## Answer

User đồng ý **Option B — split-first** (2026-12-14):

1. Code tách text ZH của segment tại mọi clause mark (`，。？！、`) thành pieces KHÔNG dấu; dấu giữ list riêng theo thứ tự
2. 1 call/segment (giữ nguyên 124 calls): LLM trả `{"pieces": [{"origin", "literal"}]}` — origin-echo từng piece
3. Code ghép pieces + insert dấu đã map (bảng ticket 02) → translation.json schema `{segmentId, literal}` giữ nguyên
4. Gate trong parse: số pieces = số marks + 1, từng origin khớp chính xác, piece literal không chứa mark nào; lệch → attempt fail → retry (3 attempts, `LLM_MAX_ATTEMPTS`) → hết → HALT `errors/translate.json`
5. LLM không emit mark nào cả → fidelity by construction

Hệ quả: gỡ một phần quyết cũ "không enforcement nội dung" trong `parseLiteral` — giờ có enforcement cấu trúc (count/echo/zero-mark). `、` được tính là clause boundary (tách + map về `,`).
