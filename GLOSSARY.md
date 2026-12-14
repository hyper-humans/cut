# Hypers Video

Web app cá nhân để quản lý và xem video do người dùng tự upload qua server tự host.

## Language

**Project**:
Một dự án xử lý video do người dùng tạo bằng cách upload một video làm input. Mỗi Project có folder riêng trên disk (**project dir**) chứa video input và các file kết quả xử lý về sau. Project là đơn vị trung tâm của luồng làm việc chính của app.
_Avoid_: workspace (khi nói folder riêng của project — gọi là "project dir"; không có khái niệm nào tên workspace)

**File**:
Một video (hoặc file thường) do người dùng upload qua module files — thư viện file chung để xem lại. File **độc lập với Project**: video input của một Project không phải là File — File sống trong thư viện chung, Project sống trong project dir riêng; hai kho tách biệt, mỗi bên có storage layout riêng.
_Avoid_: Asset, media, upload (khi nói về thực thể đã lưu trữ — "upload" chỉ dùng cho hành động)

**Thumbnail**:
Ảnh xem trước của File hoặc Project. Thumbnail của File luôn tự sinh từ nội dung File đó lúc upload (không phải ảnh người dùng tải lên riêng); File không sinh được thumbnail thì không có — không thay bằng ảnh khác. Thumbnail của Project có thể do người dùng cung cấp lúc tạo; không cung cấp thì tự sinh từ video input; cả hai không có thì Project không có thumbnail — không thay bằng ảnh khác.
_Avoid_: cover, poster (khi nói ảnh xem trước tự sinh lúc upload)

### Pipeline (translation + dubbing)

**Stage**:
Một bước biến đổi trong pipeline: đọc **Artifact** đầu vào, sinh artifact đầu ra. Đủ input artifact là chạy được, không đợi stage khác. Stage không biến đổi gì thì không phải stage — serialization/export không tạo stage.
_Avoid_: step, node (khi nói bước biến đổi)

**Artifact**:
File kết quả bất biến giữa các **Stage**, sống trong project dir. Outputs còn trên disk là điều kiện integrity cho `done` (state machine v2 — pipeline-run-controls 02).

**Segment**:
Câu trọn vẹn cắt từ transcript — đơn vị cho Translate và cho **Dub unit**. 1 Segment → 1..n **Cue**.
_Avoid_: sentence (khi nói đơn vị đã chuẩn hóa), câu ASR thô (provider sentences chưa chuẩn hóa)

**Chunk**:
Đoạn tiếng nguồn cắt từ **Segment** theo punctuation + caps (duration, số ký tự) trong **Split-first** — tiền đề của **Cue**: 1 chunk = 1 cue, được trau chuốt thành text hiển thị của cue đó. Chunk sống trên timeline tiếng nguồn, có sẵn word timestamps nên timing biết trước trước cả khi có text đích.
_Avoid_: cue tiếng nguồn (chunk chưa phải cue — chưa có text đích), mảnh

**Split-first**:
Paradigm của **Build subtitles** (theo VideoLingo/OpenCreator): cắt timeline tiếng nguồn thành **Chunk** cue-sized TRƯỚC khi trau chuốt — ranh giới cue sinh từ punctuation + word timestamps tiếng nguồn, bản dịch chỉ đổ vào khung có sẵn. Không bao giờ cắt bản dịch bằng thuật toán — ranh giới cue sai là sai từ chunk, sửa ở chunk.

**Cue**:
Mảnh hiển thị subtitle: một **Chunk** đã được trau chuốt thành text hiển thị — 1 chunk = 1 cue, mang segmentId về **Segment** cha. Timing neo word timestamps của chunk, khớp audio nguồn đang phát, không bao giờ đè cue kế kể cả khác segment. Cue không bao giờ là input của TTS.
_Avoid_: dòng subtitle (1 cue có thể 2 dòng)

