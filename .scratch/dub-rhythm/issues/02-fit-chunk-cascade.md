# 02 — dub_fit chunk cascade + anchor placement

Type: task
Status: resolved
Blocked by: 01

## Mục tiêu

Thay `decideUnitFit` (per-unit, absorb → speed → truncate) bằng cascade per
chunk của creator (`_process_chunk` + truncate từ cuối Step5), placement
anchor-clamp (xem spec.md — adaptation thay gap compression).

## Thuật toán (pure/dub-fit.ts)

1. `chunkifyUnits(units, chunkGap)` — boundary tại gap giữa 2 unit liên tiếp
   ≥ `chunkGap` (default 1.5s).
2. `decideChunkFit({ chunkRealDur, windowSpan, config })` → `{speed, fast}`:
   - tràn ≤ speedTolerance → speed 1.0;
   - speed = chunkRealDur / windowSpan, round grid 0.05, clamp [1.0, maxSpeed];
   - speed > acceptSpeed → fast (flag mềm FAST — creator grade 1).
3. `placeChunkLines(chunk, speed)` → per line `{start, end, truncated}`:
   - `start_i = max(end_i−1, anchor_i)` — anchor = cue.start (line đầu chunk =
     window.start unit đầu);
   - `end_i = start_i + fittedDur_i`; fittedDur = realDur / speed;
   - chunkEnd = window.end unit cuối (+speedTolerance); vẫn tràn → truncate từ
     CUỐI (fade 50ms) + OVER_WINDOW khi cả maxSpeed không đủ (creator Step5).

## Thay đổi

- `DubFitFlag`: bỏ `ABSORBED`, thêm `FAST`; giữ `TRUNCATED`/`OVER_WINDOW`.
- `DubFitReport` per unit: `{unitId, chunkIndex, speed, fast, lines: [{cueId,
  start, end, realDur, fittedDur, truncated}]}` — placed intervals là nguồn
  duck regions (ticket 03).
- `stages/dub-fit.ts`: chunks → decide → process per line (atempo + atrim +
  afade, reuse chain) → mix adelay per line trên base silence (1-pass giữ
  nguyên; `buildFitMixFilter`/`delayMsOf` reuse).
- Xoá `absorbRatio`/`gapFloor` khỏi `FitUnitConfig` — thay `acceptSpeed` +
  `chunkGap`.

## Tests golden (pure/dub-fit)

- fit tự nhiên speed 1.0, anchors natural (start = cue.start).
- tràn ≤ speedTolerance → speed 1.0 (giữ).
- tràn cần 1.15 (< accept) → speed 1.15, không FAST.
- tràn cần > accept → speed round + FAST.
- tràn dù maxSpeed → truncate từ cuối + OVER_WINDOW.
- anchor clamp: line trước tràn qua anchor line sau → line sau start = prevEnd.
- boundary gap ≥ chunkGap → 2 chunk độc lập.

## Answer

Đã implement: `chunkifyUnits` (boundary gap ≥ chunkGap), `fitChunk` cascade 4 nhánh (anchored ≤ accept → sequential ≤ accept → anchored > accept FAST → sequential minimal capped maxSpeed + truncate từ cuối + OVER_WINDOW), `minimalSpeed` lặp hội tụ (×overrun + bump ≥ 1 grid step), `placeLines` anchor clamp `max(prevEnd, anchor)`. Fix quan trọng: `roundSpeed` chia 20 thay nhân 0.05 (float drift 24×0.05 = 1.2000000000000002 làm lệch so accept). Executor: process per line, mix adelay per line, report per unit `{chunkIndex, speed, fast, flags, lines[]}`. Tests pure 24 + stage 9 — xanh. Invariant mới: TRUNCATED ⟹ OVER_WINDOW (truncation chỉ xảy ra ở nhánh maxSpeed).

## Comments — v3 (feedback A/B user: sub–tiếng lệch, background pumping)

`fitChunk` viết lại 2 vòng: v2 least-drift (drift capped accept + contiguous
fit budget) + shift-left repair (trần sớm δ). `gapsDropped` bỏ — không còn
nhánh sequential (phát sớm lệch sub chiều ngược). Tests: 30 pure + 10 stage —
xanh. Đo thật: drift max ±0.3s, mean 0.061s; chunk 1 = 1.15, chunk 2 = 1.2.
