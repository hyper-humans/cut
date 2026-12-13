# 07 — Implement refactor build_subtitles + golden tests + re-run project thật

Type: task
Status: resolved
Blocked by: 03, 04, 05, 06

## Question

Thực thi refactor theo specs chốt ở tickets 03–06 (destination của map: **refactor shipped**):

- Viết lại stage `build_subtitles` (phases mới: chunk → polish-loop → timing → serialize) + pure modules tương ứng; gỡ DP cue-split trên bản dịch nếu spec bỏ.
- **Contracts đóng băng**: input `translation.json`/`transcript.json`/`terms.json`/`theme.json`/`metadata.json`; output `subtitles.json` (segments + cues shapes, `CUE_FLAGS`) + `vi.srt` — subs gate / dub_plan / mux không phải đổi.
- Golden tests: fixtures từ data thật project `08a61737` (đang có bug overlap + flag vô căn cứ) — assert không còn cross-segment overlap, không flag CPS vô căn cứ, ranh giới cue ở clause boundary.
- Re-run stage trên project `08a61737` + duyệt gate UI — acceptance của map.

## Answer

Hoàn tất 2026-12-13. Refactor shipped trên integration branch `build-subtitles-refactor` (tip `86a1f1a`, gồm deliverables 08/04 ở `e985ac5`). Full suite **819 pass / 2 skip (env-gated) / 0 fail**, `bunx tsc --noEmit` sạch. Re-run thật trên project `08a61737` **done** qua server dev (hot-reload code mới) — gate subs `awaiting-review`, chờ duyệt UI (bước human cuối của acceptance).

### Commits

- `e985ac5` — pure modules 08/04 (chunker cap 19 + polish-prompt + dropCompressionBias + GLOSSARY)
- `0ddabaa` — config 06: `cpsFlagThreshold` 20 tách khỏi budget cps 17, `minCueDuration` 0.625 → 0.833; TypeBox `constraintSchema`; không migration
- `1ffb279` — `synthesizeWords` (spec 03 điểm 1) + **sửa `applyLlmSplit` cut-before** (semantics cũ lệch doc + vỡ ở cut cuối) + golden re-tune 0.833
- `789afb7` — cue-timing v2: contract toàn cục không sort, công thức A hold, flag ngưỡng `cpsFlagThreshold`, `speechWindow` giữ cho dub_plan
- `6e75a29` — stage rewrite 4 phases chunk → polish-loop → timing → serialize; xoá `cue-split.ts` (DP chết); module `pure/zh-split-prompt.ts` (LLM split `[br]`); `STAGE_INPUTS` đủ 5 file
- `49ae51b` — docs architecture module map
- `86a1f1a` — fix theo code-review: **`cue-edit.ts` flag đọc `cpsFlagThreshold`** (trước đọc budget 17 — tái tạo bug "flag vô căn cứ" khi edit cue vùng 17–20), thống nhất measure min-overshoot (`charLen(normalizeText)`), test imports alias `@api/*`, doc count `pure/` 14, comments khớp spec 04

### Acceptance trên project thật `08a61737` (re-run live, output trên disk)

- **25 cues** (11 segments), **0 đè chéo segment** — bug gốc 8 đè → 0; mọi ranh giới cách đủ gap 2 frames.
- **0 flag CPS vô căn cứ**: 3 `CPS_VIOLATION` đều cps thực > 20 (24.7 / 22.1 / 25.5 — structural term-dense đúng lớp lab 04 dự báo); band 17–20 không flag; 4 cue dưới minCueDuration sau clamp không flag (user chốt ở 05); 0 ORDER_REVERSED / OUTSIDE_DURATION / OVERLAPS_NEXT_CUE.
- **Ranh giới cue clause-boundary** — cắt tại punct, không còn "…thất lạc từ lâu | là Ô Nha…"; MANDATE REORDER chạy đúng (literal xáo → "ta gặp lại Ô Nha, huynh đệ thất lạc").
- 0 line overflow trên field `lines` (2×42 respected); `vi.srt` 25 blocks, cue cuối [59.590 → 01:00.000] clamp `videoDuration` đúng.

### Lệch spec có chủ đích (đã ghi trong commit bodies)

