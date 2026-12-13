// Stage build_subtitles (ticket 06 — spec pipeline-step-spec §4.6): cue engine
// write-to-fit, 5 phases prepare | polish | split | timing | serialize.
//   prepare  — NFC-normalize textLiteral; timeBudget = word đầu .start → word
//              cuối .end (speech window); charBudget = floor(cps × timeBudget ×
//              0.9) (0.9 hard constant; cps từ subtitles.constraints.<targetLanguage>
//              fallback vi).
//   polish   — write-to-fit + expressiveness: MỌI Segment = 1 LLM call (fast-
//              path ĐÃ BỎ — translate-quality 05, spec §4.6 revise; maxAttempts
//              2 — retry trong run, hết → stage failed → HALT); vượt budget →
//              1 retry chặt hơn; vẫn vượt → flag CPS_VIOLATION, KHÔNG cắt từ
//              bằng code. Song song theo concurrency provider entry (cùng
//              entry với translate).
//   split    — n = max(ceil(len/ceiling 84), ceil(window/maxCueDuration));
//              validate marks LLM đánh dấu (đúng n + mỗi cue ≤ ceiling NFC);
//              hụt/vi phạm → DP repair/fallback (cue-split.ts); line split 4
//              tầng deterministic (line-split.ts).
//   timing   — multi-cue proportional theo ký tự, gap 2 frames (fps metadata),
//              ceiling 4 vế; flags anomaly không tự sửa (cue-timing.ts); merge
//              CPS_VIOLATION từ polish overflow.
//   serialize— subtitles.json (shape chốt) + vi.srt lần đầu (serialize_vi_srt).
// Input: translation.json + transcript.json + metadata.json (fps + videoDuration)
// + terms.json (hits cho polish prompt) + theme.json (Theme — inject mọi polish
// call) + config (stylePrompt + constraints).
// Fail = HALT + errors/build_subtitles.json (engine); flags mềm không halt.
// Cache key đã sẵn trong graph.ts (translation fp + stylePrompt + constraints +
// theme.json + LLM entry); engine tự verify presence + gate plumbing (done →
// subs gate awaiting-review).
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
import { cueCount, splitCueTexts, validateCueMarks } from "../pure/cue-split";
import { getFreeTranslationRules } from "../pure/free-translation-rules";
import { getHanVietPolicyPrompt } from "../pure/hanviet-policy";
import { languageDisplayName } from "../pure/language-display-name";
import { charLen, normalizeText, splitCueLines } from "../pure/line-split";
import { assignCueTiming, speechWindow } from "../pure/cue-timing";
import { serializeViSrt } from "../pure/serialize-srt";
import { stageError } from "../spawn";
import { CUE_FLAGS, type CueFlag } from "../types";
import { findTermHits } from "./translate";

// ── Hằng số thuật toán (Phụ lục A — hardcode, không config) ─────────────────

const CHAR_BUDGET_FACTOR = 0.9; // charBudget = floor(cps × timeBudget × 0.9)
const RETRY_BUDGET_FACTOR = 0.9; // retry chặt hơn: budget × 0.9
const POLISH_MAX_ATTEMPTS = 2; // retry trong run của polish (Phụ lục A)

// ── Prepare ─────────────────────────────────────────────────────────────────

export interface PreparedSegment {
  segmentId: string;
  zhText: string; // nguyên văn — polish prompt
  textLiteral: string; // đã NFC + collapse whitespace
  timeBudget: number; // speech window giây — word đầu .start → word cuối .end
  window: { start: number; end: number };
  charBudget: number;
}

export function prepareSegment(
  segmentId: string,
  zhText: string,
  textLiteral: string,
  window: { start: number; end: number },
  cps: number,
): PreparedSegment {
  const text = normalizeText(textLiteral);
  const timeBudget = Math.max(0, window.end - window.start);
  const charBudget = Math.floor(cps * timeBudget * CHAR_BUDGET_FACTOR);
  return { segmentId, zhText, textLiteral: text, timeBudget, window, charBudget };
}

// ── Polish ──────────────────────────────────────────────────────────────────

// Fast-path ĐÃ BỎ (translate-quality 05 — spec §4.6 revise): MỌI Segment đều
// qua 1 LLM call Polish — kể cả câu khít charBudget không stylePrompt (đúng
// loại câu hay thành calque không còn đi thẳng từ pass literal lên màn hình).

