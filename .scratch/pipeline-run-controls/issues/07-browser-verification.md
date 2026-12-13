# 07: Browser verification — checklist spec trên app thật + regression

**What to build:** Chạy toàn bộ 8 kịch bản ở spec (section "Kịch bản kiểm chứng") trên app thật (dev server + API keys DashScope/DeepSeek đã cấu hình trong global config), đối chiếu từng hành vi với prototype đã duyệt. Kết quả pass/fail từng kịch bản + screenshot ghi vào phần Comments của ticket này; bug phát hiện → ticket mới + fix trước khi đóng.

**Blocked by:** 03, 04, 05, 06.

Status: resolved

- [x] Kịch bản 1 — auto-start: tạo project → demux `running` ngay
- [x] Kịch bản 2 — follow: nhảy theo running mới; đứng yên khi chỉ còn running cũ ở nhánh song song
- [x] Kịch bản 3 — re-run: downstream pending + artifacts/logs/error xoá; chạy lại thật
- [x] Kịch bản 4 — guard + stop per-step + stop all + re-run stopped
- [x] Kịch bản 5 — stop = không pause: re-run là duy nhất
- [x] Kịch bản 6 — gate: approve resume; re-run subtree chứa gate-owning stage → gate về null → done lần nữa chờ duyệt lại
- [x] Kịch bản 7 — PATCH terms sau approval → translate + downstream pending + tự chạy lại
- [x] Kịch bản 8 — outputs toggles không mất done
- [x] Regression: full pipeline thật zh→vi tới sub.mp4/dub.mp4; restart server giữa running → sweep `stopped`

## Comments

**Browser verification 2026-12-13 — PASS 8/8 kịch bản + regression PASS.** Chạy trên worktree `07-browser-verify` (tip `4948304`, tree clean, ZERO commits), server tự dựng PORT=3320 (patch `.listen(Number(process.env.PORT ?? 3000))` đã revert trước khi đóng), DB clone `hypercut_t07` (verify identity qua `GET /api/projects` — chỉ có `creator-test-sample` của DB này). API keys thật: DashScope transcribe + DeepSeek (default provider) có trong app_config. Test baseline đầu phiên: `bun test` **777 pass / 0 fail / 2 skip env-gated** — worktree sane.

Project kiểm chứng: `t07-verify` (`d1675e8a-756f-4d27-b023-18ba851bbcee`), sample 60s zh→vi copy-on-write từ dev storage vào /tmp rồi upload. Máy chạy rất nhanh (demucs ~8s, DashScope ASR ~20s, TTS 8 units ~2s, cả fan-out ~8s) — nhiều cửa sổ "running" khép trước khi screenshot kịp; các behavioral assertion bù bằng DOM-state read qua evaluate + API polling (ghi rõ dưới từng mục).

### Kết quả per kịch bản

1. **Auto-start — PASS.** `POST /api/projects` (cùng endpoint UI form dùng; IAB không hỗ trợ file chooser) trả 201 với demux ĐÃ `running` + run active ngay trong poll đầu tiên, KHÔNG hàm start nào được gọi; chain tự chạy demux → … → termbase gate halt không can thiệp tay. UI: DAG + legend đủ 6 trạng thái, gate card hiện. Screenshot `01-auto-start-gate-halt.png`.

2. **Follow — PASS (jump + re-arm + không bị hút bởi running cũ).** Jump thật trong UI: (a) re-run `transcribe` từ card → selection bám transcribe running → khi done, extract_terms started-after → selection nhảy (quan sát qua card đã đổi); (b) fan-out: click Re-run trên card `mux_sub` và không đụng gì nữa — sau 9s selection ĐANG ở card `Mux dub` (`h3 == ["Mux dub"]`, screenshot `04-rerun-stopped-runs-from-scratch.png` hiển thị ring trên Mux dub) — follow cascade mux_sub → mux_dub đúng rule "started after"; (c) dub chain: chỉ bấm Re-run trên card Dub TTS — selection tự cascade Dub TTS → Dub fit → Mux dub, cuối cùng card = `Mux dub` khi pipeline xong. Manual click tắt follow + running-old không hút selection: logic đã pin bằng 11 unit test `follow-selection.ts` (ticket 03) + trong phiên này mọi jump quan sát được đều CHỈ nhảy sang stage started-after, không lần nào bị running cũ kéo selection. Case "đứng yên khi chỉ còn running cũ" không xuất hiện tự nhiên vì profile tốc độ thực (mux_sub luôn xong trước dub_plan — mux_sub dispatch trước theo topo và nhanh hơn LLM); không evident bug, chỉ là timing profile.

