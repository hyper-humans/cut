# Spec — Pipeline run controls (state machine v2, bỏ cache)

Status: ready-for-agent
Created: 2026-12-12
Nguồn: conversation + browser testing 2026-12-12. Grilling round 1 đã chốt Q1–Q7.
Prototype: `.scratch/pipeline-run-controls/prototype.html` (logic branch — pure engine module + guided walkthroughs).

## Problem Statement

User điều khiển pipeline qua UI nhưng model hiện tại là dataflow với cache key + lazy invalidation, sinh ra các hành vi không mong muốn:

- Re-run một step thì các step phía sau rơi về `blocked` kèm HOLD, artifacts + logs cũ còn nguyên — user không tin rằng chúng sẽ chạy lại thật.
- Đang có step chạy thì không có cách nào stop — không route, không nút; muốn "hủy" phải đợi hoặc restart server.
- Tạo project xong phải bấm Start tay.
- Cache key làm re-run bị bỏ qua (cache hit) — user tưởng bấm hụt.
- Selection trên DAG có bám step running nhưng semantics chưa rõ với nhánh song song.

## Solution

State machine v2 với 6 trạng thái (`pending`, `running`, `done`, `failed`, `stopped`, `skipped`), **bỏ hẳn cơ chế cache** (cache key, fingerprint, HOLD, re-entry tự động). Re-run là con đường DUY NHẤT chạy lại một phần pipeline, và nó luôn chạy thật: reset toàn bộ downstream về `pending` ngay lập tức, xoá artifacts + logs + error của chúng. Thêm cơ chế **Stop** (từng step + Stop all trên header) và auto-start khi tạo project. Selection trên DAG bám đúng "step running gần nhất".

## User Stories

1. As a user, I want pipeline tự chạy step 1 (Demux) ngay khi project vừa tạo, so that tôi không phải bấm Start thủ công sau upload.
2. As a user, I want thấy từng step chuyển pending → running → done theo dataflow với nhánh độc lập chạy song song, so that tôi biết pipeline đang ở đâu.
3. As a user, I want selection trên DAG tự nhảy theo step running mới khi step tôi đang xem (đang running) xong, so that tôi luôn thấy step "đang diễn ra" mà không phải click lại.
4. As a user, I want click chọn một step khác (done/failed/stopped) để xem artifact + log mà không bị pipeline kéo selection đi, so that tôi đọc xong lỗi của mình.
5. As a user, I want re-run một step làm toàn bộ step phía sau về pending NGAY LỨC TÍ (không ngoại lệ), so that tôi biết chắc chắn phần sau sẽ chạy lại từ đầu.
6. As a user, I want artifacts + logs + error log của các step bị reset bị XOÁ khỏi UI và disk ngay lúc re-run bắt đầu, so that tôi không nhìn nhầm dữ liệu cũ thành kết quả mới.
7. As a user, I want re-run luôn chạy thật lại (không bao giờ bị cache hit bỏ qua), so that bấm re-run là chắc chắn có attempt mới.
8. As a user, I want không re-run được step nào khi đang có step running (UI khoá nút + API trả 409), so that tôi không tạo ra hai luồng dữ liệu đè nhau.
9. As a user, I want stop một step đang chạy từ detail card của nó, so that tôi dừng một nhánh xử lý tôi không muốn tiếp tục.
10. As a user, I want một nút Stop all trên project header dừng mọi step đang running, so that tôi dừng cả pipeline trong một cú click.
11. As a user, I want step bị stop ở trạng thái `stopped` rõ ràng (màu amber) với artifacts nửa vời được dọn, so that tôi biết attempt đã chết và cần chạy lại.
12. As a user, I want KHÔNG có cơ chế pause giữa step — step stopped/failed chỉ có re-run cả step, so that model tinh thần đơn giản không phân mảnh.
13. As a user, I want nhánh song song còn lại tiếp tục chạy khi tôi stop một nhánh, so that stop một step không giết phần việc vẫn hợp lệ.
14. As a user, I want restart server chuyển step đang chạy thành `stopped` (không error file "interrupted"), so that semantics restart khớp với stop của tôi.
15. As a user, I want Review gate (termbase/subs) vẫn dừng pipeline chờ duyệt, approve là chạy tiếp, so that chất lượng bản dịch vẫn qua tay tôi.
16. As a user, I want re-run `extract_terms` / `build_subtitles` thì gate tương ứng chờ duyệt lại khi step đó done, so that kết quả mới luôn được duyệt trước khi chảy xuống dưới.
17. As a user, I want sửa termbase sau approval làm translate + toàn bộ downstream về pending (xoá artifacts/logs) rồi tự chạy lại, so that bản dịch luôn khớp thuật ngữ tôi vừa sửa.
18. As a user, I want sửa cue sau subs approval làm mux_sub + dub chain về pending (xoá artifacts) rồi tự chạy lại, so that sản phẩm cuối khớp phụ đề tôi vừa sửa.
19. As a user, I want bật/tắt outputs (subtitles/dub) chỉ tính lại skipped, bật lại không mất done nếu artifacts còn trên disk, so that thử nghiệm combo không phá thành quả cũ.
20. As a user, I want global config KHÔNG ảnh hưởng pipeline của project đã tạo — project dùng config riêng được materialize từ global lúc tạo project, so that đổi defaults cho project mới không đụng project đang chạy.
21. As a user, I want project config (PATCH) chỉ recompute skipped khi đổi, muốn chạy lại thì re-run tay, so that tôi kiểm soát mọi attempt một cách tường minh.
22. As a user, I want thấy error log + re-run trên step failed, so that tôi tự xử lý lỗi rồi chạy lại.