**Termbase**:
Danh sách thuật ngữ mà Translate bắt buộc dùng, sống trong một file terms.json duy nhất: 1 entry = 1 khái niệm `{word, vi}` — word là nguyên văn trong nguồn, vi là bản dịch bắt buộc dùng khi word xuất hiện. Extract terms sinh danh sách ban đầu; người dùng sửa bất cứ lúc nào (thêm/bớt/sửa dịch) — lưu xong các bước sau tự chạy lại với danh sách mới. File không phân biệt draft/approved; việc có dừng chờ duyệt là việc của **Review gate**.
_Avoid_: glossary, dictionary, candidate list (đã hợp nhất vào terms.json), terms-candidates

**Theme**:
Tóm tắt hai câu về nội dung video, do extract_terms rút trích từ transcript; được inject vào prompt Translate và Polish để mọi **Segment** được dịch trong cùng bối cảnh thể loại — register (xưng hô, giọng văn) thống nhất toàn video. Là **Artifact** sống trong project dir, input của Translate và Build subtitles.
_Avoid_: summary, content summary (khi nói artifact pipeline — dùng Theme)

**Review gate**:
Điểm dừng chờ user duyệt giữa hai **Stage** — approve thì stage sau mới đủ điều kiện chạy. v1 có 2 gate: termbase gate (trước Translate) và subs gate (trước fan-out). Mỗi gate có flag review trong **Project config** chốt lúc tạo project: bật (mặc định) pipeline dừng chờ duyệt; tắt pipeline tự duyệt (gate approved ngay khi stage giữ gate xong) — nội dung vẫn xem/sửa được sau, sửa xong các bước sau tự chạy lại.
_Avoid_: checkpoint (khi nói điểm dừng duyệt)

**Quality gate**:
Kiểm tra tự động của **Stage**: pre-flight đầu pipeline + non-empty output = halt; vi phạm chất lượng mềm (CPS, timing sanity, fit) = flag trong report, không dừng pipeline.

**Error log**:
Bản ghi lần thất bại gần nhất của một **Stage**: file `errors/<stageId>.json` trong project dir, chứa stage, phase, message, detail, thời điểm fail. Xoá khi re-run bắt đầu hoặc khi re-run thành công — không giữ history; stage `done` chỉ khi đủ artifacts.
_Avoid_: log history, audit log

**Dataflow**:
Cách pipeline chạy: stage đủ input **Artifact** là chạy, nhánh độc lập chạy song song. Không có khái niệm "product" — config chỉ chọn output mong muốn.

**Re-run**:
Con đường DUY NHẤT chạy lại một phần pipeline (state machine v2 — pipeline-run-controls 02; cơ chế **Re-entry** theo cache key đã bỏ). Re-run luôn chạy thật: reset EAGER toàn bộ downstream bắc cầu về `pending`, xoá artifacts + error logs của chúng, gate trong subtree về `null`, publish 1 event `reset`. Đổi input/config KHÔNG tự chạy lại gì.

**Run**:
Một lần pipeline xử lý một **Project** từ trạng thái artifact hiện tại: các **Stage** chạy theo **Dataflow** cho đến khi không còn stage nào chạy được hoặc một stage `failed` dừng nhánh của nó. Trạng thái stage thuộc thời điểm hiện tại — run không tạo history, re-run ghi đè in-place (xem **Re-run**). Một Project có tối đa một run active tại một thời điểm.
_Avoid_: job, task, session (khi nói pipeline chạy)

**Subtitle-first**:
Nguyên tắc: một bộ **Cue** duy nhất là timeline + text cho mọi output — file .srt và phụ đề **Burn-in** của cả bản sub lẫn bản dub; giọng **Dub unit** bị fit vào window có sẵn, không re-time phụ đề theo giọng dub. Sub và dub giống nhau đến từng text, từng timing.

**Burn-in**:
Cách phụ đề xuất hiện trong output video: **Cue** được render thẳng vào khung hình lúc Mux — cả bản sub lẫn bản dub đều burn-in; file mp4 không có soft track (file vi.srt chỉ là sidecar).
_Avoid_: hardsub, hardcode (khi nói phụ đề trong pipeline — dùng burn-in)

