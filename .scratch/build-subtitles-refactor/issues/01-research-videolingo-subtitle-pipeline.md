# 01 — Research: pipeline cắt phụ đề của VideoLingo

Type: research
Status: resolved
Blocked by:

## Question

VideoLingo cắt/timing/fit phụ đề như thế nào, cụ thể đến mức thuật toán? Cần trả lời:

1. **Chunking**: VideoLingo chia timeline tiếng nguồn (zh) thành cue-sized chunks bằng gì — punctuation, word timestamps, ngưỡng duration/chars? Thứ tự ưu tiên ranh giới? Xử lý chunk quá dài/quá ngắn (merge/split thế nào)?
2. **Translate-per-chunk + fit**: mỗi chunk được dịch với budget chars/duration ra sao? Có vòng lặp "dịch lại cho vừa" không — feedback gì, tối đa mấy lần, fallback khi vẫn vượt?
3. **Timing**: cue neo vào mốc thời gian nào (word timestamps hay segment)? Chống đè giữa cues xử lý ra sao?
4. **Prompt pattern**: prompt nào VideoLingo dùng cho bước dịch/subtitle-fit — cấu trúc, ràng buộc truyền vào?

Nguồn: repo GitHub VideoLingo (source code phần subtitle/translate), docs. Output trả lời đủ để ticket 03/04/05 chốt spec mà không phải đọc lại code VideoLingo.

## Answer

Nghiên cứu từ source code VideoLingo `main` @ commit `d2d5a046d9` (2026-11-13, version 3.2.0), đọc trực tiếp các file: `core/_2_asr.py`, `core/_3_1_split_nlp.py`, `core/spacy_utils/*`, `core/_3_2_split_meaning.py`, `core/_4_2_translate.py`, `core/translate_lines.py`, `core/_5_split_sub.py`, `core/_6_gen_sub.py`, `core/_8_1_audio_task.py`, `core/prompts.py`, `core/utils/{ask_gpt,config_utils,subtitle_width}.py`, `core/asr_backend/audio_preprocess.py`, `config.yaml`. Line number dưới đây khớp file tại commit đó.

### 0. Pipeline tổng quan (thứ tự step)

`_2_asr` (word-level timestamps) → `_3_1_split_nlp` (cắt theo punctuation, text-only) → `_3_2_split_meaning` (LLM cắt dòng dài > budget) → `_4_1_summarize` (theme + terms) → `_4_2_translate` (dịch theo block, giữ 1:1 line count) → `_5_split_sub` (fit độ rộng: cắt cả source + translation cùng nhau) → `_6_gen_sub` (neo timing từ word stream, xuất SRT). Dubbing `_8_1` mới merge/pad cue theo duration — subtitles hiển thị thì không.

**Điểm quan trọng nhất**: VideoLingo là split-first đúng nghĩa — timeline tiếng nguồn được cắt thành cue-sized lines TRƯỚC khi dịch; bản dịch không bao giờ bị cắt riêng lẻ bằng thuật toán (không DP-split bản dịch); khi cần cắt thêm sau dịch, LLM được yêu cầu re-align bản dịch theo cắt của source, và nếu không align được thì giữ nguyên dòng (safe fallback).

### 1. Chunking

ASR cho word-level timestamps: `_2_asr.py` + `asr_backend/audio_preprocess.py` `process_transcription()` (L164–227) → `_2_CLEANED_CHUNKS` là DataFrame **1 row = 1 word** với `text/start/end`; word > 30 ký tự bị drop (L186–188). Nếu backend không có word timestamps thì synthesize cả segment thành 1 "word" (L172–183).

Cắt text thành dòng (không đụng timing), 4 tầng trong `_3_1_split_nlp.py` L9–14, ưu tiên ranh giới từ thô đến tinh:

1. **`spacy_utils/split_by_mark.py`** — câu theo sentence boundaries của spaCy (`doc.sents`); `SENTENCE_ENDS = ('.', '!', '?', '。', '！', '？', '…')` (L11). Dòng chỉ toàn punctuation (xảy ra với zh/ja) được nối vào dòng trước (L72–77). Ghép câu bị `-`/`...` ngắt giữa chừng.
2. **`split_by_comma.py`** — cắt tại `,` `，` chỉ khi phrase bên phải có cả subject (dep `nsubj`/`nsubjpass` hoặc pos `PRON`) + verb (`VERB`/`AUX`) (L9–19), và cả 2 bên > 3 từ (L25). Đây là ràng buộc "cắt phải có nghĩa".
3. **`split_by_connector.py`** — cắt tại dependent clause (`dep_ == mark` + head là verb, det/pron của noun), context 5 words.
4. **`split_long_by_root.py`** — dòng > 60 tokens: DP tối ưu số câu, chỉ cắt tại sent_end/VERB/AUX/ROOT, mỗi mảnh ≥ 30 tokens (L22–29); vẫn còn mảnh > 60 thì chia đều `ceil(n/60)` mảnh (L43–61). Dòng rỗng/punctuation-only bị gộp vào dòng trước (L83–89).

Sau đó **`_3_2_split_meaning.py`** đưa mọi dòng về đúng budget: dòng có > `max_split_length` tokens (config.yaml L105: **`max_split_length: 20`**) được LLM cắt thành `num_parts = ceil(tokens/20)` (L126–127). Cơ chế: LLM trả 2 phương án cắt đánh dấu `[br]` → `find_split_positions` map `[br]` về vị trí trong chuỗi gốc bằng `SequenceMatcher` (cảnh báo nếu similarity < 0.9, L34–40) → cắt tại vị trí gốc. LLM fail → `mechanical_split` (L64–75): cắt gần vị trí target `len//parts_left` trong window ±`len//(parts_left*3)`, ưu tiên ký tự `BREAK_MARKS = ',;:，、；：。！？!?'` (L51), fallback cắt tại space; với ngôn ngữ không space thì tuyệt đối không cắt giữa word. Vòng ngoài chạy lại **3 rounds** cho tới khi mọi dòng ≤ budget (L152–153).

**Chunk quá dài** → chia như trên. **Chunk quá ngắn** → không có merge theo độ dài ở giai đoạn subtitle (chỉ merge punctuation-only dòng); merge theo duration chỉ tồn tại ở dubbing (`_8_1_audio_task.py` L103–124): cue < `min_subtitle_duration` (**2.5s**, config.yaml L181) được gộp với cue kế nếu khoảng cách start < 2.5s, hoặc kéo dài end lên 2.5s (trừ cue cuối).

### 2. Translate-per-chunk + fit

**Per-block, không per-cue**: `_4_2_translate.py` `split_chunks_by_chars(chunk_size=600, max_i=10)` (L58) — gom các dòng đã cắt thành block ≤ 600 chars và ≤ 10 dòng. Mỗi block gọi `translate_lines` (core/translate_lines.py):

- Contract **1 dòng nguồn → 1 dòng dịch**: output JSON keyed `"1".."N"`, validator `valid_translate_result` yêu cầu đủ key và mỗi item đủ sub-key; sau đó check `len(lines.split('\n')) == len(result)` (L36–43) — lệch là retry.
- **Retry loop: 3 lần mỗi pass** (`for retry in range(3)`, L34); fail hết thì raise (L44). Feedback khi retry chỉ là cache-buster `prompt + " "*retry` (làm prompt đổi để né cache), **không có prompt feedback mô tả lỗi dài/ngắn** — ràng buộc độ dài không nằm trong prompt mà nằm ở cấu trúc 1:1 + bước fit sau.
- 2 pass: **faithfulness** (`direct`) rồi **expressiveness** (`reflect` + `free`) khi `reflect_translate: true` (config.yaml L108); express pass fail → dùng bản `direct` làm fallback (L78), không chết pipeline.
- Context đưa vào prompt: theme video, terms đã extract, 3 dòng cuối block trước + 2 dòng đầu block sau, "things to note".

