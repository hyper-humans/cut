# 05 — Implement split-first translate + re-run 833893c4

Type: task
Status: resolved

## Question

Không phải decision — ticket thực thi theo chỉ đạo user sau khi 02/03/04 resolve:

1. Pure module split ZH (pieces + marks, rejoin + mapping 1:1) + tests — đặt theo `docs/architecture.md`
2. Rework `translate.ts`: prompt pieces + origin-echo + parse gate (count/echo/zero-mark) + rejoin — giữ schema translation.json, 1 call/segment
3. Update tests translate stage + chạy full suite
4. Re-run translate cho project `833893c4` (kéo invalidate downstream theo chain hiện có)
5. Verify bằng bộ kiểm định punctuation — mục tiêu 124/124 sequence khớp, 0 mark lạ; đối chiếu bằng mắt seg-001 ("Sát Ý Quy Nhất"), seg-028/090/082 (meaning drift)

## Answer

Done (2026-12-14):

1. **Pure module** `src/api/pipeline/pure/zh-clause-split.ts` — splitZhClauses (pieces không dấu + marks, run dấu liên tiếp gộp 1 boundary, leading-mark → null), mapMarkRun + joinLiteralPieces (mapping 1:1 ticket 02, spacing kiểu Việt), normalizePieceLiteral, findForbiddenMark. Tests: `__tests__/pipeline/pure/zh-clause-split.test.ts` (19/19).
2. **translate.ts rework** — split-first: pieces qua prompt (origin-echo + output_rules "NO punctuation"), `makePiecesParser` gate (đúng số pieces / echo NFC chính xác / literal zero-mark / không rỗng), code rejoin `joinLiteralPieces` trước khi ghi — schema translation.json không đổi (ADR 0003 intact).
3. **Tests** — translate.test.ts rewrite (gate: sai số/echo sai/mark lạ → attempt hỏng; rejoin multi-clause; retry recovery) + full suite **919 pass / 0 fail**, `bunx tsc --noEmit` sạch.
4. **Re-run** `833893c4` qua `POST /stages/translate/run` — translate done, build_subtitles done, HALT đúng chỗ subs gate `awaiting-review` (dub chain chờ duyệt gate trên UI).
5. **Verify**: bộ kiểm định punctuation — **124/124 segment sequence dấu khớp 1:1, 0 mark lạ**; 343 marks tổng khớp inventory. Đối chiếu nghĩa: seg-028 "nàng" đã mất (→ "ta"), seg-090 "như vũ bão" đã mất, seg-082 `炽烈` → "rực cháy" (đúng nghĩa, bỏ "Thiên Sí"); ASR error vẫn literal đúng policy (seg-031 "kinh nghiệm trắng bệch", seg-065 "Tinh Tổ").

Quan sát để quyết sau (ngoài scope đã chốt): literal piece-đầu có xu hướng viết thường (LLM thấy clause chứ không thấy đầu câu) — có thể code capitalize ký tự đầu literal khi ghép nếu muốn; textFinal/vi.srt vẫn được polish chỉnh chữ theo budget (Q1 out of scope — dấu trong vi.srt thuộc lớp hiển thị).