**Backdrop blur**:
Hiệu ứng nền mờ phía sau chữ **Cue** lúc **Burn-in**: vùng video nằm sau khung chữ được làm mờ — khối ôm sát text, đổi size theo số dòng của từng cue, chỉ hiện khi cue đang hiển thị (hết cue nền trở lại nét); chữ vẫn render nét đè lên trên. Mức mờ (sigma) là một trường của style burn-in trong **Global config**; 0 = tắt. Không nhầm với blur cạnh chữ (làm mềm viền glyph — trường style khác).
_Avoid_: background blur, box blur chữ (khi nói hiệu ứng này — dùng backdrop blur)

**Dub unit**:
Nhóm lines giọng đọc trên cùng speech window: 1 **Segment** làm cơ sở, gộp unit quá ngắn với neighbor. Không còn là đơn vị synth từ dub-rhythm — **Dub line** là.
_Avoid_: dub segment

**Dub line**:
Đơn vị TTS đọc (dub-rhythm): 1 **Cue** = 1 lần synth — text = cue text, timing cue = anchor placement của dub_fit (line phát tại max(line trước kết thúc, cue.start)). Nhịp nghỉ giữa câu theo timing gốc khi còn vừa; tràn → chunk xếp sát nhau.
_Avoid_: line phụ đề (line render ≤2 dòng của cue — khác)

**CPS (characters per second)**:
Tốc độ đọc phụ đề đo theo ký tự trên mỗi giây hiển thị; Netflix vi quy định tối đa 17 CPS (adult), 13 CPS (children). Là constraint trung tâm của **Time budget** — vi phạm còn lại sau polish được flag trong **Cue**, không dừng pipeline.

**Time budget**:
Window thời gian hiển thị/đọc của một **Cue**, neo word timestamps của **Chunk** nguồn (start word đầu, end word cuối cộng extension trong giới hạn config) — **textFinal** được viết để vừa window này thay vì align text vào audio.

**literal / textFinal**:
Hai lớp text của một **Segment**: literal là bản dịch trung thực tuyệt đối với câu nguồn — dấu câu 1:1 theo bản gốc, không tự thêm đại từ/hình ảnh, không diễn giải lại (output Translate — checkpoint/re-run; xem để đánh giá trong review panel của step Translate nhưng không bao giờ lên phụ đề/lồng tiếng); textFinal là bản trau chuốt theo style + condensation (output Build subtitles) — thứ được hiển thị và đọc.

**Write-to-fit**:
Cách sinh **textFinal**: timing neo word timestamps của **Chunk** (word-anchored — không suy timing theo tỷ lệ ký tự khi có words), LLM được cho char budget (CPS × **Time budget** của chunk) và viết text vừa budget. Không align text dịch vào audio.
_Avoid_: forced alignment (khi nói timing cue)

**Iterate-until-fit**:
Vòng lặp trau chuốt của stage Build subtitles trong **Split-first**: LLM viết lại cho tự nhiên + đủ ý theo từng **Chunk** — budget ký tự là đích mềm (quality-first: cấm đốt ý để vừa chữ); dòng vượt budget được gọi lại với feedback số đo (bản trước + số dư), tối đa một số attempt nhỏ; vẫn không vừa thì nhận bản sát budget nhất — phần dư còn lại do **CPS** thật trên timing đánh dấu trong **Cue**, không phải lỗi riêng của pass trau chuốt.
_Avoid_: write-to-fit một lần (khi nói vòng trau chuốt mới), retry cắt từ bằng code, ép fit bằng cách cắt từ chức năng/cụt từ ghép (pivot 07b cấm)

