// Tests stage build_subtitles (build-subtitles-refactor 07 — paradigm
// split-first): 4 phases chunk → polish → timing → serialize. Chunker split
// timeline zh (1 chunk = 1 cue) + LLM split [br] cho chunk overCapNoPunct
// (fail → mechanical); polish iterate-until-fit 1 segment = 1 call batch
// (tối đa 3 attempt fit — tươi → feedback số đo → trim-style; fallback per
// chunk = fit đầu tiên, không thì ít vượt nhất; KHÔNG flag từ polish; KHÔNG
// fast-path; guard textFinal > ceiling 84 → stage error); timing MỘT call toàn
// cục chống đè chéo segment; serialize subtitles.json + vi.srt. Mock LLM
// Bun.serve — phần stage-level không đụng DB (ctx dựng tay). Stage golden chạy
// trên data THẬT project 08a61737 (fixture + textFinal lab ticket 04).
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import {
  DEFAULT_GLOBAL_CONFIG,
  resolveProjectConfig,
  type ResolvedProvider,
  type ResolvedProjectConfig,
} from "@api/config/global-config";
import type { StageContext } from "@api/pipeline/engine";
import type { SubtitlesFile, TermEntry, Transcript, TranscriptWord } from "@api/pipeline/types";
import { buildSubtitlesStage } from "@api/pipeline/stages/build-subtitles";
import { charLen, normalizeText } from "@api/pipeline/pure/line-split";
import { groupTinySegments, mergeGroupSegments, type SegmentGroup } from "@api/pipeline/pure/segment-merge";
import {
  chunkZhSegment,
  FRAG_MERGED_MAX_CHARS,
  mechanicalSplitChunk,
  mergeShortChunks,
  type ZhChunk,
} from "@api/pipeline/pure/zh-chunk";

import {
  REAL_LITERALS,
  REAL_SEGMENTS,
  REAL_TEXT_FINALS,
} from "@api/__tests__/pipeline/pure/zh-chunk-fixture.test-helper";

// ── Mock LLM server ─────────────────────────────────────────────────────────

interface MockCall {
  system: string;
  user: string;
}

let replyFn: ((call: number, user: string) => { status: number; body: unknown }) | null = null;
let replies: Array<{ status: number; body: unknown }> | null = null;
let delays: number[] = [];
let callCount = 0;
const calls: MockCall[] = [];

let server: Bun.Server<undefined>;
let baseUrl = "";

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const index = ++callCount; // chốt index TRƯỚC sleep — call đồng thời không đọc giá trị cuối
      const body = (await req.json()) as { messages?: Array<{ role: string; content: string }> };
      const messages = body.messages ?? [];
      const user = messages.find((m) => m.role === "user")?.content ?? "";
      calls.push({ system: messages.find((m) => m.role === "system")?.content ?? "", user });
      const delay = delays[index - 1] ?? 0;
      if (delay > 0) await Bun.sleep(delay);
      const out = replyFn
        ? replyFn(index, user)
        : (replies?.[index - 1] ?? { status: 500, body: "no script" });
      return new Response(typeof out.body === "string" ? out.body : JSON.stringify(out.body), {
        status: out.status,
        headers: { "content-type": "application/json" },
      });
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => server.stop(true));

beforeEach(() => {
  callCount = 0;
  calls.length = 0;
  replyFn = null;
  replies = null;
  delays = [];
});

const chat = (content: string) => ({ choices: [{ message: { role: "assistant", content } }] });
// Polish reply — JSON {"chunks": [...]} đúng shape parsePolishChunks
const chunksOf = (...texts: string[]) => ({
  status: 200,
  body: chat(JSON.stringify({ chunks: texts })),
});
// LLM split reply — JSON {"option1", "option2"} (pattern [br] VL)
const splitOf = (option1: string, option2: string) => ({
  status: 200,
  body: chat(JSON.stringify({ option1, option2 })),
});
const finalChunks = replyOf(chunksOf);
function replyOf(fn: (...texts: string[]) => { status: number; body: unknown }) {
  return (...texts: string[]) => fn(...texts);
}

// ── Fixtures ────────────────────────────────────────────────────────────────

// Words zh per char khớp segment.text (punct gắn sau word đứng trước), timing
// đều trong window — chunk canonical = segment.text (prompt assertions tự nhiên)
const zhEvenWords = (text: string, start: number, end: number): TranscriptWord[] => {
  const chars = [...text];
  const hanzi = chars.filter((c) => !"。！？…，；、：".includes(c));
  const words: TranscriptWord[] = [];
  let index = 0;
  for (const ch of chars) {
    if ("。！？…，；、：".includes(ch)) {
      if (words.length > 0) words[words.length - 1]!.punctuation = ch;
      continue;
    }
    words.push({
      text: ch,
      start: start + ((end - start) * index) / Math.max(1, hanzi.length),
      end: start + ((end - start) * (index + 1)) / Math.max(1, hanzi.length),
      punctuation: "",
      confidence: 1.0,
    });
    index++;
  }
  return words;
};

