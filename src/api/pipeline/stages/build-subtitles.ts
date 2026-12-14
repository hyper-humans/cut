// Stage build_subtitles (build-subtitles-refactor 07 — paradigm split-first
// VideoLingo-style, spec tickets 03/04/05/06 trong
// .scratch/build-subtitles-refactor/issues/): 4 phases chunk | polish | timing
// | serialize.
//   chunk     — split-first: chunker cắt timeline tiếng nguồn zh thành chunks
//               cue-sized TRƯỚC khi polish (zh-chunk.ts — 1 chunk = 1 cue,
//               ranh giới theo punct tiers + caps kép); segment thiếu words[]
//               → synthesizeWords; chunk overCapNoPunct → LLM split
//               (zh-split-prompt.ts — pattern [br] VL 2 phương án, map về bằng
//               word indices qua applyLlmSplit), fail → mechanicalSplitChunk.
//               DP cue-split trên bản dịch (cue-split.ts) ĐÃ XOÁ.
//   polish    — iterate-until-fit (spec 04): 1 segment = 1 call batch chunks
//               ({"chunks": [...]}); tối đa 3 attempt fit (tươi → feedback số
//               đo → trim-style), re-call cả segment; fallback per chunk = fit
//               đầu tiên, không thì ít vượt nhất (min overshoot); KHÔNG flag
//               từ polish; KHÔNG fast-path. Guard textFinal vi > ceiling 84
//               (2×maxCharsPerLine — vỡ maxLines 2) → stage error rõ ràng,
//               không im lặng sinh cue 3 dòng.
//   timing    — MỘT call assignCueTiming v2 TOÀN CỤC trên mọi cue (mọi
//               segment) theo thứ tự translation.json (cue-timing.ts):
//               start word-anchored, chống đè toàn cục (clamp bởi cue kế kể
//               cả khác segment), cps flag trên duration hiển thị thật với
//               ngưỡng cpsFlagThreshold (tách budget/flag — ticket 06).
//               chars = charLen NFC của textFinal.
//   serialize— subtitles.json (shape chốt — segments/cues + CUE_FLAGS 4 enum)
//               + vi.srt lần đầu (serialize_vi_srt); line split 2 dòng ở
//               serialize (line-split.ts GIỮ NGUYÊN — contract vi.srt đóng băng).
// Input: translation.json + transcript.json + terms.json + theme.json +
// metadata.json (fps + videoDuration) + config (stylePrompt + constraints) —
// 5 file input đóng băng. Fail = HALT + errors/build_subtitles.json (engine);
// flags mềm không halt.
import {
  metadataPath,
  readTerms,
  readTheme,
  readTranscriptRequired,
  readTranslation,
  writeSubtitles,
  writeViSrt,
} from "../artifacts";
import { subtitleConstraintsFor } from "../../config/global-config";
import type { StageContext, StageExecutor } from "../engine";
import { callLlmJson, createConcurrencyLimiter } from "../providers/llm";
import { charLen, normalizeText, splitCueLines } from "../pure/line-split";
import { assignCueTiming, speechWindow, type SpeechWindow } from "../pure/cue-timing";
import {
  POLISH_MAX_FIT_ATTEMPTS,
  SYSTEM_PROMPT as POLISH_SYSTEM_PROMPT,
  buildPolishBatchPrompt,
  buildPolishCompressPrompt,
  buildPolishRetryPrompt,
  buildPolishTrimPrompt,
  parsePolishChunks,
  type PolishAttemptFeedback,
  type PolishChunk,
} from "../pure/polish-prompt";
import { serializeViSrt } from "../pure/serialize-srt";
import { groupTinySegments, mergeGroupSegments } from "../pure/segment-merge";
import {
  applyLlmSplit,
  chunkZhSegment,
  FRAG_MERGED_MAX_CHARS,
  mechanicalSplitChunk,
  mergeShortChunks,
  synthesizeWords,
  type ChunkConstraints,
  type ZhChunk,
} from "../pure/zh-chunk";
import {
  ZH_SPLIT_SYSTEM_PROMPT,
  buildZhSplitPrompt,
  parseZhSplitOptions,
  zhSplitCutsFromOption,
} from "../pure/zh-split-prompt";
import { stageError } from "../spawn";
import type { TranscriptSegment, TermEntry } from "../types";
import { findTermHits } from "./translate";

// ── Hằng số thuật toán (Phụ lục A — hardcode, không config) ─────────────────

// Shape/transport retry trong run của callLlmJson — tách bạch với vòng fit
// (POLISH_MAX_FIT_ATTEMPTS ở pure/polish-prompt.ts). Đúng cho cả polish lẫn
// LLM split call.
const LLM_SHAPE_ATTEMPTS = 2;

