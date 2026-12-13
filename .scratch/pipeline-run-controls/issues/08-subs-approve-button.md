# 08: Subs gate thiếu nút approve trên UI

**What to build:** Phát hiện trong browser check của ticket 03: `gate-detail-card.tsx` import sẵn `approveSubs` (api-client) nhưng không render nút duyệt cho subs gate — duyệt phụ đề sau khi `build_subtitles` done hiện chỉ làm được qua API, còn termbase gate thì có nút. Đồng bộ: subs gate ở trạng thái `awaiting-review` cần nút **Duyệt** (approve → gate `approved` + resume ngầm pipeline — engine đã có đủ), cùng feedback trạng thái tương ứng (approved → chip/label đổi, pipeline tự chạy tiếp theo event SSE).

**Blocked by:** 03 (nối tiếp trên UI đã merge).

Status: resolved

- [x] Subs gate `awaiting-review` → nút Duyệt trên gate card, gọi `approveSubs` đã có trong api-client
- [x] Approve xong → UI phản ánh `approved` + pipeline resume ngầm thấy được qua SSE (stages pending → running)
- [x] Termbase gate giữ hành vi hiện có (không regression); không đổi engine/API — chỉ UI wiring
- [x] Test: UI-level test nếu seam cho phép (pure render logic), tối thiểu tsc + bun test xanh; browser check nhanh case duyệt subs → mux/dub chạy tiếp

## Comments

Closed 2026-12-13. Commit `4948304` (4 files, +95/−3) trên `prc/08-subs-approve`, merged fast-forward vào `pipeline-run-controls`. Verify: `bun test` 777 pass / 0 fail / 2 skip env-gated + `bunx tsc --noEmit` clean.

Thiết kế: gap xác nhận đúng như ticket — `approveSubs` import sẵn (unused), footer ternary chỉ render button cho `isTermbase`. Pure render-decision tách riêng `subs-gate-actions.ts` (21 dòng: `subsGateAction` + `subsApproveNotice`) vì test import card file sẽ transitively load `shared/api-client.ts` đọc `window.location.origin` lúc module load (crash bun test) — precedent `follow-selection.ts` của ticket 03. 8 tests mới (`src/web/__tests__/projects/subs-gate-actions.test.ts`). Nút Duyệt styling giống hệt termbase ("Duyệt — chạy tiếp" / "Đang duyệt…"), có double-approve guard trước khi SSE kịp phản ánh.

Browser check PASS (project `creator-test-sample`, DB `hypercut_t08`): termbase approve regression OK (cascade translate → build_subtitles trên API thật) → subs gate awaiting → bấm nút mới → toast + chip Approved + DAG "Chờ duyệt" cleared + mux_sub Running 53% trong ~2.5s qua SSE → mux_dub done, badge "Hoàn tất", 3/3 deliverables play được. Screenshots: `cut-worktrees/notes/t08-screens/`.

**Phát hiện env đáng chú ý (cho report + ticket sau):** `src/index.ts` hardcode `.listen(3000)` — `PORT` env KHÔNG được honor, và Bun trên macOS bind reusePort nên 2 instance khác DB **im lặng chia sẻ** :3000 (round-robin giữa 2 app khác DB — cực kỳ dễ confuse khi debug). Nên có ticket: honor `PORT` env ở composition root.