// Words đơn ký tự zh đều nhau (0.1s/word) — punct gắn sau word đứng trước
const zhUnitWords = (text: string, step = 0.1): TranscriptWord[] => {
  const words: TranscriptWord[] = [];
  let i = 0;
  for (const ch of [...text]) {
    if ("。！？…，；、：".includes(ch)) {
      words[words.length - 1]!.punctuation = ch;
      continue;
    }
    words.push({ text: ch, start: i * step, end: (i + 1) * step, punctuation: "", confidence: 1 });
    i++;
  }
  return words;
};

const transcriptOf = (
  segments: Array<{ id: string; text: string; start: number; end: number; words?: TranscriptWord[] }>,
): Transcript => ({
  language: "zh",
  duration: segments.at(-1)?.end ?? 0,
  segments: segments.map((s) => ({
    id: s.id,
    start: s.start,
    end: s.end,
    text: s.text,
    speakerId: null,
    words: s.words ?? zhEvenWords(s.text, s.start, s.end),
  })),
});

// Fixture resolve thật (ticket 05 — sections đầy đủ từ CODE defaults)
const configOf = (
  provider: ResolvedProvider | null,
  stylePrompt: string | null = null,
): ResolvedProjectConfig => ({
  ...resolveProjectConfig(DEFAULT_GLOBAL_CONFIG, { config: null }),
  providerName: provider?.name ?? null,
  provider,
  voice: "v",
  stylePrompt,
});

const entry = (concurrency = 2): ResolvedProvider => ({
  name: "mock",
  baseUrl,
  apiKey: "k",
  model: "m",
  concurrency,
});

let tempDir = "";
const phases: string[] = [];
const logs: string[] = [];
const PID = "33333333-3333-4333-8333-333333333333";

beforeEach(async () => {
  tempDir = await mkdtemp(path.join("/tmp", "hypercut-buildsubs-"));
  process.env.PROJECTS_DIR = tempDir;
  phases.length = 0;
  logs.length = 0;
});

afterEach(async () => {
  delete process.env.PROJECTS_DIR;
  await rm(tempDir, { recursive: true, force: true });
});

interface CtxOpts {
  transcript?: Transcript;
  translation?: Array<{ segmentId: string; literal: string }>;
  terms?: TermEntry[];
  metadata?: { duration: number; fps: number };
  provider?: ResolvedProvider | null;
  stylePrompt?: string | null;
  theme?: string;
}

async function makeCtx(opts: CtxOpts = {}): Promise<StageContext> {
  const dir = path.join(tempDir, PID);
  await mkdir(dir, { recursive: true });
  if (opts.transcript !== undefined) {
    await writeFile(path.join(dir, "transcript.json"), JSON.stringify(opts.transcript));
  } else {
    await writeFile(
      path.join(dir, "transcript.json"),
      JSON.stringify(
        transcriptOf([{ id: "seg-001", text: "小美去了江湖", start: 0.12, end: 4.92 }]),
      ),
    );
  }
  if (opts.translation !== undefined) {
    await writeFile(
      path.join(dir, "translation.json"),
      JSON.stringify({ segments: opts.translation }),
    );
  } else {
    await writeFile(
      path.join(dir, "translation.json"),
      JSON.stringify({ segments: [{ segmentId: "seg-001", literal: "Tiểu Mỹ đến giang hồ" }] }),
    );
  }
  if (opts.terms !== undefined) {
    await writeFile(path.join(dir, "terms.json"), JSON.stringify({ entries: opts.terms }));
  } else {
    await writeFile(path.join(dir, "terms.json"), JSON.stringify({ entries: [] }));
  }
  // theme.json — inject mọi polish/split call; thiếu → stage fail phase chunk
  await writeFile(
    path.join(dir, "theme.json"),
    JSON.stringify({ text: opts.theme ?? "Phim cổ trang võ hiệp — thiếu niên nhập giang hồ." }),
  );
  if (opts.metadata !== undefined) {
    await writeFile(
      path.join(dir, "metadata.json"),
      JSON.stringify({
        input: { filename: "a.mp4", sizeBytes: 1, container: "mp4" },
        duration: opts.metadata.duration,
        video: {
          codec: "h264",
          width: 1920,
          height: 1080,
          fps: opts.metadata.fps,
          pixFmt: "yuv420p",
        },
        audio: { codec: "aac", sampleRate: 48000, channels: 2, streamIndex: 0 },
      }),
    );
  } else {
    await writeFile(
      path.join(dir, "metadata.json"),
      JSON.stringify({
        input: { filename: "a.mp4", sizeBytes: 1, container: "mp4" },
        duration: 120,
        video: { codec: "h264", width: 1920, height: 1080, fps: 25, pixFmt: "yuv420p" },
        audio: { codec: "aac", sampleRate: 48000, channels: 2, streamIndex: 0 },
      }),
    );
  }
  return {
    projectId: PID,
    stageId: "build_subtitles",
    projectDir: dir,
    global: structuredClone(DEFAULT_GLOBAL_CONFIG),
    config: configOf(
      opts.provider === undefined ? entry() : opts.provider,
      opts.stylePrompt ?? null,
    ),
    publishLog: (line) => logs.push(line),
    publishProgress: () => {},
    setPhase: async (phase) => {
      phases.push(phase);
    },
    setPid: async () => {},
  };
}

