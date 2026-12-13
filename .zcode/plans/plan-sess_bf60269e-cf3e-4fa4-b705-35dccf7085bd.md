# Port tinh hoa timing của hypercreator vào dub chain của cut (effort `dub-rhythm`)

## Context

So sánh A/B trên cùng video (`baseline/output_dub.mp4` của creator vs project `08a61737` của cut): bản dịch cut tốt hơn nhưng lồng tiếng creator nghe nhịp điệu tự nhiên hơn. Fit-report của cut cho thấy mọi unit fit ở speed 1.0 — pipeline hiện tại **synth cả đoạn (paragraph) per segment-unit** rồi đặt adelay tại `window.start`, nên: (1) không có sync per-câu, (2) pause giữa câu do Piper bake sẵn (sentenceSilence) không thể co giãn, (3) unit trước tràn có thể đè unit sau (không có chống overlap by construction).

Tinh hoa creator sẽ port (giữ Piper — quyết định của user; làm tiếp trên branch hiện tại):

1. **Per-line TTS** — 1 cue = 1 lần synth (creator `_lines_for_unit`/TtsTask.lines).
2. **Chunk theo gap** — các unit nối nhau gap nhỏ = 1 chunk, boundary tại gap ≥ `chunkGap` (creator `cut_off`).
3. **1 speed_factor per chunk** + band min/**accept 1.2**/max 1.4 (creator `_process_chunk` + SpeedFactorConfig).
4. **Sequential per-line placement không overlap by construction** (creator `new_sub_times`).

**Adaptation có chủ ý** (ghi trong spec): creator dùng `cur += gap / speed_factor` vì KHÔNG có per-line timing; cut CÓ cue timing word-anchored (subtitles.json) tốt hơn — nên thay gap-compression bằng **anchor placement**: `lineStart_i = max(prevLineEnd, cue.start_i)`. Khi audio tràn, lines tự xếp sát nhau (≡ drop-gaps của creator); khi đủ thời gian, lines về đúng nhịp gốc (≡ keep-gaps). Hai nhánh keep/drop-gaps của creator vì thế **tan biến thành kết quả tự nhiên** — cascade còn lại: giữ 1.0 khi tràn ≤ `speedTolerance` → speed = đủ mức cần round grid 0.05 → clamp [1.0, maxSpeed], speed > accept → flag mềm `FAST` (≈ creator grade 1) → vẫn tràn dù maxSpeed → truncate **từ cuối chunk** + fade (creator Step5). `absorbRatio`/`gapFloor` bị **thay thế** bởi anchor placement (xoá khỏi config).

## Tickets (`.scratch/dub-rhythm/` — spec.md + issues theo issue-tracker convention)

### 01 — dub_plan per-line + dub_tts per-line
- `src/api/pipeline/types.ts`: `DubUnit` thêm `lines: DubLine[]` (`{cueId, text, window}` — text = `cue.text` NFC, window = cue.start/end, provenance); `DubTtsManifestEntry` thêm `lineIndex`/`cueId`, file `u-001-1-<hash8>.wav`.
- `src/api/pipeline/pure/dub-plan.ts`: build `lines` từ cues của unit (đã có `cues` param + `cueIds`); `text` unit giữ (join lines); estDur/EST_OVER giữ nguyên cấp unit.
- `src/api/pipeline/pure/dub-tts.ts`: `unitWavFileName` → `lineWavFileName(unitId, lineIndex, ...)`; `PIPER_SYNTH_PARAMS` giữ.
- `src/api/pipeline/stages/dub-tts.ts`: loop nested per line — synth + retry MAX_ATTEMPTS 3 per line + normalize ffmpeg per line (reuse chain hiện có); cue text rỗng/sau clean → silence wav 0.1s (pattern creator `_write_silence_wav`); contract manifest: đủ mọi line của mọi unit.
- Tests: `__tests__/pipeline/pure/dub-plan.test.ts`, `pure/dub-tts.test.ts`, `stages/dub-plan.test.ts`, `stages/dub-tts.test.ts`, `stages/dub-chain.test.ts`.

### 02 — dub_fit chunk cascade + anchor placement
- `src/api/pipeline/pure/dub-fit.ts`: 
  - `chunkifyUnits(units, chunkGap)` — boundary tại gap ≥ `chunkGap` (default 1.5s).
  - `decideChunkFit({lines realDur tổng, windowSpan, config})` → `{speed, fast, truncated}` — cascade nêu trên (grid 0.05, band accept/max, giữ 1.0 khi tràn ≤ `speedTolerance`).
  - `placeChunkLines(chunk, speed)` — anchor clamp, trả start/end per line + truncate từ cuối khi vẫn tràn (fade 50ms line bị cắt).
  - `DubFitFlag`: bỏ `ABSORBED`, thêm `FAST`; giữ `TRUNCATED`/`OVER_WINDOW`.
  - `buildFitMixFilter`/`buildDuckVolumeExpr`/`delayMsOf` giữ nguyên (mix giờ N inputs = số line).
- `src/api/pipeline/stages/dub-fit.ts`: đọc manifest per line → chunks → decide → process per line (atempo + atrim + afade — reuse `processUnit`) → mix adelay per line trên base silence (giữ golden 1-pass).
- `DubFitReport` mới: per unit `{unitId, chunkIndex, speed, fast, lines: [{cueId, start, end, realDur, fittedDur, truncated}]}` — `lines[].start/end` placed là nguồn duck regions.
- Tests: pure/dub-fit golden cases (fit tự nhiên; tràn ≤ tolerance; speed 1.15 < accept; speed > accept flag FAST; tràn dù maxSpeed → truncate từ cuối + OVER_WINDOW; anchor clamp prevEnd; boundary gap lớn).

### 03 — mux_dub duck theo line intervals + config/schema
- `src/api/pipeline/stages/mux-dub.ts`: `backgroundDuckExprOf` đọc regions từ fit-report `lines[].start/end` (report là nguồn vùng duy nhất — comment dub-quality 09 cập nhật); HALT khi report thiếu/thiếu unit.
- Config (`src/api/config/global-config.ts`, `src/db/schema.ts`): `dubFit` = `{acceptSpeed: 1.2, chunkGap: 1.5, speedTolerance: 0.2, maxSpeed: 1.4}`; bỏ `absorbRatio`/`gapFloor`. Legacy project rows an toàn — `deepMergeConfig` fill new keys từ defaults, keys cũ thừa bị bỏ qua. Web types mirror (nếu fit-report được web consume — check `src/web/projects/` trong lúc làm).

### 04 — docs + verify A/B
- Update comments ticket refs; GLOSSARY "Dub unit" nếu cần; architecture.md module map (pure/ names không đổi).
- **Verify**: `bunx tsc --noEmit` + `bun test` xanh; re-run dub chain thật trên project `08a61737` (từ dub_plan trở xuống — subtitles giữ nguyên); nghe A/B `dub.mp4` vs `baseline/output_dub.mp4`; đo bằng `.scratch/dub-quality/measure-dub.ts` + `measure-pause.ts` trước/sau (speech overlap giữa units = 0 by construction, pause profile gần baseline hơn).

## Rủi ro đã xét
- Per-line Piper liên tục có thể machine-gun delivery trong unit → anchor placement tự trả pause gốc giữa cues; đo lại bằng measure-pause.ts, nếu thiếu pause thêm inter-line pad nhỏ (quyết trên số đo, không config v1).
- Số synth call tăng (≈25 vs 11 trên video này) — Piper in-process, chấp nhận.
- Không đụng voice provider (Piper giữ) — chất giọng giữ nguyên; effort này chỉ timing/rhythm.