## Implementation Decisions

- **Trạng thái**: `pending | running | done | failed | stopped | skipped`. Bỏ `blocked`, `ready`, `cacheKey`, `heldFailed` (HOLD). DB migration drop 2 cột. Không có bảng runs/history — trạng thái thuộc hiện tại (giữ nguyên quyết định cũ).
- **Transition**: pending → running (dispatch); running → done/failed (finalize); running → stopped (stop/restart); mọi trạng thái trừ running/skipped → pending qua re-run (của chính nó hoặc upstream). `skipped` là derived theo outputs config trong mỗi lượt evaluate.
- **Dispatch rule**: run active → dispatch stage `pending` khi mọi dep trên đường đi `done` + mọi gate phía trên đường đi `approved` + không skipped. Nhánh độc lập chạy song song như cũ. Hết in-flight → run kết thúc.
- **Evaluate v2**: topo pass; thứ tự nhánh: skipped → running giữ → failed sticky → stopped sticky → còn lại: outputs vắng trên disk → pending (integrity); outputs đủ + prior done/skipped → done; else pending + dispatchable nếu deps + gates ok. KHÔNG còn fingerprint, cache key match, invalidated propagation, HALT dataflow — downstream đã được reset EAGER nên không có done stale.
- **Re-run** (guard: project uploading → 409; **có bất kỳ stage running → 409 kèm danh sách stage đang chạy**): reset downstream bắc cầu (theo activeDeps hiện hành, gồm edge mux_sub→mux_dub có điều kiện) — pending + xoá artifacts outputs (dub TTS xoá cả thư mục units) + xoá error log + clear phase — rồi reset chính stage tương tự, mở run và dispatch. Xuất **1 event `reset`** mang danh sách stageIds (client xoá logs + progress từ event này, hoạt động đúng cả khi replay lại từ ring buffer).
- **Gate**: plumbing giữ nguyên — `extract_terms`/`build_subtitles` done → gate tương ứng `awaiting-review`; approve = resume ngầm. *(Cập nhật 2026-12-13, ADR 0001: flag review trong project config tắt → gate `approved` NGAY lúc stage giữ gate done — pipeline tự duyệt, không awaiting; terms hợp nhất một file, không version.)* Re-run reset downstream EAGER (Q2: không ngoại lệ), gate chỉ đổi state lúc stage done. **Re-run/invalidation đè lên subtree chứa stage giữ gate → gate đó về `null` (chưa tới lượt)** — review cũ áp cho artifacts đã bị xoá, vô nghĩa; node trên DAG về `pending` thuần (không còn indicator "Chờ duyệt"), gate chỉ `awaiting-review` lại khi stage giữ gate done lần nữa (flag bật; flag tắt → tự approved lại).
- **Stop**: per-stage (route mới) — stage phải đang running (409 nếu không); cancel flag + kill process con qua pid; finalize thấy cancel flag → `stopped` (không error file), xoá outputs nửa vời. **Stop all**: nút trên project header, stop mọi stage đang running (Q6). Nhánh khác vẫn chạy tới khi xong; run kết thúc khi không còn in-flight.
- **Restart sweep**: stage `running` stale → `stopped`, kill pid như cũ, KHÔNG error file `interrupted` (Q5).
- **Auto-start**: tạo project xong (upload xong, status ready) → mở run + dispatch NGAY trước khi trả response (Q3: không chặn khi thiếu API key — stage thiếu điều kiện sẽ `failed` với error log rõ ràng).
- **Follow (UI)**: bám bật khi selected đang running; selected done → chỉ nhảy sang step running **bắt đầu sau** step vừa xong; nếu chỉ còn running cũ (bắt đầu trước) → đứng yên (Q7). Click tay tắt follow; click node running bật lại. Failed/stopped giữ selection để xem lỗi.
- **Config model (Q4)**: Global config là **default template**; lúc tạo project, config được **materialize đầy đủ** từ global defaults và lưu riêng trên project. Pipeline resolve config CHỈ từ project row. Đổi global config sau đó không ảnh hưởng project nào (bỏ hẳn config sweep toàn project). PATCH project config (v1: outputs toggles) → chỉ recompute skipped, không reset trạng thái khác.
- **SSE**: statuses enum mới qua mọi event; thêm event type `reset` `{ stageIds }`. Snapshot/REST bỏ cacheKey. Summary badge thêm `stopped` (đếm nhóm "cần chú ý" cùng failed).
- **UI**: legend + node styles cho 6 trạng thái (stopped = amber); nút Stop trên card running + nút Stop all trên header; Re-run hiện cho mọi status trừ running/skipped, disabled + tooltip khi đang có step running (mirror đúng guard 409); banner 409 nêu rõ stage nào đang chạy.