const dirOf = () => path.join(tempDir, PID);

async function readArtifact(): Promise<SubtitlesFile> {
  return JSON.parse(await readFile(path.join(dirOf(), "subtitles.json"), "utf8")) as SubtitlesFile;
}

async function readSrt(): Promise<string> {
  return readFile(path.join(dirOf(), "vi.srt"), "utf8");
}

const phaseOf = (error: unknown): string => (error as Error & { phase?: string }).phase ?? "";

// ── Polish luôn chạy — fast-path ĐÃ BỎ (spec 04) ────────────────────────────

describe("buildSubtitlesStage — 4 phases mới + polish luôn chạy", () => {
  test("Segment khít charBudget vẫn qua LLM polish; artifact + vi.srt đúng shape đóng băng", async () => {
    replies = [chunksOf("Tiểu Mỹ một mình bước vào giang hồ")];
    const ctx = await makeCtx({}); // literal 20 ký tự ≤ charBudget 96, stylePrompt null
    await buildSubtitlesStage.run(ctx);
    expect(callCount).toBe(1); // spy: polish chạy cả khi khít budget
    expect(phases).toEqual(["chunk", "polish", "timing", "serialize"]);
    const artifact = await readArtifact();
    expect(artifact.segments).toEqual([
      { id: "seg-001", textFinal: "Tiểu Mỹ một mình bước vào giang hồ", timeBudget: 4.8 },
    ]);
    expect(artifact.cues).toHaveLength(1);
    const cue = artifact.cues[0];
    expect(cue.id).toBe("cue-001");
    expect(cue.segmentId).toBe("seg-001");
    expect(cue.text).toBe("Tiểu Mỹ một mình bước vào giang hồ");
    expect(cue.lines).toEqual(["Tiểu Mỹ một mình bước vào giang hồ"]);
    expect(cue.flags).toEqual([]);
    // timing v2 word-anchored: start = word đầu 0.12; end = max(4.92 + 0.5, 0.12 + 0.833)
    expect(cue.start).toBeCloseTo(0.12, 9);
    expect(cue.end).toBeCloseTo(5.42, 9);
    expect(cue.cps).toBeGreaterThan(0);
    // vi.srt lần đầu sinh trong build_subtitles — shape không đổi
    const srt = await readSrt();
    expect(srt).toContain("1\r\n");
    expect(srt).toContain("Tiểu Mỹ một mình bước vào giang hồ");
  });

  test("literal NFD → textFinal NFC (qua polish LLM — parsePolishChunks normalize)", async () => {
    replies = [chunksOf("Tiểu Mỹ đến giang hồ".normalize("NFD"))];
    const ctx = await makeCtx({
      translation: [{ segmentId: "seg-001", literal: "Tiểu Mỹ đến giang hồ".normalize("NFD") }],
    });
    await buildSubtitlesStage.run(ctx);
    const artifact = await readArtifact();
    expect(artifact.segments[0].textFinal).toBe("Tiểu Mỹ đến giang hồ");
    expect(callCount).toBe(1);
  });

  test("theme.json thiếu → throw phase chunk (HALT — Theme bắt buộc mọi polish/split call)", async () => {
    const ctx = await makeCtx();
    await rm(path.join(dirOf(), "theme.json"), { force: true });
    const error = await buildSubtitlesStage.run(ctx).catch((e: unknown) => e);
    expect(phaseOf(error)).toBe("chunk");
    await readFile(path.join(dirOf(), "subtitles.json")).then(
      () => expect.unreachable(),
      () => undefined,
    );
  });
});

// ── Prompt polish batch (module pure/polish-prompt — mandate + termbase) ────