1. `applyLlmSplit` sửa cut-before (ticket 08 shipped có bug semantics).
2. `TimingConstraints` bỏ `cps` — budget không còn vai trò ở timing, giữ lại là dead field.
3. Phases chết `prepare|split` → `chunk` (kể cả error phases đọc input thiếu).
4. LLM split khi provider thiếu → mechanical ngay (polish HALT sau với error provider rõ — tránh nhân bản message).
5. Segment rỗng text + không words → stage error `'chunk'` (trước sinh cue rỗng im lặng).
6. Code-review bỏ 2 judgement calls có lý do: data clumps constraints (repo principle "nhân bản > indirection"), LLM split tuần tự (chunk over-cap hiếm: 1/25).

### Ghi chú hand-off

- Output chất lượng LLM có variance: cue 4 "phối hợp vô khích." (cps 22.1, flagged đúng) là cách diễn đạt kỳ — sửa tay ở gate UI (PATCH cue → reset fan-out, flag recompute giờ đúng ngưỡng 20 nhờ `86a1f1a`).

**Iteration 3 — verifier review + line-split fix (2026-12-13)**: reviewer subagent soi 25 cues trên 6 trục. Sạch tuyệt đối: termbase 12/12, timing khớp word timestamps, vi.srt khớp, flags 0 sai/0 thiếu. Findings: **1 P1** ("cả ba họ" → "cả ba người họ" — 他们三位), **2 P2** (thiếu "là" idx-8; "hùng hồn" sai collocation cho 雄浑 — phải "hùng hậu"), **pattern hệ thống**: line breaker cắt giữa compound/tên riêng 9/15 cue hai dòng (greedy min-diff tier 3, "Tên riêng đa token không nhận diện được v1"). Fix `4093ba0`: `splitCueLines` thêm protected terms (gap trong term match → tier cuối), soft punct tier 2.5 (cho phép top-line 2 từ), mono-pair penalty (tier 3.5) + `VI_KNOWN_COMPOUNDS` seed; call sites stage + cue-edit/route truyền terms từ artifact. Golden 9/9 case thật khớp, suite 834 xanh. **Áp lên output thật KHÔNG re-roll LLM** (giữ text đã user duyệt): PATCH 25/25 cues qua gate API (5 text edits + 20 re-split cùng text), vi.srt re-sync tự động. Verify cuối: 0 break trong term, 0 line vi phạm, flag↔cps nhất quán, textFinal khớp, vi.srt 25/25. Gate `awaiting-review` chờ user duyệt.
- Docs key-table constraints (spec 06 nhắc): không tồn tại bảng keys nào trong `docs/` (grep 0 hit) — chỉ module map architecture.md cần update, đã update.

## Comments

**Iteration 2 — quality-first pivot (2026-12-13, sau user duyệt gate lần 1)**: user feedback polish tệ hơn literal do ép budget (4 ví dụ: mất "Trong"/"tình thế"/chủ ngữ, cụt "chiến đấu"→"chiến", cụm vô nghĩa "vô khích"/"khôn cùng") → chấp nhận đọc nhanh hơn. Đã ship trên integration branch: `720a335` (prompt quality-first — đủ ý trước budget mềm, cấm cắt từ chức năng/cụt từ ghép/mất chủ ngữ; attempt 3 trim softened GIỮ theo lab) + `35240f2` (cps budget 17→20, `CHAR_BUDGET_FACTOR` 1.0, tests re-tune). Lab 6 runs DeepSeek thật (report `polish-lab-report-07b-{dev,final,final2}.json`): run 4 (guard thêm) tệ hơn → revert; run 5 lộ failure mode mới (nội dung tràn qua ranh giới chunk) → run 6 thêm rule chunk-integrity, chốt. **Re-run thật trên 08a61737** (row DB đã align cps 20/threshold 20/minDur 0.833 — snapshot cũ 17/—/0.625): 4/4 ví dụ hết — "Trong Tinh Nguyên Cổ Khư," có "Trong"; "phối hợp không sơ hở." (hết vô nghĩa); "ta trùng phùng huynh đệ thất lạc đã lâu là Ô Nha," có chủ ngữ; "Lúc nguy nan, hai huynh đệ sát cánh chiến đấu," đủ từ ghép. Acceptance giữ nguyên: 0 đè, 0 flag sai/thiếu, 0 line overflow, vi.srt 25 blocks. **Trade-off ghi nhận**: flags 3 → 11 (median cps 19.8) — cái giá đúng như user chấp nhận ("đọc nhanh hơn"); flag 20.6–25.8 đọc hơi nhanh nhưng đủ ý, term-dense + cue cuối tiny là structural. Gate lại `awaiting-review`.