const SYSTEM_PROMPT =
  "Bạn là chuyên gia trau chuốt phụ đề phim (pass expressiveness), fluent cả tiếng nguồn lẫn tiếng đích, am hiểu văn hoá hai bên — viết lại bản dịch cho tự nhiên rồi write-to-fit. Chỉ trả về JSON, không giải thích thêm.";

export interface PolishPromptInput {
  sourceLanguage: string;
  targetLanguage: string;
  zhText: string;
  textLiteral: string;
  theme: string; // Theme — inject mọi polish call (bối cảnh thể loại, register)
  stylePrompt: string | null;
  charBudget: number;
  maxCueChars: number;
  hits: Array<{ word: string; vi: string }>;
  tighter?: boolean; // retry chặt hơn — bản trước vẫn vượt
}

export function buildPolishPrompt(input: PolishPromptInput): string {
  // Display name cho câu chữ mandate ("tiếng vi" → "tiếng Vietnamese") — ISO
  // code làm câu chữ kém tự nhiên cho LLM, cùng pattern translate (ticket 04)
  const tgt = languageDisplayName(input.targetLanguage);
  const lines: string[] = [];
  lines.push(
    `Viết lại câu dịch tiếng ${tgt} dưới đây thành phụ đề tự nhiên, vừa khít thời lượng (write-to-fit).`,
  );
  lines.push("");
  lines.push(
    "MANDATE EXPRESSIVENESS — reflect từng câu trên bản dịch hiện tại trước khi viết lại:",
  );
  lines.push(
    "1. Rà bản dịch hiện tại: chỉ ra chỗ calque (dịch từng chữ theo tiếng nguồn), chỗ cứng (mang cấu trúc ngữ pháp tiếng nguồn), chỗ dịch word-by-word.",
  );
  lines.push(
    `2. Viết lại chỗ đó tự nhiên theo thói quen nói tiếng ${tgt}; câu đã đọc trôi tự nhiên thì giữ nguyên ý và giọng.`,
  );
  lines.push(
    "3. Ưu tiên câu dài đọc trôi tự nhiên thay vì cụm rút gọn kiểu điện tín: giữ liên từ, giữ intensifier nhẹ.",
  );
  lines.push("");
  lines.push(`Nguyên văn tiếng ${input.sourceLanguage} (giữ đúng ý):`);
  lines.push(input.zhText);
  lines.push("Bản dịch hiện tại:");
  lines.push(input.textLiteral);
  lines.push("");
  lines.push(
    `CHAR BUDGET TỐI ĐA: ${input.charBudget} ký tự (khoảng trắng tính) — bản chốt PHẢI ≤ budget.`,
  );
  if (input.tighter) {
    lines.push(
      `BẢN TRƯỚC VẪN QUÁ ${input.charBudget} ký tự — cắt gọt mạnh hơn, ưu tiên giữ ý chính.`,
    );
  }
  if (input.stylePrompt && input.stylePrompt.trim().length > 0) {
    lines.push("");
    lines.push(`Style (bắt buộc theo): ${input.stylePrompt.trim()}`);
  }
  if (input.theme.trim().length > 0) {
    lines.push("");
    lines.push("Theme (tóm tắt nội dung video — giữ giọng văn, xưng hô nhất quán với Theme):");
    lines.push(input.theme.trim());
  }
  const hanVietPolicy = getHanVietPolicyPrompt(input.sourceLanguage, input.targetLanguage);
  if (hanVietPolicy) {
    lines.push("");
    lines.push(hanVietPolicy);
  }
  // Free Rules chống drift của pass tự nhiên — inject MỌI cặp ngôn ngữ
  // (generalize theo target language trong module)
  lines.push("");
  lines.push(getFreeTranslationRules(input.targetLanguage));
  if (input.hits.length > 0) {
    lines.push("");
    lines.push("Thuật ngữ BẮT BUỘC — khi các từ dưới đây xuất hiện, dùng ĐÚNG cách dịch đã chốt:");
    for (const hit of input.hits) lines.push(`- ${hit.word} = ${hit.vi}`);
  }
  lines.push("");
  lines.push(
    `Nếu câu dài hơn ${input.maxCueChars} ký tự, chèn ký tự xuống dòng (\\n) đúng tại điểm cần cắt thành cue kế — ` +
      `mỗi phần ≤ ${input.maxCueChars} ký tự, cắt tại ranh giới tự nhiên (sau dấu câu, trước liên từ), không cắt giữa cụm từ.`,
  );
  lines.push("");
  lines.push(
    'Trả về JSON đúng dạng {"textFinal": "<phụ đề chốt, có \\n tại điểm cắt cue nếu cần>"} — chỉ có trường textFinal.',
  );
  return lines.join("\n");
}