**Fit độ dài (subtitles)** — `_5_split_sub.py`: đo bằng **width units** (1/80 hàng subtitle) chứ không phải chars: `subtitle.max_length: 80` (config.yaml L76) = 1 hàng ngang; chữ Hán rộng 2.84 units hàng translation / 2.27 hàng source (`subtitle_width.py` CJK_WIDTHS L14–24) → 80 units ≈ 46 chữ zh trên hàng dịch (cho wrap 2 hàng) ≈ 35 chữ trên hàng source. Hàm `length_check` (L27–38): dòng quá dài nếu `line_width(src, SOURCE) > 80` **hoặc** `line_width(tr, TRANSLATION) / TRANSLATION_ROWS * target_multiplier > 80` với `TRANSLATION_ROWS = 1.65` (L25) và `target_multiplier: 1.0` (config L78). Xử lý (L160–170): tối đa **3 attempt** trên cả file; mỗi dòng vi phạm: cắt source bằng LLM `split_sentence(src, num_parts=2)` (cùng máy móc `_3_2`, có `mechanical_split` fallback), rồi `align_subs` (L53–76) — LLM được hỏi cắt bản dịch thành đúng số phần tương ứng (validator: phải đủ `num_parts` phần non-empty, L40–51); **số phần lệch → giữ nguyên cả dòng, không cắt một bên** (L102–104: "a line is split on both sides or not at all").

**Fit duration (chủ yếu cho dubbing)** — `_4_2_translate.py` L112: sau khi có timing, dòng có `duration > min_trim_duration` (**3.5s**, config L182) mới chạy `check_len_then_trim` (`_8_1_audio_task.py` L18–44): ước lượng thời gian đọc bằng TTS estimator chia `speed_factor.max: 1.4`; nếu vượt duration → LLM trim prompt ("rút gọn mà giữ nghĩa"); LLM từ chối (nội dung nhạy cảm) → fallback thuần deterministic: xoá punctuation (L39–40).

### 3. Timing

Cue neo vào **word timestamps**, recompute ở bước cuối `_6_gen_sub.py` — không carry timing qua các bước cắt:

- `get_sentence_timestamps` (L59–110): nối toàn bộ words ASR thành 1 chuỗi (lowercase, bỏ punctuation, zh bỏ luôn space) kèm map `vị trí ký tự → word index` (L64–71); với mỗi cue line, tìm nó như một substring contiguous trong chuỗi, con trỏ `current_pos` chỉ tiến tới (L73, L94) → timestamp cue = `(start của word đầu, end của word cuối)` (L85–92). Vì các cue là các khoảng word rời nhau nên **chồng cue không thể xảy ra bởi cấu trúc**.
- Dòng chỉ toàn punctuation: fill khoảng trống (start = end của cue trước, end = start của cue kế) (L106–110).
- **Chống hở**: gap 0 < delta < 1s giữa 2 cue liên tiếp bị hút — kéo end của cue trước tới start của cue sau (`align_timestamp` L132–133). Gap ≥ 1s giữ nguyên. Không pad/extend cue cho subtitles hiển thị (chỉ dubbing `_8_1` extend lên 2.5s, `tolerance: 1.5s` cho phép tràn sang cue sau, config L181–183).
- Text matching chịu được việc cắt ở `_3_2`/`_5` vì mọi cue là substring in-order của chuỗi words gốc; không khớp → raise ngay (L105) chứ không guess.
- Trước khi xuất: `clean_translation` strip `。，` + autocorrect; hiển thị thay `，。` bằng space (L138).

### 4. Prompt patterns (nguyên văn từ `core/prompts.py`)

Cấu trúc chung mọi prompt: `## Role` → `## Task` (numbered rules) → context/input trong XML-tag → "## Output in only JSON format and no other text" + JSON template trong ```json``` → dòng cuối: `Note: Start you answer with ```json and end with ```, do not add any other text.` Không dùng system message — 1 user message duy nhất; JSON repair ở `ask_gpt.parse_json_response` chịu cả `<think>` và prose; `ask_gpt` có `valid_def` validator (return `{status, message}`) và retry mạng 5 lần (`ask_gpt.py` L105, L142–146).

**get_split_prompt** (L6–44) — cắt dòng nguồn:

```
## Role
You are a professional Netflix subtitle splitter in **{language}**.

## Task
Split the given subtitle text into **{num_parts}** parts, each less than **{word_limit}** words.

1. Maintain sentence meaning coherence according to Netflix subtitle standards
2. MOST IMPORTANT: Keep parts roughly equal in length (minimum 3 words each)
3. Split at natural points like punctuation marks or conjunctions
4. If provided text is repeated words, simply split at the middle of the repeated words.

## Steps
1. Analyze the sentence structure, complexity, and key splitting challenges
2. Generate two alternative splitting approaches with [br] tags at split positions
3. Compare both approaches highlighting their strengths and weaknesses
4. Choose the best splitting approach

## Given Text
<split_this_sentence>
{sentence}
</split_this_sentence>

## Output in only JSON format and no other text
```json
{{
    "analysis": "Brief description of sentence structure, complexity, and key splitting challenges",
    "split1": "First splitting approach with [br] tags at split positions",
    "split2": "Alternative splitting approach with [br] tags at split positions",
    "assess": "Comparison of both approaches highlighting their strengths and weaknesses",
    "choice": "1 or 2"
}}
```
```

**get_prompt_faithfulness** (L157–202) — pass 1 dịch:

```
## Role
You are a professional Netflix subtitle translator, fluent in both {src_language} and {TARGET_LANGUAGE}, as well as their respective cultures.
Your expertise lies in accurately understanding the semantics and structure of the original {src_language} text and faithfully translating it into {TARGET_LANGUAGE} while preserving the original meaning.

## Task
We have a segment of original {src_language} subtitles that need to be directly translated into {TARGET_LANGUAGE}. ...

1. Translate the original {src_language} subtitles into {TARGET_LANGUAGE} line by line
2. Ensure the translation is faithful to the original, accurately conveying the original meaning
3. Consider the context and professional terminology

{shared_prompt}     # ### Context Information: <previous_content>/<subsequent_content> + ### Content Summary + ### Points to Note

<translation_principles>
1. Faithful to the original: Accurately convey the content and meaning of the original text, without arbitrarily changing, adding, or omitting content.
2. Accurate terminology: Use professional terms correctly and maintain consistency in terminology.
3. Understand the context: Fully comprehend and reflect the background and contextual relationships of the text.
</translation_principles>

## INPUT
<subtitles>
{lines}
</subtitles>

## Output in only JSON format and no other text
```json
{"1": {"origin": "...", "direct": "..."}, "2": {...}, ...}
```
```

JSON template render thật từng dòng nguồn vào `"origin"`, model chỉ điền `"direct"` — khóa cấu trúc đầu ra.

**get_prompt_expressiveness** (L205–263) — pass 2 polish, JSON thêm `"reflect"` + `"free"`; rule đáng chú ý: `4. Do not add comments or explanations in the translation, as the subtitles are for the audience to read` / `5. Do not leave empty lines in the free translation`; steps 2 lớp: `1. Direct Translation Reflection: - Evaluate language fluency - Check if the language style is consistent with the original text - Check the conciseness of the subtitles, point out where the translation is too wordy` rồi `2. {TARGET_LANGUAGE} Free Translation: - Aim for contextual smoothness and naturalness ... - Adapt the language style to match the theme`.

**get_align_prompt** (L268–314) — cắt bản dịch theo cắt của source (thay thế cho việc cắt translation bằng thuật toán):

```
## Role
You are a Netflix subtitle alignment expert fluent in both {src_lang} and {targ_lang}.

## Task
We have {src_lang} and {targ_lang} original subtitles for a Netflix program, as well as a pre-processed split version of {src_lang} subtitles.
Your task is to create the best splitting scheme for the {targ_lang} subtitles based on this information.

1. Analyze the word order and structural correspondence between {src_lang} and {targ_lang} subtitles
2. Split the {targ_lang} subtitles according to the pre-processed {src_lang} split version
3. Never leave empty lines. If it's difficult to split based on meaning, you may appropriately rewrite the sentences that need to be aligned
4. Do not add comments or explanations in the translation, as the subtitles are for the audience to read

## INPUT
<subtitles>
{src_lang} Original: "{src_sub}"
{targ_lang} Original: "{tr_sub}"
Pre-processed {src_lang} Subtitles ([br] indicates split points): {src_part}
</subtitles>

## Output in only JSON format and no other text
```json
{{
    "analysis": "Brief analysis of word order, structure, and semantic correspondence between two subtitles",
    "align": [
        {"src_part_1": "...", "target_part_1": "..."},
        {"src_part_2": "...", "target_part_2": "..."}
    ]
}}
```
```

