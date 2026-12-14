# 01 — Research: VideoLingo xử lý punctuation + meaning fidelity

Type: research
Status: resolved

## Question

VideoLingo (https://github.com/Huanshere/VideoLingo) — công cụ dịch phụ đề Netflix-style — đảm bảo tính trung thành của bản dịch thế nào? Trả lời đủ 4 điểm, mỗi điểm kèm file path + trích nguyên văn prompt:

1. **Punctuation trong prompt**: prompt dịch của nó có rule gì về dấu câu — giữ bám câu nguồn, hay cho phép LLM tự chuẩn hóa? Nằm ở file nào?
2. **Enforcement programmatic**: sau LLM call có validation/retry/post-processing nào liên quan punctuation không (regex dấu câu, split theo dấu, sửa dấu bằng code)? Hay tin prompt hoàn toàn?
3. **Prompt principles cho fidelity**: những instruction nào đáng mượn cho mục tiêu verbatim — không thêm đại từ/hình ảnh, không drift nghĩa? (user nghi ngờ trong source có prompt tốt hơn của cut)
4. **Sentence splitting trước dịch**: nó split câu nguồn bằng gì, punctuation đóng vai trò gì trong split — so với thiết kế 1 câu/call của cut thì khác gì?

## Answer

Clone: `/tmp/videolingo-research/repo` (read-only). Pipeline VideoLingo: ASR → `_3_1_split_nlp` (spaCy) → `_3_2_split_meaning` (LLM chỉ đề xuất vị trí cắt, code áp lên chuỗi gốc) → `_4_1_summarize` (theme + termbase) → `_4_2_translate` (block ≤10 dòng/call, 2 pass faithfulness→expressiveness, fallback về faithful) → `_5_split_sub` → `_6_gen_sub`.

**Q1 — Punctuation trong prompt: KHÔNG có rule nào.** Prompt faithfulness (`core/prompts.py:170-188`) chính là prompt trần cut đang dùng (translate.ts dẫn "creator prompts.py" — cùng nguồn): Role + `<translation_principles>` "without arbitrarily changing, adding, or omitting content", không một chữ nào về dấu câu → re-punctuation ngầm tự do. Prompt expressiveness (220-249) cũng không; chỉ có 2 rule hygiene ("Do not add comments or explanations", "Do not leave empty lines"). Prompt duy nhất nhắc punctuation là split prompt (dòng 17) và TTS text cleaner (364-367).

**Q2 — Enforcement programmatic: chỉ structural, không bao giờ punctuation.** `core/translate_lines.py` retry đến khi số dòng output = số dòng input; `valid_translate_result` chỉ check JSON keys; newline trong bản dịch bị flatten (`replace('\n', ' ')`, dòng 51) — trong 1 dòng model thoải mái re-punctuate. Retry cache-bust bằng cách nối spaces vào prompt. Toàn bộ code chạm punctuation SAU dịch đều là phá hủy để hiển thị/dub, không phải fidelity: `_6_gen_sub.py:170-174` strip `。，` đầu/cuối + autocorrect; `_6_gen_sub.py:139-140` và `_5_split_sub.py:34` `re.sub(r'[，。]', ' ', x)` (comment: "shown without them"); `_8_1_audio_task.py:39` strip sạch dấu khi bị refusal. `SequenceMatcher ≥ 0.9` ở `_4_2_translate.py:96` chỉ để re-associate chunk trả về sai thứ tự.

**Q3 — Fidelity principles: không có gì chống thêm đại từ/hình ảnh.** Trim prompt cho dub còn chủ ý XÓA đại từ ("Omitting unnecessary modifiers or pronouns", `prompts.py:320-324`). Đáng mượn: (1) **origin-echo** — JSON per-line `{"origin": line, "direct": ...}` bắt model đọc lại nguồn trước khi dịch (`prompts.py:164-167`); (2) context tags `<previous_content>`/`<subsequent_content>` + theme + terminology per-chunk chỉ inject term có mặt (`generate_shared_prompt`, 128-142; `_4_1_summarize`); (3) tag framing `<translation_style>` "Follow it ... without changing the meaning of the original" (149-153) — khuôn template tốt để thêm constraint; (4) fallback faithful khi polish fail (translate_lines.py:76-79); (5) robust JSON plumbing của `core/utils/ask_gpt.py`.

**Q4 — Split trước dịch: spaCy, punctuation là splitter chính.** 4 pass: `split_by_mark` (SENTENCE_ENDS = `.!?。！？…`), `split_by_comma` (chỉ cắt `,`/`，` nếu phía phải có nsubj+VERB và 2 bên >3 từ), `split_by_connector` (因为/所以/但是…), `split_long_by_root` (DP >60 token). LLM split (`_3_2_split_meaning`) chỉ trả vị trí `[br]`, map ngược về offset của chuỗi gốc bằng SequenceMatcher — LLM không bao giờ cung cấp text. Vietnamese/Arabic/Thai không có spaCy model → `punctuation_nlp()` (blank + sentencizer). So với cut: VL dịch block 10 dòng/~600 ký tự/call, contract duy nhất là số dòng khớp — lỏng hơn cut (1 câu/call), bù bằng context tags chứ không verify.

**Kết luận cho cut:** VideoLingo không giải bài toán fidelity punctuation — nó GIẤU (xóa dấu CJK khi hiển thị, nên sai dấu của LLM vô hình). Không thể copy; prompt của nó = prompt trần cut đang có. Phải tự thêm: (1) source-echo + verify bằng code; (2) rule punctuation trong prompt (tag block kiểu `<translation_style>`); (3) punctuation inventory check + retry + cache-bust spaces; (4) nguyên tắc "LLM propose, code áp lên chuỗi gốc"; (5) giữ literal tách khỏi polish (kiến trúc cut đúng sẵn). Mapping `，→,` 1:1: KHÔNG tồn tại ở VideoLingo — phải tự định nghĩa.

**Addendum (verify first-hand, cùng ngày):** Đã đọc trực tiếp code bước split sentences — và nó quan trọng hơn mức ghi ở Q4 trên:
- `_3_1_split_nlp.py`: chain 4 pass spaCy chạy TRƯỚC translate: split_by_mark → split_by_comma → split_sentences (connector) → split_long_by_root.
- `split_by_mark.py:11` SENTENCE_ENDS = `.!?。！？…`; dòng 72-75: câu punctuation-only được merge dấu vào CUỐI dòng trước (seek(tell−1) ghi đè newline) — dấu câu giữ nguyên vị trí, gắn đuôi từng dòng.
- `split_by_comma.py:36-42`: khi cắt tại `，` thì dấu phẩy bị DROP khỏi text — nó chuyển thành RANH GIỚI DÒNG (punctuation → structure). Điều kiện `is_valid_phrase` (dòng 9-13): phía phải phải có chủ ngữ (nsubj/nsubjpass/PRON) + vị ngữ (VERB/AUX), cả 2 bên >3 từ không đếm punct.
- `_3_2_split_meaning.py`: LLM chỉ trả vị trí `[br]`; `find_split_positions` (18-48) map về offset chuỗi gốc qua SequenceMatcher (cảnh báo similarity <0.9); code tự cắt chuỗi gốc (97-104) — LLM không bao giờ cung cấp text. Fallback `mechanical_split` cắt tại `BREAK_MARKS = ',;:，、；：。！？!?'` gần vị trí cân bằng.
- **Hệ quả cho cut:** trick fidelity thật của VL = biến dấu câu thành CẤU TRÚC trước khi LLM thấy text; translator không bao giờ tự quyết ranh giới câu/mệnh đề. Đúng disease mà case seg-001 của cut mắc phải (segment run-on 8 mệnh đề → LLM tự chia 3 câu + em-dash). Phương án "prompt + gate trên nguyên segment" yếu hơn thiết kế này; phương án cạnh tranh cho ticket 03 là **split-first bằng code** (dấu được code insert lại sau, LLM không emit dấu nào cả) — xem ticket 03.
