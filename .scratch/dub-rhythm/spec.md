# dub-rhythm — port tinh hoa timing dub của hypercreator

## Vấn đề

A/B trên cùng video (`baseline/output_dub.mp4` = creator, project `08a61737` = cut):
bản dịch cut tốt hơn (build_subtitles split-first + polish), nhưng lồng tiếng
creator nhịp điệu tự nhiên hơn. Fit-report cut trên video này: mọi unit speed
1.0, không truncate — pipeline hiện **synth cả đoạn per segment-unit** rồi đặt
adelay tại `window.start`:

1. Không có sync per-câu — cả đoạn đọc liên tục, drift so với nhịp câu gốc.
2. Pause giữa câu do Piper bake sẵn (`sentenceSilence`) — không co giãn được.
3. Không có chống overlap by construction — unit trước tràn đè unit sau.

## Tinh hoa creator được port

(app/steps/dubbing.py — plan_dubbing node 8.x + synthesize_speech node 10)

| Creator | Ý nghĩa | Port vào cut |
|---|---|---|
| TTS per line (TtsTask.lines) | 1 cue = 1 synth — prosody reset, per-line realDur | `DubUnit.lines[]`, manifest per line |
| `cut_off` khi gap ≥ tolerance | chunk = chuỗi câu nói liền nhau | `chunkifyUnits(units, chunkGap)` |
| 1 `speed_factor` per chunk, band min/accept/max 1.0/1.2/1.4 | cả chunk nhanh chậm thống nhất | `decideChunkFit` — 1 speed per chunk |
| `new_sub_times` sequential placement | không overlap by construction | `placeChunkLines` — anchor clamp |

## Adaptation có chủ ý — anchor placement thay gap compression

Creator đặt `cur += gap / speed_factor` (nén gap tỷ lệ speed) vì KHÔNG có
per-line timing thật. Cut CÓ cue timing word-anchored (`subtitles.json` cues,
nguồn `cue-timing.ts`) — dữ liệu tốt hơn nên thay bằng:

```
lineStart_i = max(prevLineEnd_i−1, cue.start_i)
```

- Audio tràn → lines xếp sát nhau (≡ nhánh drop-gaps của creator).
- Đủ thời gian → lines về đúng nhịp gốc (≡ nhánh keep-gaps).

Hai nhánh keep/drop-gaps của `_process_chunk` vì thế tan biến thành kết quả tự
nhiên của placement — cascade còn lại:

1. Tràn ≤ `speedTolerance` (0.2s) → speed 1.0 giữ nguyên (bleed chấp nhận).
2. speed = `chunkRealDur / windowSpan`, round grid 0.05, clamp [1.0, maxSpeed].
3. speed > `acceptSpeed` (1.2) → flag mềm `FAST` (≈ creator grade 1 — warn,
   không halt).
4. Vẫn tràn dù maxSpeed → truncate TỪ CUỐI chunk + fade 50ms + `OVER_WINDOW`
   (creator Step5 truncate từ cuối).

`absorbRatio`/`gapFloor` của dub_fit cũ bị THAY THẾ bởi anchor placement — xoá
khỏi config (`dubFit` mới: `acceptSpeed`, `chunkGap`, `speedTolerance`,
`maxSpeed`). Legacy project rows an toàn: `deepMergeConfig` fill keys mới từ
defaults, keys cũ thừa bỏ qua.

## Out of scope

- Voice provider (Piper giữ — quyết định user; edge/vbee/voxcpm2 là effort khác
  nếu cần).
- Grading est_dur → merge pre-TTS của creator (node 8.2 merge_rows): cut đã có
  merge forward-only `minUnitDur`/`maxMergeGap` ở dub_plan + flag `EST_OVER`;
  cascade sau TTS trên realDur đo thật quyết định còn lại.

## Tickets

- `issues/01-plan-tts-per-line.md` — types + dub_plan lines + dub_tts per line.
- `issues/02-fit-chunk-cascade.md` — pure/dub-fit cascade + anchor placement.
- `issues/03-mux-duck-config.md` — mux_dub duck theo line intervals + config/schema.
- `issues/04-verify-ab.md` — docs + tsc/test + re-run thật + đo A/B.

## Amendment — v3 sau feedback A/B (user nghe dub.mp4 lần 1)

Feedback: (1) sub–tiếng lệch nhau (drift 0.66–0.9s giữa chunk — placement v1
chỉ ràng buộc deadline cuối chunk); (2) background lúc to lúc nhỏ — duck per
line làm pumping ở pause 0.15–0.3s giữa câu.

Sửa:

1. **Least-drift speed** — speed chunk theo 2 ràng buộc phân quyền:
   - DRIFT (sync): mọi cặp (k, j) `cumRealDur(k..j−1) / (anchor_j − anchor_k + δ)`,
     δ = 0.3s — **chỉ đẩy tới acceptSpeed** (v2.2 regression: cue dày gap 0.04s
     cho need 2.5× bất khả thi, đẩy cả chunk 1.4 FAST vô nghĩa).
   - FIT (deadline): `chunkRealDur / (deadline − anchor_0)` — contiguous budget
     (v2.2 dùng suffix per-anchor: 1 line biên slot 0.59s cho need 2.05× — sai).
   - `speed = max(min(ceil(sync), accept), min(ceil(fit), max))`.
2. **Shift-left repair** — tràn deadline sau placement: kéo suffix đuôi sớm vào
   lặng trước nó, trần sớm-so-anchor δ, không overlap, không âm; phần còn lại
   truncate từ cuối. Kết quả project 08a6: chunk 2 về 1.2 (không FAST), chỉ
   câu cuối cắt 0.32s đuôi (video cũng end 60.0s).
3. **Duck per chunk** — `duckRegionsOfReport` gộp placed intervals theo
   chunkIndex thành 1 region/chunk; giữa chunk (gap thật) background full.

Đo sau v3 (project 08a6): drift max ±0.3s (mean |drift| 0.061s — v1 tới 0.9s);
chunk 1 speed 1.15 (sync-driven), chunk 2 speed 1.2 (accept, cắt 0.32s câu cuối).
