# 02: Bỏ cache + trạng thái `pending` + Re-run v2 (eager reset downstream)

**What to build:** Bỏ hẳn cơ chế cache (cache key, fingerprint, HOLD, re-entry tự động theo key). Model trạng thái mới: `pending | running | done | failed | stopped | skipped` — `pending` thay cho cả `blocked` lẫn `ready`; DB drop cột cache key + hold. Re-run một step: guard 409 nếu đang có BẤT KỲ step nào running (kèm danh sách); ok thì toàn bộ downstream bắc cầu về `pending` NGAY LỨC TÍ, artifacts outputs + error logs của chúng xoá khỏi disk, gate nằm trong subtree về `null` (review cũ áp cho artifacts đã xoá — vô nghĩa), xuất 1 event `reset` mang danh sách stageIds; chính step bị re-run cũng xoá sạch rồi chạy lại THẬT (không bao giờ cache hit). `done` giờ chỉ nghĩa là "lần chạy gần nhất thành công + outputs còn trên disk" (integrity check thay fingerprint). Đổi input/config KHÔNG tự invalidate nữa — re-run là con đường duy nhất.

Transition map (từ prototype, đã duyệt):

```
pending → running (dispatch: deps done + gates approved)
running → done | failed (finalize) · running → stopped (stop/restart)
failed/stopped → pending (chỉ qua re-run)
done/skipped → pending (re-run upstream · outputs mất trên disk)
skipped: derived theo outputs config mỗi lượt evaluate
```

**Blocked by:** 01 (evaluate mới cần nhánh `stopped` sticky).

Status: resolved

- [x] Migration: enum status mới; drop 2 cột (cache key + hold); `bun run db:generate` + migrate sạch trên dev DB có data cũ
- [x] Evaluate v2: topo pass — skipped → running giữ → failed sticky → stopped sticky → còn lại: outputs vắng → pending; outputs đủ + prior done/skipped → done; else pending + dispatchable khi deps done + gates approved. KHÔNG còn fingerprint/HOLD/invalidation propagation
- [x] Re-run: guard 409 (danh sách step running trong message) → reset downstream EAGER (pending + xoá artifacts — dub TTS xoá cả thư mục units — + xoá error log + clear phase) + reset chính nó + gate trong subtree → null + publish 1 event `reset { stageIds }`
- [x] Dispatch: run active → dispatch pending đủ điều kiện; nhánh độc lập song song; hết in-flight → run kết thúc
- [x] Gate plumbing giữ nguyên: extract_terms / build_subtitles done → gate `awaiting-review`; approve = resume; node/chip "Chờ duyệt" chỉ hiện khi stage giữ gate đang `done`
- [x] REST/SSE: statuses enum mới; snapshot bỏ cache key; event `reset` thêm vào union + replay-safe
- [x] Tests: engine tests viết lại theo model mới; re-entry tests theo cache key BỎ (đổi input không tự re-run nữa); 1 test mỏng mapping reason→HTTP status của route control

## Comments

Closed 2026-12-12. Commits `0191018` (state machine v2 — evaluate v2 + drop cache + re-run v2 eager reset, 35 files +2019/−2289) + `7743355` (docs update) trên `prc/02-no-cache`, merged fast-forward vào `pipeline-run-controls`. Verify trên merge: `bun test` 742 pass / 0 fail / 2 skip env-gated + `bunx tsc --noEmit` clean. Migration `drizzle/0005_absent_micromax.sql` — drop đúng 2 cột `stage_states.cache_key` + `stage_states.held_failed`, apply sạch trên dev DB có data thật (status là text column nên không cần DDL cho status mới; rows legacy `blocked`/`ready` tự heal ở evaluate đầu tiên).

**Judgment calls đã chốt:**
1. `done` = integrity-only (outputs còn trên disk + prior done/skipped → done, không kiểm tra dep/gate) — làm story 19 (bật lại outputs → done trả lại, không attempt mới) fall out tự nhiên; pin trong tests.
2. `downstreamOf` loại origin (pure downstream); `runStage` tự prepend — contract sạch, documented trong graph.ts.
3. `resetGateState` no-op khi gate đã `null` (chống event spam).
4. Engine cho phép re-run stage `skipped` (không guard thêm); UI ẩn nút theo ticket.

**Handoff cho tickets 03–06 (engine surface hiện hành):**
- Event `reset`: `{ type: 'reset', payload: { stageIds } }` — stageIds là subtree đầy đủ (self + transitive downstream) theo topo order, đúng 1 event mỗi re-run, publish TRƯỚC các event `pending` per-stage. Replay từ ring buffer replay verbatim — handler client phải idempotent. `EVENT_TYPES` đã đăng ký `reset` nhưng use-project-detail chưa có case xử lý — việc của ticket 03.
- Engine: `evaluate(projectId)` → `EvaluateResult { statuses, changed, dispatchable }`; `runStage(projectId, stageId)` → `StartRunResult` (reason `'active'` kèm `runningStages?: StageId[]` — đã nằm trong message 409); graph helpers `activeDependenciesOf(stage, config)` / `downstreamOf(stage, config)`; `resetGateState` private trong engine.ts, sát bên `setGateState`.
- Gate-null: subtree chứa `extract_terms` → termbase gate null; chứa `build_subtitles` → subs gate null (re-run `demux`/`extract_terms`/`translate` null cả 2 gates). Gate về `awaiting-review` chỉ qua `onStageCompleted` khi owner done lần nữa.
- Ticket 06: `PATCH /terms` + `PATCH /cues/:cueId` hiện gọi `evaluateAndDispatchAfter({ resume })` — với cache đã bỏ, sửa term/cue không còn tự re-run (tests pin behavior interim này). Phải chuyển sang reset routine + resume; recommend expose chung `resetSubtreeAndRun(projectId, stageId)`.
- Ticket 03: logic hiện nút Re-run nằm duy nhất ở `stage-detail-card.tsx` (`rerunnable = status !== 'running' && status !== 'skipped'`); message 409 đã có danh sách stage running cho banner.
- Ticket 05: lưu ý evaluate v2 dùng integrity check outputs-on-disk — PATCH outputs toggles recompute skipped phải khớp semantics này.
