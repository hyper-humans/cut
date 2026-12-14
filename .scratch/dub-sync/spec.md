# dub-sync — sửa dub lệch sub + dub bị nuốt (b7f26f1f)

## Báo cáo gốc (user, 2026-12-14)

Output nhánh dub chưa đạt: "Một số chỗ dub không khớp với sub, dub bị nuốt."

## Đo (feedback loop — .scratch/dub-sync/audit-dub-sync.ts)

Project b7f26f1f (10.6 phút, 390 cue khi đo — sau đó user re-run build_subtitles
punct-faithful còn 376):

| Metric | Trước fix |
|---|---|
| Line drift > 0.3s (contract dub-rhythm 02 δ) | 146/390 (37%), max +2.51s |
| Speech thật bắt đầu trễ > 0.3s (tính lead silence) | 194/390 |
| Speech bắt đầu SAU khi cue đã tắt | 46/390 |
| TTS không vừa window kể cả speed 1.2 | 134/390 (34%) |
| Line giọng yếu hơn background trong dub.mp4 (SNR < 0dB) | 14 (60 line < 3dB) |

Đã loại trừ: TTS nuốt chữ/clause (390 wav đủ từ), truncate (0), vi.srt lệch
subtitles.json (0), duck lệch vùng (đúng placed intervals), mất gain
mono→stereo (amix không giảm), lệch stream offset (0s).

## Root cause

1. **TTS Piper chậm hơn nhịp gốc**: realDur/window median 1.20x, p90 1.69x +
   ~0.39s head/tail silence mỗi line (21.8% tổng audio TTS là im lặng —
   sentenceSilence chỉ giữa câu; biên là hành vi model).
2. **acceptSpeed cap 1.2** là by design (dub-rhythm 02: "chấp nhận lines xếp
   hàng") → contract δ=0.3s cần ~1.66x — không bao giờ đạt, KHÔNG có flag báo
   (fit-report trơn 0 flags dù drift +2.5s — blind spot).
3. **Chunk khổng lồ**: chunkifyUnits chỉ cắt tại gap ≥ 1.5s; video này đúng 1
   gap → 382 line liền 609s, drift snowball cả video.
4. **Giọng bị đè ở vùng SFX lớn**: balance đo nhầm vocal-fitted (TTS thường
   nhỏ hơn vocal gốc 4–5 dB → gain +, background to lên sai chiều) + duck 0.5
   chưa đủ chỗ SFX −9 dB RMS.

## Fix (đã ship)

1. **dub_tts trim silence biên** (`trimWavEdgeSilence` pure + wiring): −45 dBFS,
   giữ 30ms đầu + 40ms đuôi + fade 5ms biên cắt. realDur 698→608s (−13%).
   Cache key thêm `DUB_TRIM_CACHE_KEY` vào dubHash8 → WAV cũ tự vô hiệu.
2. **dub_fit tái cắt chunk** (`splitAndFitChunk`): fitChunk ra maxDrift > δ trên
   chunk > 1 unit → tách tại biên unit bắt đầu sóng drift / sau đỉnh drift,
   deadline trái floor tại anchor unit phải (zero overlap by construction).
   Đổi giá: giọng theo tốc độ tự nhiên hơn (speed biến thiên 1.05–1.2 thay vì
   đồng nhất 1.2).
3. **Flag DRIFT** trong fit-report cho line vẫn trễ > δ sau mọi repair —
   residual phải hiện thay vì im lặng.
4. **mux_dub balance đúng chiều**: đo vocal.wav GỐC thay vì vocal-fitted
   (giữ tỉ lệ separation). b7f26f1f: gain −3.08 dB (trước +1.32 sai chiều).
5. **backgroundVolume 0.5 → 0.35** (global default + bump row project cũ qua
   .scratch/dub-sync/bump-duck.ts): duck sâu ~9dB vùng nói, SNR min −4.1 →
   +3.4 dB (mô phỏng), 0 line bị đè hoàn toàn.

## Kết quả sau fix (re-run thật b7f26f1f, sub mới 376 cue)

| Metric | Sau fix |
|---|---|
| Drift > 0.3s | 1/376 (cue-043 +0.49s — unit dày đặc không tách được, ĐÃ flag DRIFT) |
| Speech trễ > 0.3s | 2/376 |
| Speech sau khi cue tắt | 0 |
| Speed per chunk | 1.05–1.2 (trước 1.2 đồng nhất) |
| Line bị background đè (SNR < 0dB) | 0 |

## Đánh đổi đã chốt

- Giữ acceptSpeed 1.2 (lựa chọn user) — residual drift trong unit dày đặc
  (wall-to-wall, không gap tách được) được flag DRIFT thay vì đẩy FAST.
- Chunk có deadline floor tại anchor chunk kế → 1 line bị truncate đuôi 0.25s
  (fade 50ms) thay vì tràn đè audio chunk sau (TRUNCATED flag có sẵn).
- Duck sâu hơn làm SFX vùng nói nhỏ đi ~3dB so với trước — gap ngoài vùng nói
  vẫn full 1.0.

## Out of scope

- Nâng acceptSpeed (1.3/1.4) — cấu hình project, user thử khi cần.
- Cue text ngắn hơn cho vùng dày (build_subtitles budget) — effort khác.
- Voice nhanh hơn Piper — quyết định voice là của user.