describe("buildSubtitlesStage — prompt polish batch 1 segment = 1 call", () => {
  test("prompt chứa chunks đánh số kèm budget riêng + literal + theme + mandate reorder + hits", async () => {
    replies = [chunksOf("Tiểu Mỹ độc hành giang hồ")];
    const ctx = await makeCtx({
      stylePrompt: "giọng hài hước",
      terms: [
        { word: "小美", vi: "Tiểu Mỹ" },
        { word: "江湖", vi: "giang hồ" },
        { word: "段誉", vi: "Đoạn Dự" },
      ],
    });
    await buildSubtitlesStage.run(ctx);
    expect(callCount).toBe(1);
    expect(calls[0].system).toContain("expressiveness");
    expect(calls[0].user).toContain("MANDATE REORDER"); // literal có thể sai thứ tự từ
    expect(calls[0].user).toContain("Nguyên văn tiếng Chinese đã cắt thành 1 chunk");
    // budget 96 clamp (ceiling 84 − headroom 8) + hardCeiling — giấy phép NÉN
    // cho chunk gộp dài (dub-quality 10: LLM viết 92/96 → vỡ 2 dòng)
    expect(calls[0].user).toContain("[1] (≤ 76 ký tự — CHẶN CỨNG HIỂN THỊ: nén còn ≤ budget (được bỏ modifier/chi tiết phụ, GIỮ trục chủ–vị–ý + thuật ngữ)) 小美去了江湖");
    expect(calls[0].user).toContain("CHẶN CỨNG HIỂN THỊ: giới hạn 2 dòng phụ đề là rào cứng kỹ thuật");
    expect(calls[0].user).toContain("Tiểu Mỹ đến giang hồ"); // literal
    expect(calls[0].user).toContain("giọng hài hước"); // stylePrompt
    expect(calls[0].user).toContain("- 小美 = Tiểu Mỹ"); // termbase hits
    expect(calls[0].user).toContain("- 江湖 = giang hồ");
    expect(calls[0].user).not.toContain("Đoạn Dự"); // không hit → không inject
    expect(calls[0].user).toContain('{"chunks"'); // JSON shape
    expect(calls[0].user).not.toContain("\\n"); // marks \n đã chết — chunking là chủ ranh giới
    const artifact = await readArtifact();
    expect(artifact.segments[0].textFinal).toBe("Tiểu Mỹ độc hành giang hồ");
  });
});

// ── Vòng iterate-until-fit (spec 04) ────────────────────────────────────────