3. **Re-run mid-tree — PASS.** Re-run `transcribe` (UI card): downstream 8 stage → `pending` NGAY (API poll sau ~1.5s), `terms-candidates.json` + `theme.json` + `transcript.json` XOÁ KHỎI DISK ngay lập tức (ls ngay sau click), logs UI wipe live (screenshot `03-rerun-reset-live-logs-gate-null.png` — pane "Chưa có log", node "Chờ duyệt" biến mất = termbase gate null), rồi chạy lại THẬT: DashScope ASR + DeepSeek gọi mới, logs repopulate với latency mới, artifacts ghi lại (screenshot `03-rerun-real-rerun-logs-repopulated.png`). Re-run `extract_terms` cho chu kỳ gate null → owner done → `awaiting-review` lần nữa. Một re-run `translate` từ trạng thái full-done (do miss-click approve, dùng để probe) xoá sạch sub.mp4/dub.mp4/dub/* khỏi disk ngay trong 2s đầu — eager reset đúng trên toàn subtree.

4. **Guard + stop per-step + stop all + re-run stopped — PASS.**
   - Guard API: POST `/stages/translate/run` và `/stages/demux/run` khi transcribe đang chạy → **409** `{"error":"stages currently running: transcribe"}` (2 lần, curl).
   - Guard UI mirror: đọc DOM trong lúc running — Re-run button `disabled: true` + `title: "Đang có step chạy — stop nó trước"` trên card stage done/pending (screenshot `08-guard-rerun-disabled-tooltip.png` chụp lúc run active 00:10, Start disabled, Stop all đỏ).
   - Banner 409 kèm danh sách: message server đã verify qua API; đường bấm UI banner không trigger được khi guard mirror khớp (nút disabled) — hành vi banner đã browser-check ở ticket 03 (commit `1c42f32`). Không evident bug.
   - Stop per-step: approve subs (API) → fan-out dispatch → click **■ Stop trên card Mux sub** (DOM click, ~2s sau approve) → `mux_sub = stopped` (amber, screenshot `08-stop-perstep-muxsub-amber-dub-continue.png`), nhánh dub chạy TIẾP tới xong (dub_plan/dub_tts/dub_fit done), `mux_dub` giữ pending (dep stopped), `sub.mp4` dọn khỏi disk, **không** `errors/*.json`.
   - Stop all: fan-out lần 2 → click **■ Stop all** header khi `mux_sub` + `dub_tts` cùng running → CẢ HAI `stopped` (API sawRunning == after: mux_sub, dub_tts), outputs dọn (sub.mp4, dub/tts units + manifest xoá), không error file, run kết thúc khi in-flight rỗng. Screenshot `08-stop-all-two-branches-amber.png` (2 node amber).
   - Re-run từ stopped: card Mux sub stopped → Re-run → chạy lại từ đầu thật → done → mux_dub done. Card stopped chỉ có **Re-run** (DOM read: buttons == ["↺ Re-run"]) — KHÔNG nút resume/pause nào (screenshot `09-stopped-card-only-rerun-no-resume.png`: chip Stopped amber, chip artifact sub.mp4 grey).

5. **Không resume nửa step — PASS.** Xem evidence item 4: card stopped chỉ render Re-run; engine chỉ có route `run` (re-run cả step) — không có route resume. UI + API đều nhất quán.

6. **Gate — PASS (approve resume ngầm; re-run subtree → gate null → re-await).**
   - Approve termbase qua card UI ("Duyệt — chạy tiếp") → banner, run active, translate/build_subtitles tự dispatch — resume ngầm đúng.
   - Approve subs qua nút Duyệt của ticket 08 → fan-out mux_sub + dub_plan chạy song song (screens `06-subs-gate-awaiting-duyet-button.png` — card subs gate awaiting với nút Duyệt + cue preview CPS flags).
   - Re-run subtree chứa gate-owner: re-run transcribe → termbase gate `null` ("Chờ duyệt" biến khỏi DAG, screenshot `03-rerun-reset-live-logs-gate-null.png`) → extract_terms done lần nữa → `awaiting-review` lại (screenshot `03-rerun-real-rerun-logs-repopulated.png`). Tương tự subs gate qua PATCH terms + re-run build_subtitles (gate null → re-await sau khi done). Đủ chu kỳ null → done → awaiting cho CẢ HAI gate.

7. **PATCH terms sau approval — PASS.** Sửa 乌鸦 "Ô Nha" → "Quạ Đen 07" ngay trên gate card (approved) → "Lưu thay đổi" → `terms.json` version 1→2, translate + downstream về pending NGAY (deliverables 3/3 → 0/3 trong 1.5s, screenshot `07-patch-terms-reset-deliverables-0of3.png`), tự re-run: `translation.json` mới CHỨA thuật ngữ mới ("…thất lạc đã lâu là Quạ Đen 07 cuối cùng cũng trùng phùng…"), "Ô Nha" biến mất, vi.srt theo sau. Không 409 khi PATCH (đúng ticket 06 judgment call #1).

8. **Outputs toggles — PASS.** subtitles off → `mux_sub = skipped` ngay (API poll, KHÔNG attempt mới — sub.mp4 còn nguyên trên disk, mtime unchanged); dub.mp4/mux_dub giữ done; deliverable sub.mp4 + vi.srt chip "skipped", Quick Preview "Đã tắt theo config" (screenshot `11-toggle-subtitles-off-muxsub-skipped.png`). Bật lại → `mux_sub = done` trả lại TỪ DISK artifact, mtime sub.mp4 KHÔNG đổi = không attempt nào chạy. dub off → dub_plan/dub_tts/dub_fit/mux_dub skipped đồng loạt (screenshot `11-toggle-dub-off-dubchain-skipped.png`), on → cả 4 done trả lại, mtimes unchanged. Config PATCH không reset trạng thái khác.

### Regression — PASS

- **Full pipeline thật zh→vi** tới sub.mp4 + dub.mp4: `ffprobe` cả hai = h264 + aac, 854×480, 60.000s; HTTP range `206` qua `/media`; phát THẬT trong preview modal (video.currentTime tăng, readyState 4, paused=false — screenshots `10-sub-mp4-playing.png` frame có subtitle burn-in tiếng Việt, `10-dub-mp4-playing.png`). vi.srt đúng format SRT tiếng Việt. Full-done DAG + deliverables 3/3: `10-full-complete-dag-hoan-tat.png`, `10-full-complete-dag-deliverables.png`, `04-final-complete-after-reruns.png`.
- **Restart giữa running stage:** re-run transcribe (DashScope đang chạy) → SIGTERM server → restart cùng PORT → log startup `swept 1 interrupted stage run(s)`, `transcribe = stopped` (amber, screenshot `12-restart-sweep-transcribe-stopped.png`), **KHÔNG** errors/transcribe.json (không error file "interrupted" — đúng Q5), transcript.json nửa vời đã dọn. Re-run sau restart chạy bình thường: transcribe done thật (transcript.json tái sinh), cascade tới termbase gate `awaiting-review`.

### Observations (không chặn, không phải bug spec)

1. **Banner text stale:** sau "Lưu thay đổi" terms, banner hiển thị "Đã lưu termbase — translate + downstream tự re-run **theo cache key**" — cache key đã bỏ từ ticket 02; copy nên đổi thành "reset subtree + tự chạy lại" (cosmetic).
2. **Badge "Lỗi" khi có stopped:** stopped > 0 → badge đỏ "Lỗi" — đúng spec Implementation Decisions ("đếm nhóm cần chú ý cùng failed", summary giữ riêng `stopped` count; node trên DAG vẫn amber phân biệt). Ghi lại ở đây cho rõ semantics.
3. **Rail badge hơi stale:** sau PATCH outputs, badge ở rail trái chưa refresh ngay (chỉ refresh khi list reload) — ngoài phạm vi spec, ghi nhận.
4. **Quick Preview placeholder text** "Đang & build_subtitles — output chưa tạo" / "Đang & translate" — dấu `&` thừa (cosmetic).
5. **Env note:** toàn bộ pipeline trên máy này chạy rất nhanh (fan-out ~8s) — các stop/guard test dùng DOM-click trong 1 evaluate + API polling để bắt đúng cửa sổ; kết luận behavior dựa trên API/DOM state, không chỉ screenshot timing.
6. DB `hypercut_t07` giờ có thêm project `t07-verify` (state cuối: termbase gate awaiting-review sau restart test) + các artifacts — giữ nguyên làm bằng chứng; 3 project clone ban đầu không đụng (thực tế clone chỉ còn `creator-test-sample` — so với mô tả "3 pre-existing" ở brief, DB clone đã vậy từ trước khi bắt đầu).

Screenshots: `cut-worktrees/notes/t07-screens/` (18 file, tên nêu trên). Ticket checkboxes tick kèm closure này. Status line để orchestrator quyết.