## Testing Decisions

- **1 seam chính** (Q1): engine surface — start / re-run / stop / stop-all / gate-resume / evaluate qua `waitForIdle`, với fixture executors inject qua registry hiện có. Mọi behavior state machine (dispatch order, eager reset, artifact deletion, stopped, follow-điều-kiện server-side như guard) test ở seam này. Prior art: engine tests + gate flow tests hiện có.
- 1 test mỏng cho mapping reason→HTTP status của các route control (409/400/404) — không test logic qua HTTP.
- Tests re-entry cũ theo cache key viết lại hoặc bỏ — thế giới mới: re-run luôn chạy thật, đổi input không tự invalidate.
- Browser verification manual cuối cùng theo checklist kịch bản (auto-start, follow 2 nhánh, re-run reset, guard + stop, gate flow, outputs toggles) — với API keys thật đã cấu hình trong global config (DashScope + DeepSeek).

## Out of Scope

- Pause/resume giữa step (chủ động loại — Q: "không có cơ chế pause giữa step").
- Bảng runs/history, replay attempt cũ.
- Nút stop-all ngoài header (context menu, keyboard shortcut…).
- Đổi đồ thị 11 stage, edges, gates trên đường đi, executors, providers, artifact layout.
- Auth, pagination, multi-project batch operations.
- Queue/worker ngoài process (ADR in-process giữ nguyên).

## Further Notes

- API keys DashScope + DeepSeek đã được cấu hình trong global config trong lúc test (2026-12-12) — browser verification có thể chạy full pipeline thật.
- Prototype logic branch đã mô phỏng toàn bộ model: nếu khi click-through bạn thấy "wait, that shouldn't be possible" — đó là bug trong Ý TƯỞNG, báo lại để sửa spec trước khi implement.
- Follow dùng event order (thứ tự start) làm mốc "bắt đầu sau" — không cần timestamp server mới.

## Kịch bản kiểm chứng (browser — làm sau khi implement, ticket 07)

1. Tạo project mới → DAG hiện demux `running` ngay không cần bấm Start.
2. Chọn demux đang running → xong → selection tự nhảy sang step running kế. Chọn step ở nhánh đang chạy khác → khi nó xong mà chỉ còn step cũ running → selection đứng yên.
3. Re-run một step giữa cây → downstream chuyển `pending` ngay, artifacts + logs + error của chúng mất khỏi UI và disk; các stage chạy dần khi dep done — chạy lại thật, không cache hit.
4. Trong lúc có stage running: Re-run bị khoá + 409 nếu gọi thẳng API. Stop step running → `stopped` (amber), downstream giữ pending. Stop all trên header dừng mọi step running. Re-run step stopped → chạy lại từ đầu.
5. Sau khi stop, không có cách nào "chạy tiếp nửa step" — re-run là duy nhất.
6. Duyệt gate → pipeline chạy tiếp (resume ngầm). Re-run subtree chứa stage giữ gate → gate về `null`, node về `pending` thuần; stage done lần nữa → gate `awaiting-review` lại.
7. PATCH terms sau approval → translate + downstream pending rồi tự chạy lại.
8. Outputs toggles: tắt → `skipped`; bật lại → `done` trở lại nếu artifacts còn trên disk, không có attempt mới nào chạy.