describe("buildSubtitlesStage — iterate-until-fit (tối đa 3 attempt)", () => {
  // Window ngắn 3.5s → budget 70 (< ceiling 84): mọi text > budget mà ≤ 84
  // hợp lệ — vượt budget KHÔNG đụng guard ceiling, fallback min overshoot
  // reachable (default fixture 4.8s có budget 96 > 84 — mọi over-budget text
  // đều văng guard trước khi tới fallback).
  const shortTranscript = () =>
    transcriptOf([{ id: "seg-001", text: "小美去了江湖", start: 0.12, end: 3.62 }]); // dur 3.5s
  const shortCtx = (opts: CtxOpts = {}): Promise<StageContext> =>
    makeCtx({ ...opts, transcript: shortTranscript() });

  test("attempt 1 vượt → retry feedback số đo (attempt 2 khớp) → 2 calls, không flag", async () => {
    const over = "từ".repeat(36); // 72 > 70
    replies = [chunksOf(over), chunksOf("vừa bụng")];
    const ctx = await shortCtx({ stylePrompt: "x" });
    await buildSubtitlesStage.run(ctx);
    expect(callCount).toBe(2);
    expect(calls[1].user).toContain("KẾT QUẢ LẦN TRƯỚC (attempt 1)");
    expect(calls[1].user).toContain("✗ VƯỢT: 72/70 ký tự — rút nhẹ ~2 ký tự CHỈ từ từ đệm/intensifier");
    expect(calls[1].user).not.toContain("×0.9"); // budget giữ nguyên qua attempt
    const artifact = await readArtifact();
    expect(artifact.segments[0].textFinal).toBe("vừa bụng");
    expect(artifact.cues[0].flags).toEqual([]);
  });

  test("2 attempt vẫn vượt → attempt cuối trim-style → fit → 3 calls", async () => {
    const over = "từ".repeat(36);
    replies = [chunksOf(over), chunksOf(over), chunksOf("đủ khít")];
    const ctx = await shortCtx({ stylePrompt: "x" });
    await buildSubtitlesStage.run(ctx);
    expect(callCount).toBe(3);
    expect(calls[2].user).toContain("RÚT GỌN");
    expect(calls[2].user).toContain("[1] (72 ký tự — nhắm ≤ 70");
    const artifact = await readArtifact();
    expect(artifact.segments[0].textFinal).toBe("đủ khít");
  });

  test("cả 3 attempt đều vượt → fallback ít vượt nhất (min overshoot) — KHÔNG flag từ polish", async () => {
    // attempts 72 / 76 / 80 chars — best = 72 (ít vượt nhất; "ngắn nhất" = xóa nhiều ý)
    replies = [chunksOf("từ".repeat(36)), chunksOf("từ".repeat(38)), chunksOf("từ".repeat(40))];
    const ctx = await shortCtx({ stylePrompt: "x" });
    await buildSubtitlesStage.run(ctx);
    expect(callCount).toBe(3);
    const artifact = await readArtifact();
    expect(artifact.cues[0].text).toBe("từ".repeat(36)); // min overshoot giữ nguyên tới artifact
    // cps thật trên duration hiển thị: 72/4.0 = 18 < 20 → không flag (polish không tự gắn flag)
    expect(artifact.cues[0].flags).toEqual([]);
  });

  test("fallback min overshoot đo trên NFC + collapse (cùng cách đo fitOf) — whitespace thừa không thắng/thua hộ mặt chữ", async () => {
    // Budget 70, cả 3 attempt đều vượt (mọi mặt chữ trong (70, 84]). Attempt 1
    // mang 8 space thừa trên mặt chữ: raw 88 nhưng collapse còn 81 — ngắn nhất
    // thật; đo RAW thì attempt 3 (83) thắng sai. Đây pin: vòng fallback dùng
    // cùng phép đếm với fitOf.
    const spaced = `${"từ".repeat(20)}${" ".repeat(8)}${"từ".repeat(20)}`; // raw 88 → collapse 81
    replies = [chunksOf(spaced), chunksOf("từ".repeat(41)), chunksOf(`${"từ".repeat(41)}x`)]; // 82 / 83
    const ctx = await shortCtx({ stylePrompt: "x" });
    await buildSubtitlesStage.run(ctx);
    expect(callCount).toBe(3);
    const artifact = await readArtifact();
    // min overshoot trên mặt chữ: 81 < 82 < 83 → attempt 1 thắng dù raw dài nhất
    expect(artifact.cues[0].text).toBe(`${"từ".repeat(20)} ${"từ".repeat(20)}`);
  });

  test("textFinal > ceiling 84 (2×maxCharsPerLine) → stage error phase polish (không im lặng cue 3 dòng)", async () => {
    const huge = "từ".repeat(45); // 90 > 84
    replies = [chunksOf(huge), chunksOf(huge), chunksOf(huge)];
    const ctx = await makeCtx({ stylePrompt: "x" });
    const error = await buildSubtitlesStage.run(ctx).catch((e: unknown) => e);
    expect(phaseOf(error)).toBe("polish");
    expect((error as Error).message).toContain("vượt ceiling 84");
    await readFile(path.join(dirOf(), "subtitles.json")).then(
      () => expect.unreachable(),
      () => undefined,
    );
  });

  test("JSON hỏng hết attempt shape (2 mạng/call) → throw phase polish (HALT)", async () => {
    replyFn = () => ({ status: 200, body: chat("không phải json") });
    const ctx = await makeCtx({ stylePrompt: "x" });
    const error = await buildSubtitlesStage.run(ctx).catch((e: unknown) => e);
    expect(callCount).toBe(2); // LLM_SHAPE_ATTEMPTS 2 trong run
    expect(phaseOf(error)).toBe("polish");
  });

  test("multi segment + concurrency: hoàn thành sai thứ tự vẫn ghép đúng theo translation.json", async () => {
    // 10 chars/segment — non-tiny (segment-merge không gộp), 4s ≤ maxCueDuration
    const transcript = transcriptOf([
      { id: "seg-001", text: "一二三四五六七八九十", start: 0, end: 4 },
      { id: "seg-002", text: "一二三四五六七八九十", start: 4, end: 8 },
    ]);
    // Literal unique (token lạ) — match literal thật trong prompt, không dính
    // generic word tiếng Việt trong boilerplate mandate
    replyFn = (_call, user) =>
      user.includes("UNO") ? chunksOf("MỘT") : chunksOf("HAI");
    delays = [30, 0]; // call 1 (seg-001) xong SAU call 2 (seg-002)
    const ctx = await makeCtx({
      transcript,
      translation: [
        { segmentId: "seg-001", literal: "UNO" },
        { segmentId: "seg-002", literal: "DOS" },
      ],
      stylePrompt: "x",
    });
    await buildSubtitlesStage.run(ctx);
    expect(callCount).toBe(2);
    const artifact = await readArtifact();
    expect(artifact.segments.map((s) => s.id)).toEqual(["seg-001", "seg-002"]);
    expect(artifact.segments[0].textFinal).toBe("MỘT");
    expect(artifact.segments[1].textFinal).toBe("HAI");
    expect(artifact.cues.map((c) => c.id)).toEqual(["cue-001", "cue-002"]); // đánh số toàn cục theo thứ tự segment
    expect(artifact.cues[0].segmentId).toBe("seg-001");
    expect(artifact.cues[1].segmentId).toBe("seg-002");
  });
});

// ── Chunker wiring — split-first + LLM split + synthesize words ─────────────

