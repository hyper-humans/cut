# 06: Explicit invalidation — PATCH terms / PATCH cues reset downstream + tự chạy lại

> **Superseded note (2026-12-13, ADR 0001):** terms hợp nhất một file `terms.json` `{entries}` — PATCH sau approval GHI ĐÈ entries, không còn `version++`. Hành vi invalidation (reset subtree + resume) giữ nguyên.

**What to build:** Thay chỗ từng dựa vào cache key lệch để auto re-run, bằng reset TƯỜNG MINH dùng chung routine với re-run (về pending + xoá artifacts/logs/error + event `reset`) rồi auto-resume dispatch: sửa termbase sau approval → translate + toàn bộ downstream của nó về pending rồi tự chạy lại; sửa cue sau subs approval (subtitles.json + vi.srt đổi) → mux_sub + dub chain + downstream về pending rồi tự chạy lại. Đang có run active → các step pending mới được cascade hiện hữu nhặt lên khi đủ điều kiện (không mở run thứ hai).

**Blocked by:** 02.

Status: resolved

- [x] PATCH terms → reset subtree translate + resume ngầm (đúng semantics "tự re-run" cũ, giờ qua reset)
- [x] PATCH cue → reset subtree build_subtitles (cả 2 nhánh fan-out) + resume ngầm
- [x] Reset tái dùng routine re-run — không code 2 lần; event `reset` publish đúng danh sách
- [x] Gate flow tests: sửa terms sau approval → translate chạy lại với thuật ngữ mới; sửa cue → mux/dub sản phẩm mới

## Comments

 Implemented 2026-12-13 — commits `f14eb7d`…`64752b3` (5 slices TDD) trên `prc/06-invalidation` (base `7743355` = integration tip, merge up-to-date). Verify: `bun test` 746 pass / 0 fail / 2 skip env-gated (baseline 742 + 4 test mới; 2 pin interim "PATCH không tự re-run" đã REWRITE theo explicit invalidation) + `bunx tsc --noEmit` clean.

**Shared export:** `resetSubtreeAndRun(projectId, stageId, opts?: { belowOnly?: boolean })` trong `engine.ts` — reset EAGER subtree (pending + xoá artifacts/logs/error + ĐÚNG 1 event `reset` + gate-null trong subtree) rồi resume ngầm qua `evaluateAndDispatch(resume)`: run active → cascade hiện hữu nhặt khi đủ điều kiện (không mở run thứ hai); idle → mở run. `runStage` giữ busy-guard 409 rồi delegate (guard re-run-only). PATCH terms → `resetSubtreeAndRun(id, 'translate')`; PATCH cue → `{ belowOnly: true }` = pure downstream (build_subtitles KHÔNG chạy lại — subtitles.json vừa được route ghi; subs gate stays approved).

**Judgment calls đã chốt:**
1. **PATCH không 409 khi có stage running** (spec stories 17–18 + ticket text: "các step pending mới được cascade hiện hữu nhặt khi đủ điều kiện, không mở run thứ hai" — không có chữ nào chặn PATCH giữa chừng; 409 là guard UI re-run). Hệ quả phải xử lý: reset qua stage ĐANG CHẬY (mux_sub đang viết sub.mp4 khi user sửa cue — timing phổ biến nhất của story 18) → finalize không được nhận outputs attempt cũ làm done stale. Engine thêm flag `invalidated` (đối xứng `stopRequested`, tiêu thụ 1 lần): finalize thấy flag → xoá outputs, về pending, re-dispatch với inputs mới trong CÙNG run; executor throw → fail như thường; stop giữ ưu tiên cao hơn. Pinned trong invalidation-scenarios.test.ts (translate held → PATCH terms giữa chừng → attempt 2 đọc terms v2).
2. **belowOnly** cho PATCH cue vì reset-subtree của cue phải START BELOW build_subtitles: nếu gồm origin thì (a) executor build_subtitles ghi đè mất edit của user, (b) gate-null logic null subs gate. downstreamOf vốn pure (loại origin — handoff 02) nên opts flag là đủ.
3. Gate semantics verify đúng như ticket: subtree translate không chứa extract_terms → termbase approved giữ nguyên; subs gate chỉ re-await khi subtree chứa build_subtitles (re-run translate — hành vi cũ giữ nguyên).

**Handoff cho ticket 03 (UI):** event `reset` giờ xuất phát từ CẢ PATCH terms/cues (không chỉ re-run) — stageIds đúng subtree bị reset; `gate` event KHÔNG xuất hiện khi invalidation không chạm gate owner. UI text "Re-run bị kho khi đang chạy" không áp cho PATCH (200 bình thường).

**Merger hints (files tickets 03/04/05 có thể đụng):** `engine.ts` (exports mới `resetSubtreeAndRun`; `finalizeStage` thêm nhánh invalidated ngay sau nhánh stopRequested; `resetSubtreeStages` tách từ body runStage; activeRuns kind 'stage' không còn — resume mở kind 'pipeline'), `gates/termbase/patch.ts` + `gates/subs/cue.ts` (import chuyển sang resetSubtreeAndRun), tests: `__tests__/pipeline/invalidation-scenarios.test.ts` (file mới, harness nhân bản rerun-scenarios), rewrites trong `__tests__/gates/termbase-gate.test.ts` + `subs-gate.test.ts`, `docs/architecture.md` (bullet Explicit invalidation).

Closed 2026-12-13 — merged vào `pipeline-run-controls` qua merge commit `33fe448` (conflict duy nhất ở `docs/architecture.md` với ticket 04, resolve giữ cả 2 phần). Verify trên merge: `bun test` 749 pass / 0 fail / 2 skip env-gated + `bunx tsc --noEmit` clean. Gate flow tests đã có (rewrites termbase-gate + subs-gate + invalidation-scenarios) — checkbox cuối tick kèm closure này.
