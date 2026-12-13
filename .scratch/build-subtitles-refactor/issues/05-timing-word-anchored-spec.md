# 05 — Chốt spec timing word-anchored + chống đè toàn cục

Type: grilling
Status: resolved
Blocked by: 01, 02

## Question

Chốt spec timing theo quyết định charting "word-anchored + chống đè toàn cục" — pin các edge case:

- Start cue = start word nguồn đầu của chunk; end = end word cuối + extension (`extensionMin`/`extensionMax` giữ giá trị config hiện 0.5/2.0?).
- **Clamp toàn cục**: extension bị chốt bởi cue kế **kể cả khác segment** — công thức clamp chính xác (gap 2 frames giữ nguyên?); khi speech segments sát nhau tuyệt đối (prev end == next start) extension thành 0 → cue có dưới `minCueDuration` không, xử lý thế nào (absorb về cue trước?).
- Lead-in: cue bắt đầu trước word start một chút (padding) có chuẩn không?
- ORDER_REVERSED / OUTSIDE_DURATION / OVERLAPS_NEXT_CUE còn tồn tại ở đâu sau construction mới — flags chỉ còn là anomaly thật?

Input từ research 01/02 (cách VideoLingo và chuẩn ngành neo timing). Output: spec deterministic cho ticket 07.

## Answer

Chốt 2026-12-13. User delegate toàn bộ quyết định thuật toán ("tự test và tìm ra công thức để output chất lượng tốt" — nhất quán nguyên tắc ticket 03: số liệu không do user quyết), trừ một chốt trực tiếp: **cue ngắn sau clamp → nhận, không flag**. Công thức được chọn bằng lab đo trên data thật (`timing-lab.ts` cạnh file này, chạy `bun run`, so 3 phương án trên 25 cues = textFinal thật từ polish lab của ticket 04 + word timestamps thật `08a61737`).

### Kết quả lab (căn cứ chọn)

| Phương án | Đè | Flag CPS | Hold sau speech | Ghi chú |
|---|---|---|---|---|
| v1 hiện có (không clamp chéo segment) | **8** | 6 | max 0.5s | bug gốc reproduced trên chính data này |
| **A hold (chọn)** | 0 | 7 | p50 0s, max 0.5s | 0 đảo, hold ≤ extMin |
| B fill-to-next capped extMax | 0 | 7 | max 2.0s | thua: cue "Sát Ý Quy Nhất." linger 3.56s trên scene break 8.47s — sub cũ treo trên scene mới (vi phạm BBC); reading time thêm được vô ích (cps 7.3→4.2, cả hai ≪ 17) |

Facts nền: **9/11 ranh giới segment liền sát tuyệt đối** (gap word-end → word-start kế = 0.000s) — case "sát nhau tuyệt đối" là thường, không hiếm; 2 gap thật còn lại 0.72s và 8.47s; fps 30 (gap 2 frames = 0.0667s), videoDuration 60s với speech cuối 59.98s.

### Spec timing (deterministic — ticket 07 implement)

**Contract hàm**: `assignCueTiming(inputs: Array<{ window: SpeechWindow; chars: number }>, meta: TimingMeta, constraints: TimingConstraints): TimedCue[]` — inputs là danh sách cue **toàn cục** theo thứ tự segments trong `translation.json` (1 chunk = 1 cue = 1 input; `window` = word anchor chunker biết trước — ticket 03; `chars` = charLen textFinal NFC). Fallback segment thiếu `words[]`: chunker sinh window proportional theo ký tự trong segment window (chốt ticket 03) → cùng công thức, không nhánh riêng.

**Công thức per cue i** (uniform, thay 2 nhánh mid/last của v1):

```
start     = window.start                          // word anchor — KHÔNG lead-in
speechEnd = window.end
base      = max(speechEnd + extensionMin, start + minCueDuration)
ceiling   = min(speechEnd + extensionMax, start + maxCueDuration,
                startCueKếToànCục − gap, videoDuration)   // bỏ vế khi không còn cue kế
end       = min(base, ceiling)                    // clamp thắng khi xung đột
gap       = 2 / fps                               // metadata.json
```

