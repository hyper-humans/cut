# 03 — Chốt spec chunking tiếng nguồn (split-first)

Type: grilling
Status: resolved
Blocked by: 01, 02

## Question

Chốt thuật toán chunker chạy trên **timeline tiếng nguồn (zh)** trong step `build_subtitles`, sinh cues đúng granularity ngay từ đầu (không còn DP repair trên bản dịch):

- Ranh giới chunk ưu tiên theo gì (zh punctuation `，。！？、`, word-gap, ngưỡng duration `maxCueDuration` 7s, ngưỡng chars từ cps × duration)?
- Chunk quá dài (> ceiling 84 chars vi tương ứng) split thế nào; quá ngắn (< `minCueDuration`) merge thế nào?
- Chunk → dãy word timestamps ánh xạ thế nào (cho timing word-anchored ở ticket 05)?
- 2-line layout (`maxCharsPerLine` 42) chốt lúc chunk hay lúc serialize?

Input từ research: ticket 01 (VideoLingo) + 02 (chuẩn ngành). Output: spec thuật toán đủ deterministic để implement (ticket 07).

## Answer

Chốt 2026-12-13, grilling + đối chiếu VideoLingo (`main` @ `d2d5a046`, v3.2.0 — chi tiết đối chiếu từng câu trong comment grilling). Nguyên tắc user chốt: **số liệu không do user quyết — implement + golden test trên data thật (`08a61737`) rồi tune**; các con số dưới đây là default khởi điểm, ticket 08/07 validate + tune bằng test.

### Facts đo được trên data thật (project `08a61737`, 11 segments, 173 zh words)

- Tỉ lệ giãn nở zh→vi (literal/zh char): mean **4.38×** (min 3.75, max 5.42) → ceiling 84 vi chars ≈ 18–19 zh chars/cue.
- Word gaps giữa 2 words: **0 gap > 50ms** (words dính liền) → word-gap KHÔNG dùng làm tín hiệu ranh giới.
- Punctuation 29/29 nằm trong `words[].punctuation` (gắn sau word đứng trước) → canonical zh = `concat(words[].text + words[].punctuation)`, rebuild khớp 100% `seg.text`.
- viCps của literal: median 24, max 27.8 → split không sửa được CPS (mật độ speech); CPS là việc condense của polish (ticket 04). Chunker chỉ sửa granularity + ranh giới ngữ nghĩa.
- zh word granularity: median 2 chars/word (p10 = 1) → word là atom đủ mịn, không bao giờ cắt trong word.

### Spec chunker (chạy trên timeline zh, trong step `build_subtitles`)

**Input**: `segment.text`, `segment.words[]` (zh), constraints (`maxCueDuration`, `minCueDuration`, `maxCharsPerLine`, `cps`). **Output**: mảng chunk `{ text, wordRange: [iStart, iEnd], window: {start, end}, charBudgetVi }` — 1 chunk = 1 cue, timing ở ticket 05 dùng `words[iStart].start` → `words[iEnd].end`.

1. **Canonical text**: nối `word.text + word.punctuation` từng word. Chunker cắt trên chuỗi này, giữ bookkeeping word index — mapping chunk → word range **by construction** (không substring matching + SequenceMatcher như VL vì cắt và mapping cùng chỗ). Defensive: rebuild(chunk) phải là substring đúng vị trí của canonical text, lệch → stage failed (giữ hành vi raise của VL `get_sentence_timestamps`). Segment thiếu `words[]` → fallback: chunk theo punct trên text, timing proportional theo ký tự (hành vi hiện có).