// Headroom giữa budget polish và ceiling display (2×maxCharsPerLine): LLM đếm
// ký tự vụng về (dấu tiếng Việt) — target 78 để overshoot thực tế còn ≤ 84,
// guard ceiling không HALT vì vụt 1 ký tự (case thật seg-039: 85/84 vòng 2).
const POLISH_BUDGET_HEADROOM = 8;

// ── Shapes ──────────────────────────────────────────────────────────────────

// 1 cue draft sau polish — đầu vào của timing (phase trước đó chỉ định hình
// ranh giới + text; phase timing gán start/end/flags toàn cục)
interface CueDraft {
  segmentId: string;
  textFinal: string; // NFC + collapse — canonical cue text
  window: SpeechWindow; // word anchor của chunk
  protectedTerms: string[]; // vi của termbase hits theo segment — cấm cắt giữa term đa token (07c)
}

// 1 segment chuẩn bị build — chunk resolution xong trước polish
interface SegmentBuild {
  segmentId: string;
  // segment ảo sau tiny-segment merge (segment-merge — dub-quality 10): input
  // chunking + nguồn words cho resolveOverCapChunk
  source: TranscriptSegment;
  zhText: string; // nguyên văn — polish prompt + term hits
  literal: string; // đã NFC + collapse whitespace — draft cho polish
  timeBudget: number; // speech window giây — word đầu .start → word cuối .end
  chunks: ZhChunk[]; // đã resolve overCap + merge ngắn (1 chunk = 1 cue)
  textFinals: string[]; // polish output per chunk — fill ở phase polish
}

// ── LLM split cho chunk overCapNoPunct (spec 03 điểm 4) ─────────────────────