- **Clamp toàn cục**: `startCueKếToànCục` tính kể cả khác segment — cue kế là input kế trong danh sách. Thứ tự = thứ tự segments `translation.json`, **không sort** — thứ tự đảo là anomaly, `ORDER_REVERSED` lộ ra (không sửa im lặng).
- Ba behavior từ công thức: speech liền sát → `end = nextStart − gap` (cue out 2 frames trước cue kế in — chuẩn Netflix, hết đè by construction); pause nhỏ (< extensionMin + gap) → fill gần hết pause; pause lớn → hold đúng `extensionMin` rồi tắt — **không linger theo extensionMax** (BBC: không giữ quá ~1.5s sau speech, không kéo sang scene mới — B thua lab vì lý do này).
- Vế `start + maxCueDuration` sống thật: chunk dài 6.5–7s + hold 0.5s vượt 7s → clamp.
- **Số config giữ nguyên** (extensionMin 0.5 / extensionMax 2 / minCueDuration 0.625 / gap 2 frames): lab validate chất lượng tốt với chúng; tune nếu cần thuộc ticket 06, sau golden test của 07.

**Flags — semantics sau construction** (enum 4 giữ nguyên — shape output `subtitles.json` + gate UI đóng băng):

- `CPS_VIOLATION`: per cue trên **duration hiển thị thật** `end − start` (gồm −gap clipping và hold). Nguồn chân lý duy nhất (chốt ticket 04 — không còn flag segment-level đè cả segment). Lab: 7/25 flag, đều mật độ thật (thuật ngữ dày đặc); nhiều hơn 6 estCps của polish lab vì display duration mất 2 frames gap — đúng nguyên tắc "cps hiển thị thật".
- `OVERLAPS_NEXT_CUE`: **defensive assertion** — dưới construction không thể fire (`end ≤ nextStart − gap` luôn); giữ cho bug nội bộ / nguồn timing tương lai (VD import sub ngoài). Chi phí 0.
- `ORDER_REVERSED`: sống — detector word timestamps non-monotonic (ASR garbage làm `ceiling < start`). 0 trên data sạch.
- `OUTSIDE_DURATION`: thu hẹp — `end` đã bị ceiling bởi `videoDuration` nên chỉ còn `start > videoDuration` fire được (ASR hallucination cuối video); giữ cả 2 vế check làm defensive.
- **Vi phạm do clamp không flag** (triết lý giữ nguyên): cue dưới `minCueDuration` sau clamp → nhận, không flag — user chốt trực tiếp. Case thật: cue cuối video `nhưng…` [59.59→60.00] 0.41s (speech kết thúc 0.02s trước hết video, extension bị `videoDuration` chặn).

**Chết / đổi**: start proportional theo ký tự trong segment → chết (word-anchored thay); contract cũ `cueChars[] + 1 window per segment` → danh sách toàn cục; `speechWindow` giữ nguyên (`dub_plan` đang dùng — blast radius sạch).

**Giao ticket khác**: 07 implement `assignCueTiming` v2 + golden test lấy số liệu từ lab này; gate UI không đụng (flag shape không đổi); 06 giữ số config như trên.


## Comments

**Grilling 2026-12-13 (1 round)**: 5 câu đặt ra (công thức end anchor — hold 0.5s vs linger extMax; clamp toàn cục + gap 2 frames; cue dưới min sau clamp; lead-in; số phận 3 flags). User trả lời: **delegate thuật toán** — "tự test và tìm ra công thức để output chất lượng tốt", "cứ làm tốt nhất, tôi không can dự vào thuật toán của bạn, tôi chỉ cần kết quả tốt"; chốt trực tiếp duy nhất: cue ngắn sau clamp → **nhận, không flag**. Công thức chọn bằng `timing-lab.ts` trên data thật (chi tiết trong Answer).
