# 08 — Implement chunker zh split-first + golden test (validate số ticket 03)

Type: task
Status: resolved
Blocked by:

## Question

Implement pure module chunker theo spec ticket 03 (zh canonical → chunks với wordRange + window + charBudgetVi) + unit tests + golden test trên data thật project `08a61737`. **Mục đích chính: validate/tune bằng test các con số default của ticket 03** (`MAX_ZH_CHARS_PER_CUE` 18, hành vi merge chunk ngắn) — nguyên tắc user: số không do user quyết, test quyết.

Phạm vi: CHỈ pure module + tests — KHÔNG wire vào stage `build_subtitles` (việc của ticket 07, chờ 04/05/06). Module là dead code cho tới khi 07 wire.

Output phải báo cáo: số chunk sinh ra trên 11 segments thật, distribution duration/chars, chunk nào merge, có chunk nào vi phạm caps không, và khuyến nghị giữ/tune số 18.

## Answer

Implement xong 2026-12-13. **`MAX_ZH_CHARS_PER_CUE: 18 → 19`** — golden test chứng minh 18 chặn mất 1 cắt comma có nghĩa (seg-006: comma tại cumulative 19 chars; expected vi 19×4.38 = 83 ≤ 84 vẫn an toàn; floor(84/4.38 đo được) = 19). Số cue giữ nguyên 24, flag giảm 2→1, residual expVi > 84 giảm 1→0. Chốt **giữ 19**.

### Đã ship

- `src/api/pipeline/pure/zh-chunk.ts` — pure module (unwired, ticket 07 wire): `chunkZhSegment` (greedy punct + caps kép + pullback punct khi duration-bound), `applyLlmSplit` (word indices, validate → null), `mechanicalSplitChunk` (proportional word-boundary), `mergeShortChunks` (tiny forward, cuối backward, punct-only backward). Exports `MAX_ZH_CHARS_PER_CUE` 19 + `CHAR_BUDGET_FACTOR` 0.9.
- `src/api/__tests__/pipeline/pure/zh-chunk-fixture.test-helper.ts` — fixture golden sinh TỰ ĐỘNG từ data thật (script, không sửa tay): 11 segments + 173 words + literals.
- `src/api/__tests__/pipeline/pure/zh-chunk.test.ts` — 23 tests (unit synthetic + golden data thật), pass; full suite **817 tests, 0 fail**; `bunx tsc --noEmit` sạch.
- GLOSSARY: thêm **Chunk** + **Split-first**.

### Báo cáo số trên data thật (11 segments)

- **24 cues** — per segment: 3/2/2/1/1/3/3/1/2/2/4. Duration chunks 0.39–4.12s (mọi chunk ≤ maxCueDuration 7s ✓); chars 3–20.
- **Merges**: `而另一侧，` (0.68s tiny) merge forward thành `而另一侧，我与乌鸦的情况也好不到哪去，` (19 chars ≤ cap ✓).
- **Vi phạm caps: 0.** Đúng 1 chunk flagged `overCapNoPunct` (seg-010: `原本雄浑至极的气息此刻已然变得紊乱不堪。` — 20 chars, không punct trong tầm) → stage LLM split (hoặc mechanical 10|10). Đúng 1 tiny không merge được (seg-011 `却始终……` 0.39s — 15+5=20 chars > 19) → timing extension last-cue cứu (0.39 → ≥ minCueDuration), ticket 05 nhớ clamp anti-đè toàn cục.
- **Residual polish: 0** — mọi chunk không flag có expected vi (zh × 4.38) ≤ 84.
- Cuts đọc meaning-right: seg-001 `星源古墟之内， | 我与失散许久的好兄弟乌鸦终于重逢， | 却遭到四族数十尊战王的联手镇压。` — không còn kiểu cắt DP `…thất lạc từ lâu | là Ô Nha…`.

### Phát hiện thêm khi test (đã code, chưa có trong spec ticket 03)

- **Pullback punct khi duration-bound**: speech chậm mà duration chạm 7s giữa clause (chars ≤ cap) — kéo cut về punct gần nhất khi cả 2 mảnh ≥ minCueDuration, tránh cắt giữa clause; segment ngắn hết trước 7s giữ nguyên (không fragment).
- `……` trong zh gắn nguyên 2 codepoints U+2026 vào 1 word — isPunctOnly/punct handling xử lý đúng (unit test dedicated).

### Giao tiếp tickets sau

- **04 (polish)**: nhận mỗi chunk `charBudgetVi = floor(cps × dur × 0.9)` (range thật: 5–63 trên data này) + zh chunk text làm meaning reference.
- **05 (timing)**: chunk window = `words[iStart].start → words[iEnd].end`; tiny cuối segment cần extension + anti-đè clamp toàn cục.
- **06**: không đụng — cap 19 là hằng số thuật toán, không config key.
- **07**: wire chunker thay `cueCount`/`splitCueTexts`/`validateCueMarks`; synthesize word cho segment thiếu `words[]` (pattern VL); orchestrate LLM split cho flagged chunks.
