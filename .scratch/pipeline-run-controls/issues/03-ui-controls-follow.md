# 03: UI controls + follow v2 — trải nghiệm đúng như prototype

**What to build:** Trên UI, mọi thao tác pipeline phản ánh đúng model v2: nút Re-run hiện cho mọi trạng thái trừ running/skipped, tự khoá kèm tooltip khi đang có step chạy (mirror guard 409), banner 409 nêu rõ step nào đang chạy; logs + progress của các step bị reset xoá live theo event `reset` (đúng cả khi replay lại từ ring buffer — event áp tuần tự); selection follow đúng Q7 — bám khi selected đang running, nó done thì chỉ nhảy sang step running **bắt đầu sau** nó, running cũ ở nhánh khác không hút selection, click tay tắt follow; legend + node + chip đủ 6 trạng thái (pending xám, stopped amber).

**Blocked by:** 02.

Status: resolved

- [x] Node DAG + legend + chip trạng thái: pending (xám solid), stopped (amber); bỏ ready/blocked; node "Chờ duyệt" tím chỉ khi stage giữ gate đang `done` + gate `awaiting-review`
- [x] Card: nút ■ Stop khi running; Re-run disabled + tooltip "Đang có step chạy — stop nó trước" khi busy; banner 409 kèm danh sách step đang chạy
- [x] Handler event `reset`: xoá logs + progress của đúng các stageIds — verify qua trường hợp replay sau refresh (logs cũ đã reset không hồi sinh)
- [x] Follow: nhảy chỉ sang running bắt đầu sau selected (mốc = thứ tự event start); đứng yên khi chỉ còn running cũ; click tay tắt follow / click node running bật lại; failed/stopped giữ selection xem lỗi
- [x] Browser check nhanh 5 case: auto-run chain, follow, re-run reset UI, guard + stop, gate re-review

## Comments

Closed 2026-12-13. Commits `17d3090` (follow v2 pure function `follow-selection.ts` + 11 tests + reset handler idempotent replay-safe) + `813b74a` (controls: DAG "Chờ duyệt" tím đúng điều kiện, Re-run disabled + tooltip qua `anyStageRunning`) + `1c42f32` (fix đọc 409 message qua Eden treaty `{status, value}` — banner giờ hiện đúng danh sách stage running) + `b90276f` (merge integration). Sau merge integration: 769 pass / 0 fail / 2 skip env-gated + tsc clean.

Browser check 5/5 PASS trên server thật (:3310, sample 60s, project `t03-ui-check` trong `hypercut_t03`), screenshots tại `cut-worktrees/notes/t03-screens/`:
1. Auto-run chain — 1 lần Start chạy demux→…→mux_dub hết, badge "Hoàn tất", 3/3 deliverables play được.
2. Follow — translate done → selection tự nhảy build_subtitles (started after); click tay tắt; mux_sub done → nhảy mux_dub.
3. Re-run reset UI — logs 4185 chars → empty-state live; refresh giữa run → logs cũ KHÔNG hồi sinh.
4. Guard + stop — Re-run disabled + tooltip đúng khi busy; API POST thẳng → 409 nêu tên stage running; banner hiện list từ server; stop → stopped amber, outputs dọn, không error file, nhánh dub chạy tiếp; re-run từ stopped → chạy từ đầu tới done.
5. Gate re-review — tím chỉ khi owner done + awaiting; re-run subtree → gate null → owner done lần nữa → awaiting lại. Bonus: dub toggle off → skipped (không có Re-run), on → done trả lại.

Phát hiện (gap có sẵn, không thuộc ticket này): `gate-detail-card.tsx` import `approveSubs` nhưng KHÔNG render nút approve cho subs gate — duyệt subs gate qua UI hiện không thể (kiểm duyệt qua API). → Ticket 08.

Ghi chú env: server `src/index.ts` hardcode port 3000; override `PORT` tạm thời chỉ dùng cục bộ, đã revert trước commit. Tab browser nền bị throttle có thể hụt SSE (behavior browser-level, không phải bug app).