2. **Caps** (chunk hợp lệ khi thỏa CẢ hai — Q1' chốt "có"):
   - Duration: `words[iEnd].end − words[iStart].start ≤ maxCueDuration` (7s) — hard từ timestamps; VL không có cap duration ở subtitle stage, thêm vì config đóng băng + timing sẽ clamp y vậy (by-construction thay vì clamp về sau).
   - Chars: `MAX_ZH_CHARS_PER_CUE = 18` (≈ floor(84 / ratio 4.5); ratio 4.5 = mean đo được 4.38 + buffer 3%). Hardcode Phụ lục A, cùng pattern `CHAR_BUDGET_FACTOR`. Đếm trên canonical chars kể cả punctuation (noise chấp nhận được). VL đo budget trên text nguồn (20 tokens) — mình cùng mechanism, số khác vì display target giãn 4.4×; VL không có khái niệm ratio.

3. **Ranh giới cắt — greedy, thứ tự ưu tiên punct mạnh → yếu** (Q3' chốt deterministic):
   - Tier 1: sentence marks `。！？…` — cắt hết (VL `SENTENCE_ENDS`, không có `；`).
   - Tier 2: `，；` (`；` xếp tier 2 — VL để nó trong BREAK_MARKS, không phải sentence end).
   - Tier 3: `、：`.
   - Quét tích lũy words; khi word kế làm vi phạm cap, đóng chunk tại punct gần nhất phía sau (tier nào cũng được, punct thực có trong chunk); không có punct trong tầm → chunk hiện giữ nguyên và gửi LLM split (điểm 4). Không cắt tại word-gap (data: 0 gap).
   - Đúng mẫu chung OpenCreator (research 02: split punctuation nhiều tầng + protect số); khác VL ở chỗ VL cắt comma theo điều kiện ngữ pháp spacy (S+V) — không copy được vì cấm thêm dependency; điều kiện "cắt phải có nghĩa" chuyển vào LLM split (điểm 4) — đúng mechanism tầng `_3_2_split_meaning` của VL dùng sớm hơn.

4. **Chunk over-cap không có punct** (hiếm — punct density ~1/10 chars): **LLM split** theo pattern VL `[br]` 2 phương án → chọn 1 (prompt có theme context), nhưng map về bằng **word indices** (words là atom có sẵn — thay SequenceMatcher của VL). Fail → **mechanical split** tại `BREAK_MARKS = '，、；：。！？!?'` của VL, fallback cắt tại word boundary gần vị trí proportional (không cắt trong word). Protect số/thời gian/abbrev như OpenCreator `protectSpecialNumbers`.

5. **Chunk quá ngắn** (Q4' chốt merge kiểu OpenCreator, khác VL-strict): duration < `minCueDuration` → **merge sang chunk kế** (chunk cuối lùi về trước) khi merged vẫn thỏa caps; punctuation-only chunk luôn merge vào chunk trước (giữ VL rule). Không merge được → giữ nguyên, timing extension best-effort. Lý do không dùng VL-strict (giữ cue ngắn): cap 18 zh chars tạo chunk cuối ngắn thường xuyên + words gap 0 nên extension-end cue giữa segment sẽ đè cue kế (vi phạm anti-đè toàn cục — charting #3).

6. **2-line layout** (Q6): chốt lúc **serialize**, không ở chunker — `splitCueLines` 4 tầng giữ nguyên. Chunker chỉ gặp ceiling 84 gián tiếp qua cap 18. Trùng thiết kế VL (wrap ở `_6_gen_sub`); cue tràn sau polish → 1 dòng dài + flag (cùng tinh thần "giữ nguyên dòng" của VL align).

**Chết**: `cueCount`, `splitCueTexts` (DP), `validateCueMarks`, marks `\n` từ polish prompt — thay toàn bộ bằng chunker này. DP repair trên bản dịch biến mất theo đúng mandate ticket. `line-split.ts` sống sót ở serialize.

**Giao với ticket khác**: 04 (polish) nhận mỗi chunk `charBudgetVi = floor(cps × chunkDur × 0.9)` + zh chunk text làm meaning reference; 05 (timing) nhận wordRange — chống đè toàn cục + extension clamp; 06 giữ nguyên số config (minCueDuration 0.625 không đụng ở đây).
