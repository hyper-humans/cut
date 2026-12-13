# 03 — mux_dub duck theo line intervals + config/schema

Type: task
Status: resolved
Blocked by: 02

## Mục tiêu

Duck regions của mux_dub chuyển từ unit windows (plan + fittedDur) sang placed
line intervals của fit-report — vùng nói thật trên timeline sau cascade.

## Thay đổi

- `stages/mux-dub.ts` `backgroundDuckExprOf`: regions = fit-report
  `lines[].start/end` (report là nguồn vùng duy nhất — bỏ dependency plan
  windows; comment dub-quality 09 cập nhật). HALT khi report thiếu unit/line.
- Config `dubFit` mới (global-config.ts + db/schema.ts): `{acceptSpeed: 1.2,
  chunkGap: 1.5, speedTolerance: 0.2, maxSpeed: 1.4}` — bỏ `absorbRatio`/
  `gapFloor`. Legacy rows: deepMergeConfig fill keys mới từ defaults, keys cũ
  bỏ qua — verify bằng test resolve từ row cũ.
- Web types mirror fit-report nếu được consume (`src/web/projects/` — check).

## Tests

- `stages/mux-dub.test.ts` — duck expr từ line intervals (chồng line → clip 1
  đã có ở buildDuckVolumeExpr).
- `config/global-config.test.ts` — resolve legacy row cũ (absorbRatio/gapFloor)
  → defaults keys mới.

## Answer

Đã implement: `backgroundDuckExprOf` đọc regions từ fit-report `lines[].start/end` (bỏ dependency plan — report là nguồn duy nhất); report rỗng → static volume (hợp lệ), không đọc được → HALT. Config `dubFit` mới `{chunkGap 1.5, speedTolerance 0.2, acceptSpeed 1.2, maxSpeed 1.4}` ở global-config + db/schema; legacy keys (absorbRatio/gapFloor) ride-along qua deepMergeConfig, consumers bỏ qua (test riêng). Note: ffmpeg in warning "Invalid value NaN for volume" lúc init eval (t chưa xác định) — vô hại, pre-existing, filter apply đúng (đo: trong vùng ×0.25 = −12 dB chính xác).

## Comments — duck gộp per chunk (feedback: background lúc to lúc nhỏ)

`duckRegionsOfReport` (pure, test riêng): gộp placed intervals theo chunkIndex
→ 1 region/chunk — pause 0.15–0.3s giữa câu trong chunk không còn làm background
pumping; gap thật giữa chunk mở full. mux_dub chỉ gọi helper.
