# 02 — Research: các pipeline open-source khác + chuẩn ngành về cue segmentation

Type: research
Status: resolved
Blocked by:

## Question

Ngoài VideoLingo, các project/chuẩn khác làm subtitle segmentation & fit ra sao? Cần khảo sát:

1. **OpenCreator** (open-source video subtitle/dub pipeline) — cách cắt cue, timing, translate-fit nếu có.
2. **pyVideoTrans / SubtitleEdit / các tool dùng whisper timestamps** — thuật toán split theo punctuation + duration phổ biến (mẫu chung nào lặp lại?).
3. **Chuẩn ngành**: Netflix Timed Text Style Guide (Vietnamese — cps 20, 42 chars/line, 2 dòng, min/max duration), BBC subtitle guidelines — quy tắc split mệnh đề, reading speed, extension quy tắc.
4. **Research học thuật**: Gerber-Morón & Szarkowska 2018 về syntactic breaks (đã reference trong code hiện tại — xác nhận lại khuyến nghị), bất kỳ paper nào về CP.S fit bằng LLM rewrite.

Cần trả lời: mẫu kiến trúc chung đáng adopting cho zh→vi, những con số chuẩn (cps, chars, duration), và cách người ta neo timing vào word timestamps. Đủ chi tiết để ticket 03/04/05 chốt spec.

## Answer

Research date: 2026-12-13. Nguồn chính: docs chính thức (Netflix Partner Help, BBC), source code đọc trực tiếp trên GitHub (OpenCreator, pyVideoTrans), paper open-access.

### 1. Con số chuẩn (có nguồn)