**Global config**:
Cấu hình system-wide của pipeline: thresholds/ngưỡng thuật toán, model/tool defaults, secrets (API keys), styling burn-in, danh sách ngôn ngữ nguồn/đích + giọng đọc khả dụng. Gồm 3 section providers: `llmProviders` (entries LLM + defaultName/defaultModel), `asrProviders` (entries ASR + defaultName — mỗi `kind` 1 **ASR adapter** code riêng), `voices` (danh sách **Voice entry** + defaultVoice). Ticket 05 (pipeline-run-controls): global config chỉ là **default template** — lúc tạo **Project**, config được materialize đầy đủ từ global defaults lên project row; đổi global sau đó KHÔNG ảnh hưởng project nào đã tồn tại (chỉ project mới nhận defaults mới). Riêng secrets (API keys) là credentials toàn cục — không materialize, resolve lúc **Stage** chạy. Env chỉ chứa infra deploy — params pipeline không nằm env. Row jsonb shape cũ (entry `model` string, `transcribe.model/apiKey`, `tts.defaultVoice`) tự normalize về shape mới lúc đọc — không migration.
_Avoid_: env config, hardcode (khi nói nguồn params pipeline); config sweep (đã xoá — không còn evaluate toàn project khi đổi global)

**Project config**:
Cấu hình riêng mỗi **Project**, đổi theo video/nguồn: sourceLanguage/targetLanguage, providerName/modelName, asrProviderName, voice, stylePrompt, output checkboxes, volumes + toàn bộ section pipeline (demux/separate/transcribe/extractTerms/subtitles/dubPlan/dubFit) — materialized ĐẦY ĐỦ từ **Global config** lúc tạo. Pipeline resolve config CHỈ từ project row (field thiếu trên row legacy → default CODE); PATCH project config (outputs toggles + provider/model/ASR/voice) chỉ recompute `skipped` — re-run tay là con đường chạy lại duy nhất.
_Avoid_: override global (khi nói quan hệ project → global); merge global lúc đọc (đã bỏ — resolve không fallback live global)

**Provider entry**:
Một LLM provider trong **Global config**: `{name, baseUrl, apiKey, models: string[], concurrency}` — 1 entry = 1 base_url + N models cùng account; một entry được gắn default (defaultName + defaultModel). **Project** materialize providerName/modelName (defaults của global) lúc tạo — entry credential tra từ global theo tên lúc Stage chạy, resolve trả **ResolvedProvider** (entry + model đã chọn: modelName tường minh → defaultModel nếu entry chứa → models[0]); mọi LLM call của pipeline (extract terms, translate, polish) đi qua resolved đó.
_Avoid_: LLM config (khi nói entry cụ thể)

**ASR adapter**:
Code adapter cho 1 ASR provider, đăng ký trong registry `ASR_ADAPTERS` theo `kind` (providers/asr.ts) — interface trọn vòng đời: upload file (Litterbox/Tmpfiles cho DashScope), submit task, poll status, download result, normalize JSON provider → **Transcript** canonical. Mỗi provider mới PHẢI viết adapter mới + thêm kind vào `AsrProviderKind` — config DB chỉ lưu credentials/tham số (`{name, kind, apiKey, model, gateway?}`), không thể thêm provider chỉ bằng thêm entry (shape API khác nhau giữa các provider). Stage transcribe resolve entry từ `asrProviders` theo asrProviderName của **Project** (defaultName khi null) rồi dispatch theo kind.
_Avoid_: thêm ASR provider bằng config (không đủ — thiếu adapter code)

**Voice entry**:
Một giọng Piper trong **Global config** `voices`: `{name, id}` — `id` là voice reference pipertts chấp nhận (`hub:<slug>`, rhasspy id, bare slug, đường dẫn `.onnx`); `defaultVoice` chọn default cho **Project** mới. Voice model (cặp file `.onnx` + `.onnx.json`) KHÔNG nằm trong config/repo: lần đầu synth pipertts tự tải về OS cache (`~/Library/Caches/hypercut/piper` — `piperModelsDir()`), các lần sau load từ cache; phonemizer data ngôn ngữ đặc biệt (pinyin/UniDic/TLTK…) cũng tự tải 1 lần về `piper-data`. Tra cứu catalog PiperHub qua `GET /api/config/piper-voices` (chỉ đọc metadata index — không tải model).
_Avoid_: quản file voice trong app (pipertts tự quản), voice id viết tay trong code
