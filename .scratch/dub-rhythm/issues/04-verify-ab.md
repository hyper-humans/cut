# 04 — docs + verify A/B

Type: task
Status: pending
Blocked by: 03

## Mục tiêu

Docs khớp behavior mới + verify thật trên project `08a61737` (cùng nguồn với
`baseline/output_dub.mp4`).

## Việc

- Comments ticket refs trong pure/stages dub chain → `dub-rhythm 0X`.
- GLOSSARY "Dub unit" (nếu định nghĩa đụng lines); architecture.md module map
  giữ tên pure/ — chỉ review mô tả.
- `bunx tsc --noEmit` + `bun test` xanh.
- Re-run dub chain thật từ dub_plan (subtitles approved giữ nguyên) trên
  project `08a61737`; nghe A/B `dub.mp4` vs `baseline/output_dub.mp4`.
- Đo: `.scratch/dub-quality/measure-dub.ts` + `measure-pause.ts` trước/sau —
  overlap giữa lines = 0 by construction; pause profile gần baseline hơn.
- Nếu delivery machine-gun giữa lines trong unit (Piper không pause) → cân
  nhắc inter-line pad nhỏ (quyết trên số đo — không config v1).

## Answer (số đo — pending user listen)

- `bunx tsc --noEmit` + `bun test`: 856 pass / 0 fail (gồm live smoke Piper thật per-line).
- GLOSSARY: cập nhật Dub unit (không còn đơn vị synth) + thêm Dub line.
- Re-run thật project 08a61737 (`rerun-dub.ts`): cascade chạy đúng — chunk 0 (u-001..004) speed 1.0 giữ nhịp gốc; chunk 1 (u-005..011, dày) speed 1.05 không truncate, không FAST.
- Đo vocal-fitted pre/post (`measure-ab.ts`): PRE 13 runs (run TB 3.15s, max 6.15s — khối paragraph); POST 30 runs (run TB 1.44s — 1 run/câu, pause TB 0.51s), gap lớn giữa chunk giữ nguyên (7.1s). Backup pre: /tmp/hypercut-dub-rhythm-pre/.