// Parse structured output {textFinal} — shape-only (string, kể cả rỗng);
// NFC normalize ở đây, KHÔNG collapse \n (là marks cắt cue)
export function parseTextFinal(raw: unknown): string {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("structured output không phải object {textFinal}");
  }
  const { textFinal } = raw as Record<string, unknown>;
  if (typeof textFinal !== "string") throw new Error("structured output thiếu textFinal (string)");
  return textFinal.normalize("NFC");
}

// ── Executor ────────────────────────────────────────────────────────────────

async function readJson(path: string, message: string): Promise<unknown> {
  try {
    return JSON.parse(await Bun.file(path).text());
  } catch {
    throw stageError("prepare", message);
  }
}

export const buildSubtitlesStage: StageExecutor = {
  async run(ctx: StageContext): Promise<void> {
    const constraints = subtitleConstraintsFor(ctx.config, ctx.config.targetLanguage); // ticket 05 — project config
    const maxCueChars = 2 * constraints.maxCharsPerLine; // ceiling 84 = 2×42 (Phụ lục A)

    // ── Phase prepare ─────────────────────────────────────────────────────
    await ctx.setPhase("prepare");
    const translation = await readTranslation(ctx.projectId);
    if (!translation) {
      throw stageError(
        "prepare",
        "translation.json không đọc/parse được — build_subtitles cần output của translate",
      );
    }
    const transcript = await readTranscriptRequired(
      ctx.projectId,
      "prepare",
      "transcript.json không đọc/parse được — build_subtitles cần output của transcribe",
    );
    const terms = await readTerms(ctx.projectId);
    if (!terms) {
      throw stageError(
        "prepare",
        "terms.json không đọc/parse được — build_subtitles cần terms (output của extract_terms); re-run extract_terms để sinh lại",
      );
    }
    // Theme (translate-quality 05) — inject MỌI polish call; thiếu/hỏng → HALT
    // (pass 2 cần bối cảnh thể loại, nhất quán với translate — nguyên tắc 8)
    const theme = await readTheme(ctx.projectId);
    if (!theme) {
      throw stageError(
        "prepare",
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
        "prepare",
        "metadata.json thiếu duration/video.fps hợp lệ — timing cần fps (gap 2 frames) + videoDuration",
      );
    }

    const bySegmentId = new Map(transcript.segments.map((s) => [s.id, s]));
    const prepared: PreparedSegment[] = [];
    for (const seg of translation.segments) {
      const match = bySegmentId.get(seg.segmentId);
      if (!match) {
        throw stageError(
          "prepare",
          `translation.json chứa segmentId lạ: ${seg.segmentId} — không khớp transcript.json (upstream anomaly)`,
        );
      }
      prepared.push(
        prepareSegment(
          seg.segmentId,
          match.text,
          seg.textLiteral,
          speechWindow(match),
          constraints.cps,
        ),
      );
    }

    // ── Phase polish (write-to-fit + expressiveness) ─────────────────────
    await ctx.setPhase("polish");
    const polishFlagBySegment = new Map<string, CueFlag>();
    // MỌI Segment = 1 call Polish — fast-path ĐÃ BỎ (spec §4.6 revise). Retry
    // chặt hơn là call thứ 2 của segment đó, song song theo concurrency —
    // maxAttempts 2 trong run (adapter); hết attempt → LlmCallError → stage
    // failed → HALT.
    if (prepared.length > 0) {
      const entry = ctx.config.provider;
      if (!entry) {
        throw stageError(
          "polish",
          "project chưa trỏ được LLM provider entry — polish cần LLM cho MỌI segment (fast-path đã bỏ; thêm entry vào Global config llmProviders và chọn providerName của project)",
        );
      }
      const limiter = createConcurrencyLimiter(entry.concurrency);
      await Promise.all(
        prepared.map((seg) =>
          limiter.run(async () => {
            const hits = findTermHits(seg.zhText, terms.entries);
            const call = (budget: number, tighter: boolean) =>
              callLlmJson(entry, {
                system: SYSTEM_PROMPT,
                user: buildPolishPrompt({
                  sourceLanguage: ctx.config.sourceLanguage,
                  targetLanguage: ctx.config.targetLanguage,
                  zhText: seg.zhText,
                  textLiteral: seg.textLiteral,
                  theme: theme.text,
                  stylePrompt: ctx.config.stylePrompt,
                  charBudget: budget,
                  maxCueChars,
                  hits,
                  tighter,
                }),
                parse: parseTextFinal,
                label: seg.segmentId,
                onLog: ctx.publishLog,
                maxAttempts: POLISH_MAX_ATTEMPTS,
              });
            let value: string;
            try {
              const first = await call(seg.charBudget, false);
              if (charLen(first.value) <= seg.charBudget) {
                value = first.value;
              } else {
                // vượt budget → 1 retry chặt hơn
                const tighterBudget = Math.floor(seg.charBudget * RETRY_BUDGET_FACTOR);
                const second = await call(tighterBudget, true);
                value = second.value;
              }
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              throw stageError("polish", message);
            }
            // giữ NGUYÊN value (NFC từ parseTextFinal) — \n là marks cắt cue,
            // normalize collapse ở split phase; kiểm budget trên bản đã collapse
            seg.textLiteral = value;
            if (charLen(normalizeText(value)) > seg.charBudget) {
              // vẫn vượt sau retry → flag, KHÔNG cắt từ bằng code
              polishFlagBySegment.set(seg.segmentId, "CPS_VIOLATION");
            }
          }),
        ),
      );
    }

    // ── Phase split (cue split + line split) ──────────────────────────────
    await ctx.setPhase("split");
    interface SplitCue {
      text: string;
      lines: string[];
    }
    const splitBySegment = new Map<string, { textFinal: string; cues: SplitCue[] }>();
    for (const seg of prepared) {
      const textFinal = seg.textLiteral;
      const n = cueCount(
        charLen(textFinal),
        seg.timeBudget,
        maxCueChars,
        constraints.maxCueDuration,
      );
      // marks LLM (\n) hợp lệ → dùng; hụt/vi phạm → DP repair/fallback
      const marks = validateCueMarks(textFinal.split("\n"), n, maxCueChars);
      const cueTexts = marks ?? splitCueTexts(textFinal, n, maxCueChars);
      const cues = cueTexts.map((cueText) => ({
        text: cueText,
        lines: splitCueLines(cueText, constraints.maxCharsPerLine),
      }));
      splitBySegment.set(seg.segmentId, { textFinal: cueTexts.join(" "), cues });
    }

    // ── Phase timing + flags ──────────────────────────────────────────────
    await ctx.setPhase("timing");
    const timedBySegment = new Map<
      string,
      Array<{ start: number; end: number; cps: number; flags: CueFlag[] }>
    >();
    for (const seg of prepared) {
      const split = splitBySegment.get(seg.segmentId)!;
      const timing = assignCueTiming(
        split.cues.map((c) => charLen(c.text)),
        seg.window,
        { fps, videoDuration },
        constraints,
      );
      // merge CPS_VIOLATION từ polish overflow (dedupe, thứ tự enum chốt cứng
      // = CUE_FLAGS từ types.ts — 1 nguồn)
      const polishFlag = polishFlagBySegment.get(seg.segmentId);
      for (const cue of timing) {
        if (polishFlag && !cue.flags.includes(polishFlag)) cue.flags.push(polishFlag);
        cue.flags.sort((a, b) => CUE_FLAGS.indexOf(a) - CUE_FLAGS.indexOf(b));
      }
      timedBySegment.set(seg.segmentId, timing);
    }

    // ── Phase serialize ───────────────────────────────────────────────────
    await ctx.setPhase("serialize");
    let cueCounter = 0; // id cue đánh số toàn cục theo thứ tự segment
    const subtitles = {
      segments: prepared.map((seg) => ({
        id: seg.segmentId,
        textFinal: splitBySegment.get(seg.segmentId)!.textFinal,
        timeBudget: seg.timeBudget,
      })),
      cues: prepared.flatMap((seg) => {
        const split = splitBySegment.get(seg.segmentId)!;
        const timing = timedBySegment.get(seg.segmentId)!;
        return split.cues.map((cue, cueIndex) => {
          cueCounter++;
          return {
            id: `cue-${String(cueCounter).padStart(3, "0")}`,
            segmentId: seg.segmentId,
            text: cue.text,
            lines: cue.lines,
            start: timing[cueIndex].start,
            end: timing[cueIndex].end,
            cps: timing[cueIndex].cps,
            flags: timing[cueIndex].flags,
          };
        });
      }),
    };

    await writeSubtitles(ctx.projectId, subtitles);
    await writeViSrt(ctx.projectId, serializeViSrt(subtitles.cues));
  },
};