describe("buildSubtitlesStage — chunk split-first (chunker + LLM split)", () => {
  test("LLM split [br] hợp lệ → map word indices → 2 cues tại ranh giới cắt", async () => {
    // 29 words (30 chars incl '。') không punct dùng được, > FRAG_MERGED_MAX_CHARS
    // → flagged overCapNoPunct → LLM split; words[i] = [i×0.1, (i+1)×0.1]
    const text = "原本雄浑至极的气息此刻已然变得紊乱不堪状态持续恶化到了极点。";
    const words = zhUnitWords(text);
    const transcript = transcriptOf([
      { id: "seg-001", text, start: 0, end: 2, words },
    ]);
    // option1: [br] trước word 12 — pieces 12|17 chars ≤ cap 19 và đều > 8
    // (không dính fragment merge ngược) + khác boundary mechanical 15|15
    const spaced = (ws: TranscriptWord[]) => ws.map((w) => w.text + (w.punctuation ?? "")).join(" ");
    const option1 = `${spaced(words.slice(0, 12))} [br] ${spaced(words.slice(12))}`;
    replyFn = (_call, user) =>
      user.includes("[br]") ? splitOf(option1, "lệch nguyên văn không khớp") : chunksOf("khí tức", "hỗn loạn");
    const ctx = await makeCtx({
      transcript,
      translation: [{ segmentId: "seg-001", literal: "x" }],
      stylePrompt: "x",
    });
    await buildSubtitlesStage.run(ctx);
    expect(callCount).toBe(2); // 1 split + 1 polish (fit ngay)
    const artifact = await readArtifact();
    expect(artifact.cues).toHaveLength(2);
    expect(artifact.cues[0].text).toBe("khí tức");
    expect(artifact.cues[1].text).toBe("hỗn loạn");
    // windows word-anchor từ pieces: piece1 [0, 1.2], piece2 [1.2, 2.9] (29 words × 0.1)
    expect(artifact.cues[0].start).toBeCloseTo(0, 9);
    expect(artifact.cues[0].end).toBeCloseTo(1.12, 9); // nextStart − gap 0.08
    expect(artifact.cues[1].start).toBeCloseTo(1.2, 9);
    expect(artifact.cues[1].end).toBeCloseTo(3.4, 9); // max(2.9 + 0.5, 1.2 + 0.833)
  });

  test("LLM split hỏng validate (xáo nguyên văn) → mechanical fallback proportional", async () => {
    const text = "原本雄浑至极的气息此刻已然变得紊乱不堪状态持续恶化到了极点。";
    const words = zhUnitWords(text);
    const transcript = transcriptOf([{ id: "seg-001", text, start: 0, end: 2, words }]);
    replyFn = (_call, user) =>
      user.includes("[br]")
        ? splitOf("lệch nguyên văn", "cũng lệch luôn")
        : chunksOf("khí tức", "hỗn loạn");
    const ctx = await makeCtx({
      transcript,
      translation: [{ segmentId: "seg-001", literal: "x" }],
      stylePrompt: "x",
    });
    await buildSubtitlesStage.run(ctx);
    expect(callCount).toBe(2);
    expect(logs.some((l) => l.includes("hỏng validate → mechanical fallback"))).toBe(true);
    const artifact = await readArtifact();
    // mechanical = cùng đường lab: pieces 10|10 chars — 2 cues
    expect(artifact.cues).toHaveLength(2);
    const expectPieces = mechanicalSplitChunk(
      { text, wordRange: [0, words.length - 1], window: { start: 0, end: 2 }, charBudgetVi: 0, overCapNoPunct: true },
      words,
      { maxCueDuration: 7, minCueDuration: 0.833, cps: 20 },
    );
    expect(artifact.cues.map((c) => c.segmentId)).toEqual(["seg-001", "seg-001"]);
    expect(expectPieces).toHaveLength(2); // khớp layout mechanical (10|10)
  });

  test("segment thiếu words[] → synthesizeWords (cắt punct trên text, timing proportional)", async () => {
    const text = "一二三四五六七八九十一二三四五六七八，一二三四五六七八九。"; // 29 chars, punct ×2
    const transcript = transcriptOf([{ id: "seg-001", text, start: 1, end: 3, words: [] }]);
    // chunk2 '一二三四五六七八九。' 10 chars — fragment merge KHÔNG gộp được
    // (19+10=29 > FRAG_MERGED_MAX_CHARS 28); budget 13 — text 4 ký tự ≤ budget
    replyFn = (_call, user) =>
      user.includes("[br]")
        ? splitOf("lệch", "lệch nữa")
        : chunksOf("mười tám ký tự đầu", "khét");
    const ctx = await makeCtx({
      transcript,
      translation: [{ segmentId: "seg-001", literal: "x" }],
      stylePrompt: "x",
    });
    await buildSubtitlesStage.run(ctx);
    expect(callCount).toBe(1); // không flagged — chỉ polish, fit attempt 1
    const artifact = await readArtifact();
    expect(artifact.cues).toHaveLength(2); // cắt tại comma 19 chars như words thật
    // windows proportional theo ký tự synthesized: token1 = 19/29 × 2s
    expect(artifact.cues[0].start).toBeCloseTo(1, 9);
    expect(artifact.cues[0].end).toBeCloseTo(1 + (2 * 19) / 29 - 0.08, 5); // nextStart − gap
    expect(artifact.cues[1].start).toBeCloseTo(1 + (2 * 19) / 29, 9);
    // speechEnd arm thắng: speechEnd + 0.5 = 3.5 > start2 + 0.833 ≈ 3.143
    expect(artifact.cues[1].end).toBeCloseTo(3.5, 9);
  });
});

