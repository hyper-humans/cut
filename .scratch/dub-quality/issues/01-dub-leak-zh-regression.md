# 01 — Regression: dub lẫn tiếng zh sau fix "mất tiếng la" — revert passthrough vocal

Type: bug (regression của dub-quality 09)
Status: resolved

## Báo cáo gốc (user, 2026-12-13)

Sau fix "mất tiếng la ở 00:24" (passthrough vocal.wav làm base dub_fit + duck
background theo vùng TTS), bản lồng tiếng trở nên lộn xộn và **còn nghe tiếng
Trung** — không chấp nhận được.

## Root cause

Fix đầu mute base vocal theo `[delayMs, delayMs + fittedDur]` (thời lượng TTS
phát). Nhưng speech window tiếng zh (`window.end` từ word timestamps) dài hơn
TTS thực phát 0.4–0.6s mỗi unit (TTS xong sớm) → khoảng `[TTS end, window end]`
trong MỖI unit lọt qua unmuted — đuôi câu tiếng zh của narrator nghe rõ dưới
nhạc nền đồng thời mở full (duck region cũng dùng fittedDur nên phồng đúng lúc
đó). Thêm nữa, mọi vùng ngoài transcript có tiếng trong vocal stem (pre-roll
0–0.28s trước word anchor đầu = −23 dB; residue giữa 2 segment 15.25–15.75 =
−27 dB) đều passthrough — energy trong stem không phân biệt được tiếng zh bỏ
sót vs tiếng la.

## Fix

1. **Revert passthrough vocal** — base dub_fit về `anullsrc` silence như cũ
   (commit HEAD trước regression): sạch zh **by construction**, không phụ thuộc
   độ chính xác ASR. `pure/dub-fit.ts` giữ lại helper `buildDuckVolumeExpr`
   (mux_dub dùng).
2. **Giữ duck background ở mux_dub** (dub-quality 09): background ép về
   `backgroundVolume` trong vùng speech unit, full 1.0 ngoài vùng — tiếng la ở
   gap nghe qua background stem: peak dub −13.4 dB vs original −8.3 dB (chênh
   5.1 dB; trước fix là −17 dB với static ×0.25). Region duck =
   `[window.start, max(window.end, start + fittedDur)]` — TOÀN BỘ speech window
   (không phải fittedDur), kéo dài theo TTS overshoot.
3. `backgroundVolume` schema thêm `maximum: 1` + `buildDuckVolumeExpr` clamp —
   >1 là boost trong vùng nói (ngược semantics; P2 từ verification).
4. **Phòng hồi quy**: `measure-dub.ts` thêm verdict **ZH-LEAK** — mọi bucket
   0.25s ngoài speech windows + TTS overshoot phải ≤ −45 dB trong
   vocal-fitted (allow-window cho tiếng la truyền qua argv). Loop RED đúng 2
   chỗ leak thật trước fix (0.00–0.25s @ −23.1 dB; 15.25–15.75s @ −26.8 dB),
   GREEN sau.

## Đánh đổi đã chốt

Tiếng la chỉ còn phần background stem (~−5 dB dưới full-mix) — phần vocal stem
của tiếng la bị sacrifice để đảm bảo không bao giờ leak zh. Nếu cần tiếng la
lớn hơn: whitelist event windows explicit qua UI (user duyệt từng event) —
chưa làm, cần quyết design riêng.

## Bài học process

Verification round 1 (cả self-loop lẫn verify subagent) chỉ assert chiều
"GIỮ được tiếng la" (preservation), không assert chiều ngược lại "KHÔNG lọt
gì ngoài ý muốn" (cleanliness) — một fix âm thanh cần đo CẢ HAI phía. ZH-LEAK
là verdict bổ sung thiếu sót đó.
