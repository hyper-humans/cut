# 04 — Chốt design polish loop (iterate-until-fit) + flag semantics

Type: grilling
Status: resolved
Blocked by: 01, 02

## Question

Chốt design phase polish trong step `build_subtitles` theo quyết định charting "LLM iterate-until-fit + cps 17→20":

- **Call granularity**: 1 call/segment (batch chunks, JSON array) hay 1 call/chunk? Đánh giá cost/latency với ~11–60 segments/project.
- **Vòng lặp**: nội dung feedback khi vượt budget (bản cũ + số chars dư + yêu cầu rút), max attempts (đề xuất 3), fallback khi vẫn vượt (nhận bản ngắn nhất + flag gì?).
- **Prompt mandate**: trau chuốt literal theo theme + terms + stylePrompt, có mandate reorder câu (robust với literal xáo word order), KHÔNG còn cần marks `\n` cắt cue (chunking sinh ranh giới sẵn). Prompt cấu trúc thế nào?
- **Flag semantics**: tách `CPS_VIOLATION` mức segment (bỏ) khỏi per-cue reading speed (giữ); enum `CUE_FLAGS` là một phần output contract — giữ 4 flags hiện hay mở rộng?
- **Fast-path**: segment ngắn ("Chết tiệt!") có skip LLM không?

*(Ghi chú charting update: cps 17→20 trong tiêu đề gốc đã rời ticket này — research 02 chứng minh Netflix VN TTSG adult = 17 CPS; phần cps chốt ở ticket 06, phần iterate-until-fit giữ nguyên ở đây.)*

## Answer

Grilling 2 rounds + **lab verify 5 runs trên data thật** (fixture golden 08a61737: 11 segments → 25 chunks, provider DeepSeek `deepseek-chat` thật) — user ủy quyền "tự test và verify cho tới khi prompt đủ tốt" (Q6). Design đã hội tụ; số liệu ở dưới.

### Chốt quyết định

1. **Call granularity (Q1): 1 segment = 1 call, batch TẤT CẢ chunks** — prompt trình nguyên văn segment chia sẵn thành chunk đánh số kèm budget riêng; output JSON `{"chunks": [...]}` đúng số phần tử, đúng thứ tự. Hợp precedent translate (1 segment = 1 call); LLM thấy trọn câu → mandate reorder có nghĩa, thuật ngữ nhất quán giữa chunks; số call giữ mặt bằng hiện tại. Per-chunk call bị loại: mất ngữ cảnh câu — đúng cơ chế phân mảnh sinh bug "…thất lạc từ lâu | là Ô Nha…".

2. **Vòng lặp (Q2/Q5): tối đa 3 attempt fit, feedback số đo, re-call cả segment**:
   - Attempt 1: prompt tươi. Attempt 2: retry trên thân bài đầy đủ + feedback từng chunk (đã đạt ✓ giữ nguyên/chỉnh tối thiểu; vượt ✗ kèm số đo `x/y ký tự — cắt bớt ít nhất x−y`). Attempt 3 (cuối): **trim-style** — không lặp mandate dài, chỉ liệt kê chunk vượt + kỹ thuật rút (bỏ từ đệm/intensifier → nén cụm từ → giữ thuật ngữ) + ví dụ before→after (pattern `get_subtitle_trim_prompt` VideoLingo) + **đích rút âm ~3 ký tự dưới budget** (trừ sai số đếm của model).
   - Budget GIỮ NGUYÊN qua các attempt — bỏ `RETRY_BUDGET_FACTOR` ×0.9 (thông tin số dư là đủ).
   - Tách bạch với shape-retry của `callLlmJson` (giữ 2 mạng/call cho transport + JSON shape; `parsePolishChunks` throw sai shape → retry trong call).
   - **Fallback refinement** (chốt lại so với charting "nhận bản ngắn nhất"): per chunk chọn bản **fit đầu tiên theo thứ tự attempt**; không attempt nào fit → bản **ít vượt nhất** (min overshoot), không phải bản ngắn nhất. Lý do đo được ở lab run 1: "ngắn nhất" thường là bản xóa nhiều ý nhất (chọn 31 chars mất "phía bên kia" thay vì 45 chars gần khít) — mất ý không flag nào báo, còn overshoot có timing cps đánh dấu. Không cắt từ bằng code (nguyên tắc giữ nguyên).
   - Hết attempt vẫn vượt: **không flag từ polish** — chuyển timing, cps thật quyết (mục 3).

3. **Flag semantics (Q3): polish KHÔNG tự gắn flag; enum giữ nguyên 4 flags** (`CPS_VIOLATION | OVERLAPS_NEXT_CUE | ORDER_REVERSED | OUTSIDE_DURATION`). Bỏ hẳn khái niệm flag segment-level (nguồn của "flag vô căn cứ" — merge polish-flag vào mọi cue của segment ở `build-subtitles.ts:377`). Nguồn chân lý duy nhất: `assignCueTiming` tính cps trên **duration hiển thị thật** (word-anchored + extension clamp) → `cps > 17` mới ra `CPS_VIOLATION` per-cue. Cue tràn budget nhưng cps ≤ 17 trên duration thật là cue đọc kịp thật sự — không anomaly. Refinement của charting "vẫn vượt → nhận bản ngắn nhất + flag": flag đó chính là cái timing tự tính nếu thật sự vượt.

4. **Fast-path (Q4): KHÔNG** — mọi segment đều qua polish batch call (giữ quyết translate-quality 05: literal calque không đi thẳng lên màn hình). Cost chunk ngắn không đáng kể (chạy song song).

