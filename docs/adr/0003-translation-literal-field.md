# translation.json dùng field `literal` — rename toàn pipeline, không migrate artifact cũ

Shape artifact translation.json là `{segments: [{segmentId, literal}]}` — field `literal`, đổi từ `textLiteral` ở MỌI lớp: types, stage translate, consumer build_subtitles, tests, và cả LLM contract (prompt đòi `{"literal": ...}` + parse cùng key). Asymmetry với `textFinal` (subtitles.json giữ nguyên tên) là chủ ý: `literal` là tên lớp checkpoint trong review UI; chỉ lớp text hiển thị cuối mới mang prefix `text-`. Các project đã có translation.json shape cũ KHÔNG được migrate — `readTranslation` fail (build_subtitles HALT) cho tới khi re-run translate; re-run là con đường sinh lại artifact đúng shape mới (chốt trong session grill 2026-12-13 — step translate review panel).

## Considered Options

- Rename view-only (API/UI dùng `literal`, artifact giữ `textLiteral`) — bị loại: rename nửa vợi, prompt LLM còn tên cũ, hai tên cho một khái niệm.
- Migrate in-place các translation.json cũ trong `.data/` — bị loại (quyết user): re-run translate rẻ hơn giữ code không cần đường migrate một lần.
