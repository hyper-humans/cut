# 04: Tạo project là pipeline chạy step 1 luôn (auto-start)

**What to build:** Tạo project xong (upload xong, project ready) — pipeline mở run và dispatch step 1 (Demux) NGAY trong cùng request, không cần bấm Start. Không chặn khi thiếu API key (Q3): step nào thiếu điều kiện sẽ `failed` với error log rõ ràng hiển thị trên UI. Nút Start trên header vẫn giữ cho ngữ cảnh resume (sau stop/fail/gate-halt).

**Blocked by:** 02.

Status: resolved

- [x] POST tạo project trả 201 khi demux đã được dispatch (mở detail thấy Demux `running` ngay, không bấm gì)
- [x] Thiếu key → demux/separate vẫn chạy (không cần key), transcribe `failed` + error log hiển thị — không có gì chặn auto-start
- [x] Lỗi auto-start (hiếm) chỉ log warn, KHÔNG làm fail create; upload fail giữa chừng không để lại run active
- [x] Flow test qua engine seam: create → dispatch không cần gọi start API

## Comments

Closed 2026-12-13. Commit `60e1441` `feat(projects): auto-start pipeline on create` (4 files, +223/−19) trên `prc/04-auto-start`, merged fast-forward vào `pipeline-run-controls`. Verify trên merge: `bun test` 745 pass / 0 fail / 2 skip env-gated + `bunx tsc --noEmit` clean.

Thiết kế: hook `startPipeline` đặt sau `set({ status: 'ready' })` trước return 201 — vị trí này đảm bảo cấu trúc rằng upload fail/abort giữa chừng không thể để lại run active; bọc try/catch warn-only (create không bao giờ fail vì auto-start). Tests qua engine seam: (1) create → 201 → run active ngay, cascade tới gate halt, không gọi start API; (2) Q3 — transcribe thiếu key → demux/separate vẫn chạy, create vẫn 201, error log hiện qua GET error route; (3) upload abort → row + dir xoá, không run active. e2e-smoke-stub chuyển wave 1 sang auto-start (bỏ manual start call). Response 201 body không đổi → không ảnh hưởng Eden/treaty; nút Start giữ nguyên cho resume (pin bằng assertion gate-halt).