5. **Prompt mandate (Q6) — cấu trúc chốt sau 5 lab runs** (`pure/polish-prompt.ts`, unwired — 07 wire):
   - Giữ: SYSTEM_PROMPT persona expressiveness; Theme; stylePrompt; Hán Việt Policy; termbase hits BẮT BUỘC.
   - Thêm **MANDATE REORDER**: literal là dịch máy có thể SAI thứ tự từ; nguyên văn zh là nguồn nghĩa duy nhất — viết lại tự nhiên, không bám thứ tự literal. Lab chứng minh hiệu quả: seg-001 literal xáo "…huynh đệ tốt đã thất lạc từ lâu là Ô Nha cuối cùng cũng trùng phùng" → polish "Tinh Nguyên Cổ Khư, ta gặp lại huynh đệ Ô Nha thất lạc, …" (đọc trôi, đúng nghĩa).
   - **BỎ marks `\n`** + param `maxCueChars` — chunking là chủ ranh giới cue.
   - **Sửa bias chống-compression** (root cause "write-to-fit thường xuyên vượt"): `getFreeTranslationRules` thêm opts `dropCompressionBias` — bỏ rule 3 ("prefer longer over compression") cho polish; rule 1–2 (line isolation, không bịa) giữ. Thay bằng CHAR BUDGET rule đặt CUỐI prompt (recency) + carve-out mandate expressiveness #3 ("trong giới hạn budget").
   - Output shape nghiêm: object `{chunks}`, đúng số phần tử, mỗi phần tử non-empty string, NFC; lệch → throw (shape retry).

### Số liệu lab (5 runs, chung fixture + provider thật)

| Run | Thay đổi chính | Fit attempt cuối | estCps > 17 |
|---|---|---|---|
| 1 | prompt v1 (feedback nhẹ, fallback ngắn nhất) | 11/25 | 11 |
| 2 | + fallback ít-vượt-nhất, + carve-out bias | 11/25 | 10 |
| 3 | + attempt cuối trim-style | 14/25 | 6 |
| 4 | + trim kèm zh + terms (sửa phá thuật ngữ "Chiến Giáp") | 13/25 | 8 |
| 5 | + đích rút âm ~3 ký tự | **14/25** | **6** |

- **"Fit" là theo polish budget (cps × dur × 0.9)** — chặt hơn contract thật. Acceptance thật = cps trên duration hiển thị: run 5 còn **6/25 chunk estCps > 17** (chưa tính extension — timing ticket 05 sẽ tha thêm cue cuối segment).
- **Miss còn lại phân loại rõ**: (a) *structural* — budget nhỏ hơn cả thuật ngữ bắt buộc (vd seg-007[2] `Nhục Thân Vô Hà, Bán Bộ Tinh Chủ,` = 33 chars là 2 term kinh điển vs budget 21; seg-001[1] "Tinh Nguyên Cổ Khư," = 19 vs 16) — không prompt nào sửa được, flag là THẬT; (b) *lazy* 1–2 chunk/run dư 1–5 ký tự, đa số cps-protected (estCps ≤ 17 → không flag), biến thiên run ±2 chunk (model counting variance).
- **Quality**: thuật ngữ nguyên vẹn 100% toàn bộ final texts (run 4+); reorder đúng qua mọi run; không còn câu vô nghĩa như run 1 ("hợp sức vô khích").
- **Cost**: ~37–47K tokens/project 11 segments (24–30 calls gồm retries), hoàn toàn trong tầm thường cho DeepSeek; latency do concurrency 4 xử.

### Định hướng cho ticket 07 (wire)

- Phase order mới: **chunk → polish-loop → timing → serialize**; polish-loop orchestrate đúng vòng 3 attempt trên (module đã cung cấp đủ builder + parser).
- Guard vi > ceiling 84 (2×maxCharsPerLine — vỡ maxLines 2): lab max thấy 53, không xảy ra thực tế; stage nên assert + stage error rõ ràng (LLM anomaly) thay vì im lặng sinh cue 3 dòng.
- Re-run cả step như hiện tại; không per-call cache.

Assets: [polish-prompt.ts](../../../src/api/pipeline/pure/polish-prompt.ts) (module chốt), [polish-prompt-lab.ts](../../../.scratch/build-subtitles-refactor/polish-prompt-lab.ts) + [polish-lab-report.json](../../../.scratch/build-subtitles-refactor/polish-lab-report.json) (lab + report run 5).

## Comments

**Post-ship feedback 2026-12-13 (user duyệt output thật trên gate UI)**: chất lượng polish TỆ hơn literal do ép budget — 4 ví dụ cụ thể: mất "Trong" (Tinh Nguyên Cổ Khư), mất "tình thế" (Nguy cấp), cụt "chiến đấu" → "chiến", cụm vô nghĩa "vô khích"/"khôn cùng" thay "vô cùng ăn ý". User chốt: **chấp nhận giọng đọc nhanh hơn, quality > fit; cắt câu giữ nguyên (chuẩn)**. Pivot design: prompt quality-first (cấm cắt từ chức năng/chỉ định, cấm cụt từ ghép, cấm mất chủ ngữ — budget là giới hạn mềm), `CHAR_BUDGET_FACTOR` 0.9 → 1.0, budget cps default 17 → 20 (flag threshold giữ 20 → fit ⟺ đọc kịp SDH), attempt 3 trim softened hoặc bỏ (lab quyết). Implement + kết quả lab/re-run thật ở comment ticket 07.