// ── Fail — đúng phase, không ghi artifact nửa vời ───────────────────────────

describe("buildSubtitlesStage — fail phase chunk", () => {
  test("translation.json thiếu → throw phase chunk", async () => {
    const ctx = await makeCtx();
    await rm(path.join(dirOf(), "translation.json"), { force: true });
    const error = await buildSubtitlesStage.run(ctx).catch((e: unknown) => e);
    expect(phaseOf(error)).toBe("chunk");
  });

  test("transcript.json thiếu → throw phase chunk", async () => {
    const ctx = await makeCtx();
    await rm(path.join(dirOf(), "transcript.json"), { force: true });
    const error = await buildSubtitlesStage.run(ctx).catch((e: unknown) => e);
    expect(phaseOf(error)).toBe("chunk");
  });

  test("metadata.json thiếu / fps xấu → throw phase chunk (fps cho gap 2 frames)", async () => {
    const ctx = await makeCtx({ metadata: { duration: 0, fps: 0 } });
    const error = await buildSubtitlesStage.run(ctx).catch((e: unknown) => e);
    expect(phaseOf(error)).toBe("chunk");
  });

  test("terms.json thiếu → throw phase chunk (input contract đóng băng)", async () => {
    const ctx = await makeCtx();
    await rm(path.join(dirOf(), "terms.json"), { force: true });
    const error = await buildSubtitlesStage.run(ctx).catch((e: unknown) => e);
    expect(phaseOf(error)).toBe("chunk");
  });

  test("translation segmentId không khớp transcript → throw phase chunk", async () => {
    const ctx = await makeCtx({ translation: [{ segmentId: "seg-999", literal: "x" }] });
    const error = await buildSubtitlesStage.run(ctx).catch((e: unknown) => e);
    expect(phaseOf(error)).toBe("chunk");
  });

  test("provider null + có segment → throw phase polish (mọi segment đều cần LLM)", async () => {
    const ctx = await makeCtx({ provider: null });
    const error = await buildSubtitlesStage.run(ctx).catch((e: unknown) => e);
    expect(phaseOf(error)).toBe("polish");
  });

  test("segment rỗng text + không words → throw phase chunk (transcript anomaly)", async () => {
    const ctx = await makeCtx({
      transcript: transcriptOf([{ id: "seg-001", text: "", start: 0, end: 2, words: [] }]),
      translation: [{ segmentId: "seg-001", literal: "x" }],
    });
    const error = await buildSubtitlesStage.run(ctx).catch((e: unknown) => e);
    expect(phaseOf(error)).toBe("chunk");
  });
});

// ── Edge: transcript rỗng ───────────────────────────────────────────────────

describe("buildSubtitlesStage — transcript rỗng", () => {
  test("0 segment → artifact {segments: [], cues: []} + vi.srt rỗng, không cần provider", async () => {
    const ctx = await makeCtx({
      transcript: { language: "zh", duration: 0, segments: [] },
      translation: [],
      provider: null,
    });
    await buildSubtitlesStage.run(ctx);
    expect(phases).toEqual(["chunk", "polish", "timing", "serialize"]);
    const artifact = await readArtifact();
    expect(artifact).toEqual({ segments: [], cues: [] });
    expect(await readSrt()).toBe("");
    expect(callCount).toBe(0);
  });
});

// ── Stage golden — data thật project 08a61737 (11 segments, 25 cues) ────────