// Prompt [br] 2 phương án → thử option1 rồi option2 qua zhSplitCutsFromOption +
// applyLlmSplit (validate token khớp nguyên văn + caps); hỏng cả hai (parse
// fail / LLM xáo chữ / vi phạm caps) → mechanicalSplitChunk. Provider thiếu →
// mechanical luôn (polish sẽ HALT ngay sau với error rõ ràng — không nhân bản).
async function resolveOverCapChunk(
  chunk: ZhChunk,
  words: TranscriptSegment["words"],
  segmentId: string,
  entry: StageContext["config"]["provider"],
  theme: string,
  chunkConstraints: ChunkConstraints,
  publishLog: (line: string) => void,
): Promise<ZhChunk[]> {
  if (entry) {
    const chunkWords = words.slice(chunk.wordRange[0], chunk.wordRange[1] + 1);
    try {
      const result = await callLlmJson(entry, {
        system: ZH_SPLIT_SYSTEM_PROMPT,
        user: buildZhSplitPrompt({ words: chunkWords, theme }),
        parse: parseZhSplitOptions,
        label: `split:${segmentId}`,
        onLog: publishLog,
        maxAttempts: LLM_SHAPE_ATTEMPTS,
      });
      for (const option of [result.value.option1, result.value.option2]) {
        const cuts = zhSplitCutsFromOption(option, chunk, words);
        if (!cuts) continue;
        const pieces = applyLlmSplit(chunk, words, cuts, chunkConstraints);
        if (pieces) return pieces;
      }
      publishLog(`LLM split ${segmentId} hỏng validate → mechanical fallback`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      publishLog(`LLM split ${segmentId} fail → mechanical fallback (${message})`);
    }
  }
  return mechanicalSplitChunk(chunk, words, chunkConstraints);
}

// ── Executor ────────────────────────────────────────────────────────────────

async function readJson(path: string, message: string): Promise<unknown> {
  try {
    return JSON.parse(await Bun.file(path).text());
  } catch {
    throw stageError("chunk", message);
  }
}

export const buildSubtitlesStage: StageExecutor = {
  async run(ctx: StageContext): Promise<void> {
    // ── Phase chunk (split-first — đọc inputs đóng băng + cắt timeline zh) ──
    await ctx.setPhase("chunk");
    const constraints = subtitleConstraintsFor(ctx.config, ctx.config.targetLanguage); // ticket 05 — project config
    const chunkConstraints: ChunkConstraints = {
      maxCueDuration: constraints.maxCueDuration,
      minCueDuration: constraints.minCueDuration,
      cps: constraints.cps,
    };
    const maxCueChars = 2 * constraints.maxCharsPerLine; // ceiling 84 = 2×42 (Phụ lục A)

    const translation = await readTranslation(ctx.projectId);
    if (!translation) {
      throw stageError(
        "chunk",
        "translation.json không đọc/parse được — build_subtitles cần output của translate",
      );
    }
    const transcript = await readTranscriptRequired(
      ctx.projectId,
      "chunk",
      "transcript.json không đọc/parse được — build_subtitles cần output của transcribe",
    );
    const terms = await readTerms(ctx.projectId);
    if (!terms) {
      throw stageError(
        "chunk",
        "terms.json không đọc/parse được — build_subtitles cần terms (output của extract_terms); re-run extract_terms để sinh lại",
      );
    }
    // Theme — inject MỌI polish/split call; thiếu/hỏng → HALT (pass 2 cần bối
    // cảnh thể loại, nhất quán với translate — nguyên tắc 8)
    const theme = await readTheme(ctx.projectId);
    if (!theme) {
      throw stageError(
        "chunk",
        "theme.json không đọc/parse được — build_subtitles cần Theme của extract_terms; re-run extract_terms nếu project chưa có",
      );
    }
    const metadata = (await readJson(
      metadataPath(ctx.projectId),
      "metadata.json không đọc/parse được — build_subtitles cần fps + videoDuration cho timing/flags",
    )) as { duration?: unknown; video?: { fps?: unknown } };
    const videoDuration =
      typeof metadata.duration === "number" && Number.isFinite(metadata.duration)
        ? metadata.duration
        : NaN;
    const fps =
      typeof metadata.video?.fps === "number" &&
      metadata.video.fps > 0 &&
      Number.isFinite(metadata.video.fps)
        ? metadata.video.fps
        : NaN;
    if (!Number.isFinite(videoDuration) || !Number.isFinite(fps)) {
      throw stageError(
        "chunk",
        "metadata.json thiếu duration/video.fps hợp lệ — timing cần fps (gap 2 frames) + videoDuration",
      );
    }

    const bySegmentId = new Map(transcript.segments.map((s) => [s.id, s]));
    const matched: TranscriptSegment[] = [];
    for (const seg of translation.segments) {
      const match = bySegmentId.get(seg.segmentId);
      if (!match) {
        throw stageError(
          "chunk",
          `translation.json chứa segmentId lạ: ${seg.segmentId} — không khớp transcript.json (upstream anomaly)`,
        );
      }
      matched.push(match);
    }
    // Tiny-segment merge (dub-quality 10 — segment-merge): ASR cắt theo pause
    // ("杀意归一。" thành segment riêng) → cue mảnh mất ngữ cảnh. Merge trước
    // khi chunk để chunker/timing thấy 1 segment liền; literal vi hợp nhất
    // join space theo group.
    const literalById = new Map(
      translation.segments.map((s) => [s.segmentId, s.literal] as const),
    );
    const groups = groupTinySegments(matched);
    const builds: SegmentBuild[] = groups.map((group) => {
      const source = mergeGroupSegments(group);
      const window = speechWindow(source);
      return {
        segmentId: group.segmentId,
        source,
        zhText: source.text,
        literal: normalizeText(
          group.segments
            .map((s) => literalById.get(s.id) ?? "")
            .join(" "),
        ),
        timeBudget: Math.max(0, window.end - window.start),
        chunks: [],
        textFinals: [],
      };
    });

    // Chunker + resolve overCapNoPunct cho từng build (thứ tự translation.json);
    // merge chunk ngắn chạy SAU resolve (dub-quality 10): mảnh do LLM/mechanical
    // split sinh ra cũng được ghép, không chỉ mảnh punct-cut ban đầu.
    for (const build of builds) {
      // Segment thiếu words[] → synthesizeWords (pattern VL — spec 03 điểm 1)
      const words =
        (build.source.words ?? []).length > 0
          ? build.source.words
          : synthesizeWords(build.source);
      if (words.length === 0) {
        throw stageError(
          "chunk",
          `segment ${build.segmentId} rỗng text và không có words — transcript.json anomaly`,
        );
      }
      const source = { ...build.source, words };
      const resolved: ZhChunk[] = [];
      for (const chunk of chunkZhSegment(source, chunkConstraints)) {
        // Flagged chunk ≤ FRAG_MERGED_MAX_CHARS bỏ qua split (LLM/mechanical):
        // fragment merge phía sau gộp nó với neighbor cùng ngưỡng — split trước
        // rồi merge ngược lại là đốt call LLM cho cùng 1 layout.
        if (chunk.overCapNoPunct && charLen(chunk.text) > FRAG_MERGED_MAX_CHARS) {
          resolved.push(
            ...(await resolveOverCapChunk(
              chunk,
              words,
              build.segmentId,
              ctx.config.provider,
              theme.text,
              chunkConstraints,
              ctx.publishLog,
            )),
          );
        } else {
          resolved.push(chunk);
        }
      }
      build.chunks = mergeShortChunks(resolved, chunkConstraints);
    }

    // ── Phase polish (iterate-until-fit — spec 04) ──────────────────────────
    await ctx.setPhase("polish");
    if (builds.length > 0) {
      const entry = ctx.config.provider;
      if (!entry) {
        throw stageError(
          "polish",
          "project chưa trỏ được LLM provider entry — polish cần LLM cho MỌI segment (không fast-path; thêm entry vào Global config llmProviders và chọn providerName của project)",
        );
      }
      const limiter = createConcurrencyLimiter(entry.concurrency);
      await Promise.all(
        builds.map((build) =>
          limiter.run(async () => {
            const polishChunks: PolishChunk[] = build.chunks.map((c) => ({
              text: c.text,
              // Clamp budget ở ceiling display trừ headroom (2×maxCharsPerLine − 8
              // = 76): chunk gộp fragment (dub-quality 10) có window dài → budget
              // cps×dur vượt 84 → LLM viết theo budget → vỡ maxLines 2 (guard
              // HALT). Chunk bị clamp nhận hardCeiling — giấy phép NÉN trong prompt
              // (ngoại lệ duy nhất của quality-first "đừng đốt ý": 1 cue ≤ 84 đọc
              // được thắng cue flash mảnh và thắng phụ đề tràn màn hình).
              budgetVi: Math.min(c.charBudgetVi, maxCueChars - POLISH_BUDGET_HEADROOM),
              hardCeiling: c.charBudgetVi > maxCueChars - POLISH_BUDGET_HEADROOM,
            }));
            const hits: TermEntry[] = findTermHits(build.zhText, terms.entries);
            const input = {
              sourceLanguage: ctx.config.sourceLanguage,
              targetLanguage: ctx.config.targetLanguage,
              chunks: polishChunks,
              literal: build.literal,
              theme: theme.text,
              stylePrompt: ctx.config.stylePrompt,
              hits: hits.map((h) => ({ word: h.word, vi: h.vi })),
            };
            const callOnce = async (prompt: string): Promise<string[]> => {
              try {
                const result = await callLlmJson(entry, {
                  system: POLISH_SYSTEM_PROMPT,
                  user: prompt,
                  parse: (raw) => parsePolishChunks(raw, polishChunks.length),
                  label: build.segmentId,
                  onLog: ctx.publishLog,
                  maxAttempts: LLM_SHAPE_ATTEMPTS,
                });
                return result.value;
              } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                throw stageError("polish", message);
              }
            };

            // Vòng iterate-until-fit: attempt 1 tươi → feedback số đo → trim
            // (attempt cuối). Re-call CẢ segment mỗi attempt; budget giữ nguyên
            // (bỏ ×0.9 — thông tin số dư là đủ).
            const attemptTexts: string[][] = [];
            // Một cách đo duy nhất cho cả vòng fit lẫn fallback min overshoot —
            // charLen trên NFC + collapse (khớp serialize: textFinal canonical).
            const measuredLen = (text: string): number => charLen(normalizeText(text));
            const fitOf = (texts: readonly string[]): boolean[] =>
              texts.map((t, i) => measuredLen(t) <= polishChunks[i].budgetVi);
            let current = await callOnce(buildPolishBatchPrompt(input));
            attemptTexts.push(current);
            let fits = fitOf(current);
            while (fits.some((f) => !f) && attemptTexts.length < POLISH_MAX_FIT_ATTEMPTS) {
              const feedback: PolishAttemptFeedback = {
                texts: current,
                overBudget: new Set(fits.flatMap((f, i) => (f ? [] : [i]))),
                attempt: attemptTexts.length,
              };
              const isFinal = attemptTexts.length === POLISH_MAX_FIT_ATTEMPTS - 1;
              current = await callOnce(
                isFinal
                  ? buildPolishTrimPrompt(input, feedback)
                  : buildPolishRetryPrompt(input, feedback),
              );
              attemptTexts.push(current);
              fits = fitOf(current);
            }

            // Fallback per chunk: bản FIT đầu tiên theo thứ tự attempt; không
            // attempt nào fit → bản ÍT VƯỢT NHẤT (min overshoot — "ngắn nhất"
            // thường là bản xóa nhiều ý nhất; overshoot có timing cps đánh dấu).
            // Số đo qua measuredLen — cùng cách đo với fitOf (whitespace thừa
            // không làm bản dài hơn thật).
            const best = polishChunks.map((chunk, i) => {
              const fitting = attemptTexts.find((texts) => measuredLen(texts[i]) <= chunk.budgetVi);
              if (fitting) return fitting[i];
              let bestText = attemptTexts[0][i];
              for (const texts of attemptTexts) {
                if (measuredLen(texts[i]) < measuredLen(bestText)) bestText = texts[i];
              }
              return bestText;
            });

            // Nén tập trung (dub-quality 10 vòng 3): batch nén hardCeiling không
            // đủ với một số chunk — model giữ bản dài khuôn mẫu qua mọi attempt
            // (case thật seg-001: 92–93/76 × 3 attempt). Call ĐƠN 1 chunk dồn
            // toàn bộ ngữ cảnh cho việc nén; vẫn vượt → guard HALT phía dưới.
            for (const [i, text] of best.entries()) {
              const nfc = normalizeText(text);
              if (charLen(nfc) <= maxCueChars) continue;
              try {
                const compress = await callLlmJson(entry, {
                  system: POLISH_SYSTEM_PROMPT,
                  user: buildPolishCompressPrompt({
                    sourceLanguage: ctx.config.sourceLanguage,
                    targetLanguage: ctx.config.targetLanguage,
                    chunkZh: polishChunks[i].text,
                    current: nfc,
                    budget: maxCueChars - POLISH_BUDGET_HEADROOM,
                  }),
                  parse: (raw) => parsePolishChunks(raw, 1),
                  label: `${build.segmentId}:compress:${i + 1}`,
                  onLog: ctx.publishLog,
                  maxAttempts: LLM_SHAPE_ATTEMPTS,
                });
                const compressed = normalizeText(compress.value[0] ?? "");
                if (compressed.length > 0 && charLen(compressed) <= maxCueChars) {
                  best[i] = compressed;
                  ctx.publishLog(
                    `polish: nén ${build.segmentId} chunk ${i + 1}: ${charLen(nfc)} → ${charLen(compressed)} ký tự`,
                  );
                }
              } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                ctx.publishLog(`polish: nén ${build.segmentId} chunk ${i + 1} fail — ${message}`);
              }
            }

            // Guard ceiling 84 — vỡ maxLines 2 → stage error rõ ràng (LLM
            // anomaly; KHÔNG im lặng sinh cue 3 dòng)
            for (const [i, text] of best.entries()) {
              const nfc = normalizeText(text);
              if (charLen(nfc) > maxCueChars) {
                throw stageError(
                  "polish",
                  `segment ${build.segmentId} chunk ${i + 1}: textFinal ${charLen(nfc)} ký tự vượt ceiling ${maxCueChars} (2×maxCharsPerLine — vỡ maxLines 2) — LLM anomaly, không sinh cue 3 dòng`,
                );
              }
            }
            build.textFinals = best.map((text) => normalizeText(text));
          }),
        ),
      );
    }

    // ── Phase timing (MỘT call toàn cục — chống đè kể cả khác segment) ─────
    await ctx.setPhase("timing");
    const drafts: CueDraft[] = builds.flatMap((build) => {
      // Term protection (07c): vi của termbase hits theo segment — gap nằm
      // giữa 2 từ của 1 term match bị đẩy xuống tier 4 của line split
      const protectedTerms = findTermHits(build.zhText, terms.entries).map((h) => h.vi);
      return build.chunks.map((chunk, i) => ({
        segmentId: build.segmentId,
        textFinal: build.textFinals[i],
        window: chunk.window,
        protectedTerms,
      }));
    });
    const timing = assignCueTiming(
      drafts.map((d) => ({ window: d.window, chars: charLen(d.textFinal) })),
      { fps, videoDuration },
      constraints,
    );

    // ── Phase serialize ─────────────────────────────────────────────────────
    await ctx.setPhase("serialize");
    let cueCounter = 0; // id cue đánh số toàn cục theo thứ tự segment
    const subtitles = {
      segments: builds.map((build) => ({
        id: build.segmentId,
        textFinal: build.textFinals.join(" "),
        timeBudget: build.timeBudget,
      })),
      cues: drafts.map((draft, i) => {
        cueCounter++;
        return {
          id: `cue-${String(cueCounter).padStart(3, "0")}`,
          segmentId: draft.segmentId,
          text: draft.textFinal,
          lines: splitCueLines(draft.textFinal, constraints.maxCharsPerLine, draft.protectedTerms),
          start: timing[i].start,
          end: timing[i].end,
          cps: timing[i].cps,
          flags: [...timing[i].flags],
        };
      }),
    };

    await writeSubtitles(ctx.projectId, subtitles);
    await writeViSrt(ctx.projectId, serializeViSrt(subtitles.cues));
  },
};