**Netflix Timed Text Style Guide — Vietnamese** (https://partnerhelp.netflixstudios.com/hc/en-us/articles/220447048-Vietnamese-Timed-Text-Style-Guide):
- 42 characters per line; maximum 2 lines; ưu tiên 1 line khi có thể, line break dạng "bottom-heavy pyramid".
- Reading speed: adult **17 CPS**, children **13 CPS**; SDH (SDH = subtitle for deaf and hard of hearing): adult **20 CPS**, children 17 CPS.
- **Sửa lại citation hiện tại trong code**: con số "cps 20" chỉ đúng cho SDH adult; guide Vietnamese thường (non-SDH) là **17 CPS**. Cần chốt rõ policy: nếu sub không phải SDH thì target 17 CPS.
- Không có min/max duration trong language guide — nằm ở general requirements (bên dưới). Guide có thêm: ellipsis là 1 ký tự U+2026, KHÔNG dùng ellipsis khi câu nối tiếp qua 2 subtitle liên tục; dual-speaker dùng "- " một speaker mỗi line; số 1–10 viết chữ, >10 viết số; decimal dùng dấu phẩy (2,5), nghìn dùng dấu chấm (1.000).

**Netflix Timed Text Style Guide: General Requirements** (https://partnerhelp.netflixstudios.com/hc/en-us/articles/215758617-Timed-Text-Style-Guide-General-Requirements):
- Minimum duration: **5/6 giây / subtitle event** (~0.83 s; ví dụ 20 frames @ 24 fps).
- Maximum duration: **7 giây / subtitle event**.
- Lưu ý: phần timing/frame gap đã được tách khỏi general guide (changelog 2020-07-24) sang article "Subtitle Timing Guidelines" riêng (URL partnerhelp trả 404 khi fetch trực tiếp — chỉ có duration ở trên là xác minh được từ nguồn chính).

**BBC Subtitle Guidelines** (https://www.bbc.co.uk/accessibility/forproducts/guides/subtitles):
- Reading speed: **160–180 WPM ≈ 0.33–0.375 s/word**; minimum on-screen ~0.3 s/word (1.2 s cho sub 4 từ).
- Gap giữa 2 subtitle: **≥ 1 giây, preferably 1.5 giây** (gap ngắn trông giật).
- Timing: cue xuất hiện trùng speech onset (không trước quá 1.5 s), biến mất xấp xỉ speech end (không giữ quá 1.5 s sau khi nói xong); **không bao giờ xuất hiện muộn hơn 2 s** sau khi từ được nói; sub phải còn hiển thị khi môi còn chuyển động; không kéo sang scene mới / reaction shot không speech.
- Shot change: start đúng frame đầu, end đúng frame cuối; tránh straddle cut; sub vượt qua shot thì cho timing dài hơn.
- Split mệnh đề: segment "at natural linguistic breaks such that each subtitle forms an integrated linguistic unit" — **clause boundary ưu tiên, major phrase boundary chấp nhận được, random segmentation không được phép**. Line break: ưu tiên tại punctuation; không break article+noun, preposition+phrase, conjunction+clause, pronoun+verb, các phần của complex verb; break sau verb chấp nhận được; **linguistic considerations > geometric considerations**.

**Gerber-Morón & Szarkowska 2018** ("Line breaks in subtitling: an eye tracking study on viewer preferences", JEMR, open access https://pmc.ncbi.nlm.nih.gov/articles/PMC7733619):
- Khuyến nghị cốt lõi xác nhận: viewer thích **syntactically segmented** sub — 86% / 90% chọn split kiểu câu+câu trong 2 experiment; người dùng quyết theo syntax/semantics chứ không theo shape (pyramid vs rectangle).
- Không được tách qua line: article+noun, adjective+noun, tên riêng (first+last name), auxiliary+lexical verb, "to"+infinitive, preposition+phrase, conjunction+clause, pronoun+verb.
- Tách auxiliary khỏi main verb **ít nghiêm trọng hơn** việc tách 2 clause/câu; khi syntax và shape xung đột thì **syntax thắng**.
- Hạn chế: study dùng static screenshot, không phải sub động.

**Research về LLM fit CPS / segmentation**:
- Google: "Long-Form Speech Translation through Segmentation with Finite-State Decoding Constraints on LLMs" (https://research.google/pubs/long-form-speech-translation-through-segmentation-with-finite-state-decoding-constraints-on-large-language-models / https://openreview.net/forum?id=57ymQy71Nc1) — dùng LLM để split ASR transcript thành segment translatable độc lập, decode có constraint (finite-state) nên không cần tự tin output format.
- SaT / wtpsplit (https://arxiv.org/html/2406.16678v1, toolkit https://github.com/segment-any-text/wtpsplit) — sentence segmentation universal, 85 ngôn ngữ (có vi), là baseline cho punctuation-less segmentation.
- IWSLT 2024 (RACAI): "Multi-Model System for Effective Subtitling Compression" (https://aclanthology.org/2024.iwslt-1.9.pdf) — compress text sub để hạ CPS giữ nguyên nghĩa.
- ACM 2025: "AI-Driven Cross-Cultural Adaptation for Overseas Micro-Drama Subtitle Translation" (https://dl.acm.org/doi/10.1145/3806262.3806319) — LLM rewrite subtitle micro-drama (zh) với constraint **RS ≤ 17 CPS** ghi rõ trong prompt/validate.

### 2. Pipeline open-source — cách cắt cue & translate-fit

**OpenCreator (krillinai/OpenCreator, Go)** — https://github.com/krillinai/OpenCreator. Đây là pipeline closest to split-first của ta. Đọc source trực tiếp:
- **Split-first trên timeline nguồn** (`runtime/krillinai/pkg/util/subtitle.go`, hàm `SplitTextSentences`): cắt theo sentence-end punctuation (`. ! ? 。！？；\n`) trước; nếu 1 câu vẫn quá dài (effective chars ≥ maxChars) thì cắt tiếp ở **mọi punctuation kể cả dấu phẩy**; trước khi cắt protect các pattern số/thời gian/domain/abbrev (Mr., 3.14, 12,353, 10:30, .com) bằng placeholder; sau đó **merge fragment quá ngắn** (min 20 effective chars, không vượt maxChars); quote đứng một mình được ghép vào segment trước.
- **Neo timing vào word timestamps** (`internal/service/timestamps.go` + `subtitle_timing.go`, 2 tầng):
  1. `pairedAudioTiming`: build "expected text" = nối toàn bộ câu của các cue; align danh sách word (start/end mỗi word từ whisper/whisperX) lên expected text → mỗi cue được start/end tính **tại đúng rune-position span** của nó (`subtitlePositionTime(spans, position)`) — khi split 1 block thành nhiều cue, timing nội suy theo số ký tự, biên cue rơi đúng word timestamp.
  2. Fallback `TimestampGenerator` (`BaseLanguageMatcher`): ghép toàn bộ word text (bỏ punctuation/space), tìm câu như substring, map char-index → word.Start / word.End; constraint **monotonic: startTime ≥ lastEndTime (không overlap)**; nếu end ≤ start thì kéo dài tối thiểu **1 s**; match thất bại thì fuzzy match.
- **Translate-fit** (`paired_translation.go`, `paired_translation_length_repair.go`, `translation_shortening.go`):
  - Target limit 1 dòng = config `MaxSentenceLength`, default **60 graphemes** (chấp nhận 65) — OpenCreator nhắm short-video nên 60/line, không dùng 42×2.
  - LLM dịch dạng **paired (source+target cùng 1 call, batch 12)**; nếu target vượt limit → **length repair loop**: LLM bị bắt phải trả ≥ 2 segment, validate: source và target giữ nguyên verbatim + đúng thứ tự, biên cắt đúng grapheme cluster, **không để subject lơ lửng** (`subtitleBoundarySplitsSubject`: không cắt giữa "I/you/he…" và verb, và tương tự với 我/你/他… sau dấu phẩy); sai thì retry; fallback cuối cùng là split cơ học theo grapheme; **không bao giờ insert line-break để giả vờ đã chia ngắn** — line còn thừa thì warn khi export (`subtitle_export_length.go`).
  - **CPS budget cho dịch**: `subtitleReadingLimit(durationMS) = duration_ms × 14` (14 CPS, comment ghi "conservative Chinese subtitle budget"); cue vượt budget mới gọi LLM shorten, prompt nhận `cue_id/source_text/current_target_text/duration_ms` và phải giữ critical tokens.

**pyVideoTrans (jianchang512/pyvideotrans, Python)** — https://github.com/jianchang512/pyvideotrans (đọc source `videotrans/recognition/_base.py`, `configure/constants.py`, `task/_stage_subtitle.py`):
- VAD (silero) chia chunk: `max_speech_duration_s` default 5 s (docs: secondary ASR dùng 1–2 s; FAQ khuyên 6–10 s max / 3000–4000 ms min để lực kéo duration), `min_silence_duration_ms` 140. Chunk ghi audio được **pad thêm silence 200 ms đầu/cuối** trước khi đưa vào ASR.
- Punctuation chia **3 tầng**: `PUNC_FLAGS_END` (câu chấm hết: `. 。? ?! !`), `PUNC_FLAGS_HALF` (mềm: `, ，- 、: ：`), `PUNC_FLAGS` (full list). Line cap: **CJK 20 ký tự (`cjk_len`), ngôn ngữ khác 60 (`other_len`)**; wrap tại word boundary (`simple_wrap`).
- Post-fix (`_post_fix`): bỏ dòng chỉ toàn ký hiệu; **fix overlap bằng clamp: prev.end = next.start**; bỏ end < start; merge dòng 0-duration vào dòng trước; optional xóa punctuation cuối.
- Translate 1:1: số lượng/timestamps sub dịch **trùng khớp tuyệt đối** với sub nguồn, dòng rỗng vẫn giữ để giữ timeline.

**Các tool khác** (tổng hợp từ docs/README chính thức):
- **Subtitle Edit** (https://subtitleedit.github.io/subtitleedit/features/main-window.html): tool "Long Lines Split" + auto-br; cấu hình phổ biến trong cộng đồng: single line max 42, unbreak sub < 43 ký tự, merge/split check CPS.
- **alass** (https://github.com/kaegi/alass, Rust): không phải segmentation — sync timing: offset/stretch/**split points** bằng dynamic programming trên time discretized 10 ms, có split penalty; 2h30 film chạy ~300 ms không split. ffsubsync tương tự (VAD features). Hữu ích nếu sau này cần repair drift, không cần cho split-first.
- **subgen** (https://github.com/mcclouds/subgen): lấy nguyên segment timestamps của whisper → SRT; **ignore VAD của whisper.cpp vì nó phá timing**; chỉ adjust audio offset. Không split/fit gì thêm.

### 3. Mẫu kiến trúc chung lặp lại giữa các tool

Mọi pipeline nghiêm túc (OpenCreator, pyVideoTrans, whisperX, stable-ts) đều hội tụ về cùng một shape — chính là split-first:

1. **ASR word-level trước, cắt cue sau**: whisper/whisperX trả word timestamps (whisperX: VAD → batched whisper KHÔNG timestamps → **forced alignment wav2vec2**, dynamic programming phoneme alignment; https://github.com/m-bain/whisperX). Lưu ý whisperX: word chứa ký tự ngoài dictionary alignment model sẽ không có timing.
2. **Split theo punctuation nhiều tầng**: cắt câu-end trước, rồi cắt soft punctuation (phẩy) nếu vẫn quá dài; protect số/thời gian/abbrev; **merge fragment ngắn** để đạt min duration/min chars; cap ký tự mỗi line.
3. **Neo timing bằng char-position mapping**: cue start/end = thời điểm của word nằm tại vị trí ký tự đầu/cuối cue trong chuỗi transcript; khi thiếu word timestamps thì nội suy **proportional theo số ký tự**; constraint **monotonic không-overlap** (prev.end = next.start); min duration fallback (OpenCreator 1 s; pyVideoTrans merge vào dòng trước).
4. **Pad silence nhỏ ở biên chunk** (~200 ms, pyVideoTrans `cut_audio`) để ASR không mất từ đầu/cuối chunk.
5. **Fit sau khi dịch, không fit trước**: dịch paired (source+target), rồi repair loop — LLM re-split hoặc LLM shorten dưới CPS budget → split cơ học → report những dòng còn lỗi; không bao giờ wrap line để "hạ" CPS.

### 4. Khuyến nghị adopt cho zh→vi

- **Xác nhận hướng split-first** là mainstream: cắt timeline nguồn thành cue chunks (sentence-end punctuation → soft punctuation khi vượt cap) TRƯỚC khi dịch; word timestamps neo timing; translation chỉ đổ text vào cue. Giống OpenCreator 1:1.
- **Số chuẩn đề xuất cho vi**: 42 chars/line × 2 line, **CPS target 17** (adult non-SDH; SDH thì 20 — cần quyết định và sửa citation "cps 20" hiện tại trong code), min duration **5/6 s**, max **7 s**, gap ≥ 1 s (prefer 1.5 s), ±1.5 s in/out quanh speech, không muộn quá 2 s.
- **CPS budget khi dịch sang vi**: dùng 17 CPS làm hard budget (Netflix) hoặc 14–15 như OpenCreator làm conservative; budget tính trên **duration của cue nguồn** — chính là điều split-first cho phép biết trước.
- **Split algorithm adopt**: punctuation 2 tầng (END/HALF như pyVideoTrans) + protect số/abbrev (như OpenCreator `protectSpecialNumbers`) + merge-short + monotonic clamp `prev.end = next.start` + min-duration fallback. Với zh nguồn: char-index mapping trên chuỗi word text không cần space — hoạt động tốt (OpenCreator dùng đúng cách này cho zh/ja/th).
- **Validate biên cắt theo Gerber-Morón**: không cắt giữa pronoun+verb, auxiliary+verb, preposition+phrase, conjunction+clause — list của OpenCreator (subject lơ lửng EN/zh) cần mở rộng cho vi (tôi/bạn/anh ấy + verb; aux ĐÃ/ĐANG/SẼ + verb).
- **LLM fit loop**: paired translation + length repair (bắt buộc giữ source verbatim, ≥ 2 segment) + shortening dưới CPS budget, fail thì split cơ học theo grapheme, cuối cùng report thay vì wrap — cấu trúc của OpenCreator đáng adopt gần như nguyên vẹn cho ticket 04/05.
- **Không cần adopt**: alass/ffsubsync (sync tool, chỉ hữu ích nếu sau này nhận sub ngoài); subgen (không có split logic).

### Điểm không rõ / cần lưu ý

- Netflix "Subtitle Timing Guidelines" article riêng trả 404 khi fetch (chỉ thấy qua Scribd mirror) — các con số lead-in/lead-out frame-accurate của Netflix chưa xác minh trực tiếp từ nguồn chính; các giá trị ±1.5 s / 2 s ở trên là của BBC (đã fetch trực tiếp).
- Netflix General Requirements ghi min duration **5/6 giây** (20 frames @ 24 fps) — nhiều bản tóm tắt trên mạng vẫn ghi "5/8 s" là cũ; cần dùng 5/6.
- OpenCreator default 60 chars/line nhắm short-video; con số này KHÔNG phải chuẩn broadcast — với pipeline của ta nên giữ 42×2 Netflix.