describe("stage golden — 11 segments thật + textFinal lab (08a61737)", () => {
  // Mock: split prompt ([br]) → options lệch nguyên văn → mechanical fallback
  // (cùng đường lab 04); polish prompt (batch/retry/trim — trim KHÔNG có
  // literal) → match segment qua CHUNK TEXT ĐẦU (mọi variant prompt đều liệt
  // kê nguyên văn chunk) → {"chunks": textFinals của group}.
  const SPLIT_INVALID = splitOf("lệch nguyên văn", "cũng lệch luôn");

  // Layout như stage (dub-quality 10): groupTinySegments gộp segment mảnh
  // (seg-004 "杀意归一。" + seg-008 "该死！" về câu trước → 11 → 9 group) →
  // chunk → skip resolve flagged ≤ FRAG_MERGED_MAX_CHARS → merge ngắn SAU.
  const CHUNK_CONS = { maxCueDuration: 7, minCueDuration: 0.833, cps: 20 };
  const layoutOfGroup = (group: SegmentGroup): ZhChunk[] => {
    const source = mergeGroupSegments(group);
    const words = source.words ?? [];
    const resolved = chunkZhSegment(source, CHUNK_CONS).flatMap((c) =>
      c.overCapNoPunct && charLen(c.text) > FRAG_MERGED_MAX_CHARS
        ? mechanicalSplitChunk(c, words, CHUNK_CONS)
        : [c],
    );
    return mergeShortChunks(resolved, CHUNK_CONS);
  };
  const groups = groupTinySegments(REAL_SEGMENTS);
  const layouts = new Map(groups.map((g) => [g.segmentId, layoutOfGroup(g)] as const));
  // textFinals lab theo group — keyed theo segment đầu, slice theo số chunk
  // layout mới (group gộp dùng textFinal của segment chính)
  const textsOfGroup = (segId: string) => REAL_TEXT_FINALS[segId].slice(0, layouts.get(segId)!.length);
  const firstChunkText = new Map(groups.map((g) => [g.segmentId, layouts.get(g.segmentId)![0]!.text] as const));
  const firstTexts = [...firstChunkText.values()];
  for (const a of firstTexts) {
    for (const b of firstTexts) {
      if (a !== b && b.includes(a)) throw new Error(`chunk đầu "${a}" là substring của "${b}"`);
    }
  }

  const segOfChunks = (user: string): string | null => {
    for (const [segId, text] of firstChunkText) {
      if (user.includes(text)) return segId;
    }
    return null;
  };

  test("18 cues, ranh giới cue = ranh giới chunk, không đè chéo segment, flags CPS chỉ cue dày", async () => {
    replyFn = (_call, user) => {
      if (user.includes("[br]")) return SPLIT_INVALID;
      const segId = segOfChunks(user);
      if (!segId) throw new Error(`mock không map được segment cho prompt: ${user.slice(0, 80)}`);
      return chunksOf(...textsOfGroup(segId));
    };
    const ctx = await makeCtx({
      transcript: {
        language: "zh",
        duration: 60, // metadata thật 08a61737 (timing-lab: fps 30, duration 60)
        segments: REAL_SEGMENTS,
      },
      translation: REAL_SEGMENTS.map((s) => ({ segmentId: s.id, literal: REAL_LITERALS[s.id] })),
      metadata: { duration: 60, fps: 30 }, // metadata thật 08a61737 (timing-lab)
      stylePrompt: null,
    });
    await buildSubtitlesStage.run(ctx);

    const artifact = await readArtifact();
    expect(artifact.segments).toHaveLength(9); // tiny-segment merge: seg-004 + seg-008 về group trước
    expect(artifact.segments.map((s) => s.id)).toEqual(groups.map((g) => g.segmentId));
    expect(artifact.cues).toHaveLength(18); // cùng layout group (chunk → merge, lead-in gộp seg-001/seg-006)
    expect(artifact.cues.map((c) => c.id)).toEqual(
      Array.from({ length: 18 }, (_, i) => `cue-${String(i + 1).padStart(3, "0")}`),
    );

    // textFinal per cue khớp lab theo thứ tự group; segment textFinal = join ' '
    const expectedCueTexts = groups.flatMap((g) => textsOfGroup(g.segmentId));
    expect(artifact.cues.map((c) => c.text)).toEqual(expectedCueTexts);
    for (const seg of artifact.segments) {
      expect(seg.textFinal).toBe(textsOfGroup(seg.id).join(" "));
    }

    // Ranh giới cue = ranh giới chunk (split-first): cue cuối mỗi group kết
    // thúc clause punctuation (cắt meaning-right của chunker)
    const zhSentenceEnd = /[。！？…；]$/;
    for (const seg of artifact.segments) {
      const last = artifact.cues.filter((c) => c.segmentId === seg.id).at(-1);
      expect(zhSentenceEnd.test(REAL_SEGMENTS.find((s) => s.id === seg.id)!.text)).toBe(true);
      expect(last).toBeDefined();
    }

    // Không đè chéo — toàn cục (bug gốc 8 đè → 0)
    for (let i = 1; i < artifact.cues.length; i++) {
      expect(artifact.cues[i - 1].end).toBeLessThanOrEqual(artifact.cues[i].start);
    }

    // Flags: chỉ 2 CPS_VIOLATION (term-dense thật, cps thực > 20 — dub-quality
    // 10 merge khử 1 flag lab 04); 0 flag khác
    const flagged = artifact.cues.filter((c) => c.flags.length > 0);
    expect(flagged).toHaveLength(2);
    for (const cue of flagged) {
      expect(cue.flags).toEqual(["CPS_VIOLATION"]);
      const cps = charLen(cue.text) / Math.max(cue.end - cue.start, 0.001);
      expect(cps).toBeGreaterThan(20);
    }

    // lines render-ready ≤ 2 dòng ≤ 42 chars
    for (const cue of artifact.cues) {
      expect(cue.lines.length).toBeLessThanOrEqual(2);
      for (const line of cue.lines) expect(charLen(line)).toBeLessThanOrEqual(42);
    }

    // vi.srt: 18 blocks
    const srt = await readSrt();
    expect(srt).toContain("18\r\n");
    expect(srt).toContain("00:00:57,510 --> 00:01:00,000"); // cue cuối [57.51 → 60]
    // flagged ≤ FRAG_MERGED_MAX_CHARS skip resolve (dub-quality 10) — không còn
    // đường mechanical trong fixture này
    expect(logs.some((l) => l.includes("mechanical fallback"))).toBe(false);
  });
});
