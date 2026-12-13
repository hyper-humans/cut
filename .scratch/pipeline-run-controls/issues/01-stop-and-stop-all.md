# 01: Stop step đang chạy + Stop all (header)

**What to build:** Trên app, step đang running có nút **■ Stop** trong detail card của nó; project header có nút **■ Stop all** dừng MỌI step đang running. Stop kill process con thật (qua pid đang lưu), step rơi về trạng thái mới `stopped` (amber trên UI), artifacts nửa vời xoá, KHÔNG sinh error file. Không có pause giữa step — re-run cả step là cách duy nhất chạy lại. Nhánh song song còn lại chạy tiếp bình thường; run kết thúc khi không còn gì in-flight. Server restart giữa chạy cũng cho kết quả `stopped` (thay cho `failed` + error "interrupted" cũ).

Đây là ticket mở đầu vì chỉ **thêm** trạng thái `stopped` bên cạnh model hiện hành — chưa đụng cache — nên land được riêng, demo được ngay.

**Blocked by:** None (can start immediately).

Status: resolved

- [x] Stop 1 step running qua API → status `stopped`, process con chết thật (SIGTERM → grace → SIGKILL), outputs nửa vời xoá khỏi disk, không error file
- [x] Stop step không đang running → 409; stop-all khi không có gì chạy → no-op vô hại
- [x] Stop all → mọi step running thành `stopped`; run kết thúc khi in-flight rỗng; nhánh chưa chạy không bị đụng
- [x] Restart server giữa chạy → startup sweep cho `stopped` (bỏ error file "interrupted")
- [x] UI: nút Stop trên card running + Stop all trên header; node/chip `stopped` màu amber
- [x] Downstream của step bị stop không được dispatch; nhánh song song khác chạy tới xong
- [x] Tests qua engine seam: stop từng step / stop-all / sweep — theo pattern engine tests hiện có

## Comments

Closed 2026-12-12. Commit `fa4a172` `feat(pipeline): per-stage stop + stop all + stopped status` (18 files, +724/−82) trên `prc/01-stop`, đã merge fast-forward vào integration branch `pipeline-run-controls`. Verify: `bun test` 750 pass / 0 fail / 2 skip (env-gated) + `bunx tsc --noEmit` clean trên kết quả merge.

Điểm đáng chú ý cho ticket 02: `killByPid` (SIGTERM → poll → SIGKILL) đã dời vào `spawn.ts`; evaluate đã có branch `stopped` sticky; `artifacts.ts` có `removeArtifactRel` idempotent; stop finalize cố tình không đụng `cacheKey`/`heldFailed` (2 cột sẽ drop ở ticket 02); xoá dub TTS units dir thuộc reset routine của ticket 02; UI Re-run đã gồm `stopped` (để stopped stage không thành dead end); summary badge "Tạm dừng" tạm thời — spec "badge thêm `stopped`" làm cùng lượt renumber của ticket 02.