**get_subtitle_trim_prompt** (L318–355) — rút gọn cho vừa duration: input `Subtitle: "{text}"` + `Duration: {duration} seconds`; rules: "a. Reducing filler words without modifying meaningful content. b. Omitting unnecessary modifiers or pronouns" kèm 4 ví dụ before→after; output `{"analysis", "result"}`.

### Khuyến nghị adopt cho zh→vi (build_subtitles split-first)

1. **Adopt contract 1:1 + validator + fallback deterministic**: cắt cue tiếng nguồn trước, dịch per-line/block với JSON keyed per-line, validator kiểm tra đủ key + đủ số dòng, retry ≤ 3 với cache-buster, fail hẳn thì dùng fallback thuật toán thay vì raise. Bỏ hẳn DP-split bản dịch — nguyên nhân cue đè nhau hiện tại.
2. **Adopt pattern "align" thay vì split translation**: khi bản dịch vượt budget, gửi LLM align prompt (source đã cắt `[br]` + bản dịch) yêu cầu chia bản dịch thành đúng N phần; lệch số phần → giữ nguyên cue cũ (an toàn hơn cắt mù).
3. **Adopt timing neo word timestamps + con trỏ đơn điệu**: recompute timing cuối pipeline bằng substring matching (zh: strip punctuation + space) trên chuỗi words; cue = khoảng word rời nhau ⇒ không bao giờ đè. Gap < 1s hút vào cue trước; chỉ merge/pad theo duration nếu spec yêu cầu (tham khảo ngưỡng 2.5s/3.5s/1.5s của VL cho dubbing).
4. **Budget theo width units thay vì chars**: đo độ rộng per-script (vi ≈ 1.0–1.3/char, zh ≈ 2.3–2.8/char như `subtitle_width.py`); VL dùng 80 units ≈ 35 zh chars (source) / 46 zh chars (translation wrap 2 hàng). Với vi cần tự chốt ngưỡng (Netflix VN ~42 chars/hàng).
5. **Zh chunking precedence cho nguồn tiếng Trung**: sentence mark (`。！？…`) → comma `，` (kèm điều kiện ngữ pháp bên phải có subject+verb, 2 bên > 3 tokens — copy được) → nghĩa (LLM, budget 20 tokens/line, `mechanical_split` tại `，、；：。！？!?` làm fallback). Lưu ý: VL budget theo **số token/từ**, không theo duration — nếu spec mình cần cue theo duration thì thêm pass đo reading speed sau khi có timing.
6. **Prompt shape**: 1 user message duy nhất, Role → Task numbered → XML-tag input → JSON template pre-filled dữ liệu vào các field "dumb" (model chỉ điền phần cần thiết) → yêu cầu bắt đầu bằng ```json```; kèm `<previous_content>` 3 dòng trước + `<subsequent_content>` 2 dòng sau + theme/terms làm context block; 2 pass faithful→express (tách pass giúp retry rẻ và có fallback trung gian).

### Không rõ / khác biệt cần lưu ý

- VL **không** có vòng "dịch lại cho vừa ngắn" ở bước dịch — length-fit thực hiện post-hoc bằng align-split + trim; prompt dịch không nhận feedback về độ dài. Nếu mình muốn "dịch vừa budget ngay lần đầu" thì phải tự thiết kế (thêm max-length vào prompt + feedback loop), VL không có sẵn để copy.
- Retry khi fail validator chỉ thêm spaces vào prompt (cache-buster), không chứa thông điệp lỗi → model không biết mình sai gì; tỷ lệ retry thành công phụ thuộc nhiệt/ngẫu nhiên.
- Anti-overlap của VL là "by construction" (không có bước kiểm tra overlap riêng); nếu pipeline mình cho phép cue từ nguồn khác (subtitle user import) thì vẫn cần check riêng.
- Version `main` hiện tại (3.2.0) dùng Qwen3-ASR mặc định thay whisperX; word timestamps vẫn cùng shape (`words: [{word, start, end}]`).
