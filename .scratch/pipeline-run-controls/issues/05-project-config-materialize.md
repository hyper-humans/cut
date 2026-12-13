# 05: Project config materialize lúc tạo — global config chỉ là default template

**What to build:** Global config là DEFAULT TEMPLATE (Q4): lúc tạo project, config được resolve từ global defaults và materialize ĐẦY ĐỦ lên project — pipeline đọc CHỈ từ project config. Đổi global config sau đó không đụng pipeline của bất kỳ project nào đã tồn tại (bỏ hẳn config sweep toàn project). PATCH project config (v1: outputs toggles) chỉ recompute `skipped`, không reset trạng thái khác — bật lại outputs mà artifacts còn trên disk thì `done` trở lại (integrity check).

**Blocked by:** 02.

Status: resolved

- [x] Tạo project → config materialized đầy đủ từ global defaults tại thời điểm tạo
- [x] Pipeline resolve config CHỈ từ project row (không merge global lúc đọc)
- [x] PUT global config KHÔNG thay đổi pipeline/status của project đang tồn tại (chỉ project mới nhận defaults mới)
- [x] PATCH outputs toggles → chỉ recompute skipped; tắt → `skipped`; bật lại → `done` nếu artifacts còn; KHÔNG reset status khác
- [x] Tests: config materialize + hai behavior PATCH/PUT trên

## Comments

Closed 2026-12-13. 7 commits (`addd005`…`28edcc9`, slice TDD) trên `prc/05-config`, gồm sẵn merge integration tip (04+06 đã landed trước, resolve conflict tự độc lập rồi verified xanh) trước khi merge fast-forward vào `pipeline-run-controls`. Verify trên branch: `bun test` 758 pass / 0 fail / 2 skip env-gated + `bunx tsc --noEmit` clean.

Thiết kế chính:
- `materializeProjectConfig(global)` ghi snapshot ĐẦY ĐỦ (mọi project fields + các section pipeline: demux/separate/transcribe/extractTerms/subtitles/dubPlan/dubFit) vào `projects.config` lúc INSERT — **loại credentials** (`transcribe.apiKey`, `llmProviders` không bao giờ vào project row, assert trong tests). Không cần DB migration (jsonb content only, `ProjectConfigData` widen tất-optional).
- Read path: `resolveProjectConfig` đọc project row CHỈ; thiếu → CODE defaults (row legacy). Tham số `global` chỉ còn phục vụ provider credentials (`resolveProvider` giữ strict/lenient + `providerName ?? defaultName` cho display).
- Executors chuyển toàn bộ `ctx.global` sang `ctx.config` (grep-verified — chỉ còn đọc `transcribe.apiKey` từ global; `StageContext.global` = credentials-only).
- PUT global: lưu defaults thôi, đụng 0 project (test victim giữ `done` + config byte-identical; project tạo SAU PUT mới nhận defaults mới). `evaluateAllProjectsForConfigChange` + `projectDirExists` xoá khỏi engine.
- PATCH outputs toggles: tắt → `skipped`; bật lại artifacts còn → `done` (same bytes, không attempt mới); không reset status khác; idle → không mở run. Mid-run flip an toàn: evaluate reorder branch — running/failed/stopped checked TRƯỚC `isSkipped` (RED-first tested).
