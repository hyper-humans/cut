// Tests stage build_subtitles (ticket 06 — spec pipeline-step-spec §4.6,
// revise translate-quality 05): 5 phases prepare → polish → split → timing →
// serialize; polish LUÔN chạy — MỌI Segment = 1 LLM call (fast-path ĐÃ BỎ —
// spy qua mock server đếm request); prompt mang mandate expressiveness + Free
// Rules + Hán Việt Policy (zh→vi) + Theme; polish maxAttempts 2 (backoff) →
// stage fail phase 'polish'; vượt budget → 1 retry chặt hơn; vẫn vượt → flag
// CPS_VIOLATION KHÔNG cắt từ bằng code; validate marks LLM (đúng n + ≤ ceiling)
// hụt/vi phạm → DP repair; artifact subtitles.json đúng shape chốt + vi.srt
// lần đầu. Mock LLM Bun.serve — phần stage-level không đụng DB (ctx dựng tay).
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import {
  DEFAULT_GLOBAL_CONFIG,
  resolveProjectConfig,
  type ProviderEntry,
  type ResolvedProjectConfig,
} from "@api/config/global-config";
import type { StageContext } from "@api/pipeline/engine";
import type { SubtitlesFile, TermEntry, Transcript, TranscriptWord } from "@api/pipeline/types";
import { buildPolishPrompt, buildSubtitlesStage } from "@api/pipeline/stages/build-subtitles";

// ── Mock LLM server ─────────────────────────────────────────────────────────

interface MockCall {
  system: string;
  user: string;
}

let replies: Array<{ status: number; body: unknown }> | null = null;
let replyFn: ((call: number, user: string) => { status: number; body: unknown }) | null = null;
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
  replies = null;
  replyFn = null;
  delays = [];
});

const chat = (content: string) => ({ choices: [{ message: { role: "assistant", content } }] });
const finalOf = (textFinal: string) => ({ status: 200, body: chat(JSON.stringify({ textFinal })) });

// ── Fixtures ────────────────────────────────────────────────────────────────

const wordsBetween = (start: number, end: number, count = 4): TranscriptWord[] =>
  Array.from({ length: count }, (_, i) => ({
    text: `w${i}`,
    start: start + ((end - start) * i) / count,
    end: start + ((end - start) * (i + 1)) / count,
    punctuation: "",
    confidence: 1.0,
  }));

const transcriptOf = (
  segments: Array<{ id: string; text: string; start: number; end: number }>,
): Transcript => ({
  language: "zh",
  duration: segments.at(-1)?.end ?? 0,
  segments: segments.map((s) => ({
    id: s.id,
    start: s.start,
    end: s.end,
    text: s.text,
    speakerId: null,
    words: wordsBetween(s.start, s.end),
  })),
});

// Fixture resolve thật (ticket 05 — sections đầy đủ từ CODE defaults)
const configOf = (
  provider: ProviderEntry | null,
  stylePrompt: string | null = null,
): ResolvedProjectConfig => ({
  ...resolveProjectConfig(DEFAULT_GLOBAL_CONFIG, { config: null }),
  providerName: provider?.name ?? null,
  provider,
  voice: "v",
  stylePrompt,
});

const entry = (concurrency = 2): ProviderEntry => ({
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
  translation?: Array<{ segmentId: string; textLiteral: string }>;
  terms?: TermEntry[];
  metadata?: { duration: number; fps: number };
  provider?: ProviderEntry | null;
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
      JSON.stringify({ segments: [{ segmentId: "seg-001", textLiteral: "Tiểu Mỹ đến giang hồ" }] }),
    );
  }
  if (opts.terms !== undefined) {
    await writeFile(
      path.join(dir, "terms.json"),
      JSON.stringify({ version: 1, entries: opts.terms }),
    );
  } else {
    await writeFile(path.join(dir, "terms.json"), JSON.stringify({ version: 1, entries: [] }));
  }
  // theme.json — Theme inject mọi polish call (translate-quality 05); thiếu →
  // stage fail phase prepare (HALT)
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

// ── Polish luôn chạy — fast-path ĐÃ BỎ (translate-quality 05) ───────────────

describe("buildSubtitlesStage — polish luôn chạy (fast-path đã bỏ)", () => {
  test("Segment khít charBudget KHÔNG stylePrompt vẫn qua LLM polish (fake transport thấy call)", async () => {
    replies = [finalOf("Tiểu Mỹ một mình bước vào giang hồ")];
    const ctx = await makeCtx({}); // textLiteral 20 ký tự ≤ charBudget 73, stylePrompt null
    await buildSubtitlesStage.run(ctx);
    expect(callCount).toBe(1); // spy: polish chạy cả khi khít budget
    expect(phases).toEqual(["prepare", "polish", "split", "timing", "serialize"]);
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
    // vi.srt lần đầu sinh trong build_subtitles — shape không đổi
    const srt = await readSrt();
    expect(srt).toContain("1\r\n");
    expect(srt).toContain("Tiểu Mỹ một mình bước vào giang hồ");
  });

  test("textLiteral NFD → textFinal NFC (qua polish LLM — parseTextFinal normalize)", async () => {
    const nfd = "Tiểu Mỹ đến giang hồ".normalize("NFD");
    replies = [finalOf("Tiểu Mỹ đến giang hồ".normalize("NFD"))]; // LLM trả NFD cũng được NFC
    const ctx = await makeCtx({ translation: [{ segmentId: "seg-001", textLiteral: nfd }] });
    await buildSubtitlesStage.run(ctx);
    const artifact = await readArtifact();
    expect(artifact.segments[0].textFinal).toBe("Tiểu Mỹ đến giang hồ");
    expect(callCount).toBe(1);
  });

  test("textLiteral vượt charBudget mà stylePrompt rỗng → vẫn gọi LLM", async () => {
    const long = "từ".repeat(40); // 80 ký tự > 73
    replies = [finalOf("ngắn")];
    const ctx = await makeCtx({ translation: [{ segmentId: "seg-001", textLiteral: long }] });
    await buildSubtitlesStage.run(ctx);
    expect(callCount).toBe(1);
    const artifact = await readArtifact();
    expect(artifact.segments[0].textFinal).toBe("ngắn");
  });

  test("theme.json thiếu → throw phase prepare (HALT — Theme bắt buộc mọi polish call)", async () => {
    const ctx = await makeCtx();
    await rm(path.join(dirOf(), "theme.json"), { force: true });
    const error = await buildSubtitlesStage.run(ctx).catch((e: unknown) => e);
    expect(phaseOf(error)).toBe("prepare");
    await readFile(path.join(dirOf(), "subtitles.json")).then(
      () => expect.unreachable(),
      () => undefined,
    );
  });
});

// ── Pure seam — buildPolishPrompt (mandate + modules + ràng buộc giữ nguyên) ─

describe("buildPolishPrompt", () => {
  const baseInput = {
    sourceLanguage: "zh",
    targetLanguage: "vi",
    zhText: "小美去了江湖",
    textLiteral: "Tiểu Mỹ đến giang hồ",
    theme: "Võ hiệp cổ trang",
    stylePrompt: null,
    charBudget: 73,
    maxCueChars: 84,
    hits: [],
  };

  test("mandate expressiveness — reflect trên textLiteral: calque/cứng/word-by-word + ưu tiên tự nhiên", () => {
    const prompt = buildPolishPrompt(baseInput);
    expect(prompt).toContain("MANDATE EXPRESSIVENESS");
    expect(prompt).toContain("calque");
    expect(prompt).toContain("word-by-word");
    expect(prompt).toContain("giữ liên từ, giữ intensifier nhẹ");
    // input vẫn hiện diện đầy đủ
    expect(prompt).toContain("小美去了江湖");
    expect(prompt).toContain("Tiểu Mỹ đến giang hồ");
  });

  test("Free Rules + Hán Việt Policy (đúng zh→vi) + Theme có mặt trong prompt", () => {
    const prompt = buildPolishPrompt(baseInput);
    expect(prompt).toContain("### Rules for the Free Translation");
    expect(prompt).toContain("### Hán Việt (Sino-Vietnamese) Rendering Policy");
    expect(prompt).toContain("Theme (tóm tắt nội dung video");
    expect(prompt).toContain("Võ hiệp cổ trang");
  });

  test("cặp khác zh→vi → không Policy; Free Rules vẫn có, generalize theo target", () => {
    const prompt = buildPolishPrompt({ ...baseInput, sourceLanguage: "en", targetLanguage: "ja" });
    expect(prompt).not.toContain("Hán Việt");
    expect(prompt).toContain("### Rules for the Free Translation");
    expect(prompt).toContain("fluent Japanese");
  });

  test("ràng buộc Write-to-fit giữ nguyên: charBudget + tighter + stylePrompt + hits + marks \\n + JSON shape", () => {
    const prompt = buildPolishPrompt({
      ...baseInput,
      stylePrompt: "giọng hài hước",
      charBudget: 65,
      tighter: true,
      hits: [{ word: "江湖", vi: "giang hồ" }],
    });
    expect(prompt).toContain("CHAR BUDGET TỐI ĐA: 65 ký tự");
    expect(prompt).toContain("BẢN TRƯỚC VẪN QUÁ 65 ký tự");
    expect(prompt).toContain("Style (bắt buộc theo): giọng hài hước");
    expect(prompt).toContain("- 江湖 = giang hồ");
    expect(prompt).toContain("dài hơn 84 ký tự");
    expect(prompt).toContain('{"textFinal"');
  });

  test("theme rỗng → không section Theme (defensive — executor HALT khi artifact thiếu)", () => {
    const prompt = buildPolishPrompt({ ...baseInput, theme: "   " });
    expect(prompt).not.toContain("Theme (tóm tắt nội dung video");
  });
});

// ── Polish qua LLM ──────────────────────────────────────────────────────────

describe("buildSubtitlesStage — polish (1 call/segment, maxAttempts 2)", () => {
  test("stylePrompt non-empty → 1 call; prompt chứa nguyên văn zh + textLiteral + style + charBudget + hits", async () => {
    replies = [finalOf("Tiểu Mỹ độc hành giang hồ")];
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
    expect(calls[0].user).toContain("小美去了江湖"); // nguyên văn zh
    expect(calls[0].user).toContain("Tiểu Mỹ đến giang hồ"); // textLiteral
    expect(calls[0].user).toContain("giọng hài hước"); // stylePrompt
    expect(calls[0].user).toContain("73"); // charBudget
    expect(calls[0].user).toContain("- 小美 = Tiểu Mỹ"); // termbase hits
    expect(calls[0].user).toContain("- 江湖 = giang hồ");
    expect(calls[0].user).not.toContain("Đoạn Dự"); // không hit → không inject
    const artifact = await readArtifact();
    expect(artifact.segments[0].textFinal).toBe("Tiểu Mỹ độc hành giang hồ");
  });

  test("prompt Polish mang mandate expressiveness + Free Rules + Hán Việt Policy (zh→vi) + Theme", async () => {
    replies = [finalOf("Tiểu Mỹ độc hành giang hồ")];
    const ctx = await makeCtx({ theme: "Võ hiệp cổ trang, giọng kể hào hùng." });
    await buildSubtitlesStage.run(ctx);
    expect(callCount).toBe(1);
    expect(calls[0].system).toContain("expressiveness");
    expect(calls[0].user).toContain("MANDATE EXPRESSIVENESS");
    expect(calls[0].user).toContain("calque");
    expect(calls[0].user).toContain("giữ liên từ, giữ intensifier nhẹ");
    expect(calls[0].user).toContain("### Rules for the Free Translation");
    expect(calls[0].user).toContain("### Hán Việt (Sino-Vietnamese) Rendering Policy"); // zh→vi
    expect(calls[0].user).toContain("Võ hiệp cổ trang, giọng kể hào hùng."); // Theme inject
  });

  test("JSON hỏng hết attempt → đúng 2 attempt rồi throw phase polish (HALT)", async () => {
    replyFn = () => ({ status: 200, body: chat("không phải json") });
    const ctx = await makeCtx({ stylePrompt: "x" });
    const error = await buildSubtitlesStage.run(ctx).catch((e: unknown) => e);
    expect(callCount).toBe(2); // maxAttempts 2 — polish retry 2 trong run
    expect(phaseOf(error)).toBe("polish");
    await readFile(path.join(dirOf(), "subtitles.json")).then(
      () => expect.unreachable(),
      () => undefined,
    );
  });

  test("multi segment + concurrency: hoàn thành sai thứ tự vẫn ghép đúng segmentId", async () => {
    const transcript = transcriptOf([
      { id: "seg-001", text: "一", start: 0, end: 4 },
      { id: "seg-002", text: "二", start: 4, end: 8 },
    ]);
    replyFn = (_call, user) => finalOf(user.includes("một") ? "MỘT" : "HAI");
    delays = [30, 0]; // call 1 (seg-001) xong SAU call 2 (seg-002)
    const ctx = await makeCtx({
      transcript,
      translation: [
        { segmentId: "seg-001", textLiteral: "một" },
        { segmentId: "seg-002", textLiteral: "hai" },
      ],
      stylePrompt: "x",
    });
    await buildSubtitlesStage.run(ctx);
    expect(callCount).toBe(2);
    const artifact = await readArtifact();
    expect(artifact.segments.map((s) => s.id)).toEqual(["seg-001", "seg-002"]);
    // ghép theo segmentId (không theo thứ tự hoàn thành)
    expect(artifact.segments[0].textFinal).toBe("MỘT");
    expect(artifact.segments[1].textFinal).toBe("HAI");
  });
});

// ── Budget retry chặt hơn + CPS_VIOLATION ───────────────────────────────────

describe("buildSubtitlesStage — vượt budget: 1 retry chặt hơn; vẫn vượt → CPS_VIOLATION", () => {
  // charBudget 73; 80 ký tự > 73 → retry budget floor(73 × 0.9) = 65
  test("lần 1 vượt → gọi lại với budget chặt hơn → bản 2 vừa → không flag", async () => {
    const long = "từ".repeat(40); // 80
    replies = [finalOf(long), finalOf("vừa bụng")];
    const ctx = await makeCtx({ stylePrompt: "x" });
    await buildSubtitlesStage.run(ctx);
    expect(callCount).toBe(2);
    expect(calls[1].user).toContain("65"); // floor(73 × 0.9)
    const artifact = await readArtifact();
    expect(artifact.segments[0].textFinal).toBe("vừa bụng");
    expect(artifact.cues[0].flags).toEqual([]);
  });

  test("vẫn vượt sau retry → giữ nguyên text (không cắt từ bằng code) + flag CPS_VIOLATION", async () => {
    const long = "từ".repeat(40); // 80 — giữ nguyên tới artifact
    replies = [finalOf(long), finalOf(long)];
    const ctx = await makeCtx({ stylePrompt: "x" });
    await buildSubtitlesStage.run(ctx);
    expect(callCount).toBe(2);
    const artifact = await readArtifact();
    expect(artifact.segments[0].textFinal).toBe(long);
    expect([...artifact.segments[0].textFinal].length).toBe(80); // không cắt
    expect(artifact.cues[0].flags).toContain("CPS_VIOLATION");
  });
});

// ── Cue split: marks LLM + DP repair ────────────────────────────────────────

describe("buildSubtitlesStage — cue split (marks LLM, DP repair, line split)", () => {
  // p1 = 50 codepoint, p2 = 17 → textFinal 68 (≤ 84); window 10s → n = max(1, 2) = 2
  const longLiteral = "hoa sen nở trắng khoăng sông này đã ba mùa xuân rồi các cụ vẫn kể vậy";
  const p1 = "hoa sen nở trắng khoăng sông này đã ba mùa xuân rồi";
  const p2 = "các cụ vẫn kể vậy";

  test("marks hợp lệ (đúng n, ≤ ceiling) → cues đúng theo marks + line split ≤ 42", async () => {
    const transcript = transcriptOf([{ id: "seg-001", text: "长", start: 0, end: 10 }]);
    replies = [finalOf(`${p1}\n${p2}`)];
    const ctx = await makeCtx({
      transcript,
      translation: [{ segmentId: "seg-001", textLiteral: longLiteral }],
      stylePrompt: "x",
    });
    await buildSubtitlesStage.run(ctx);
    const artifact = await readArtifact();
    expect(artifact.cues).toHaveLength(2);
    expect(artifact.cues[0].text).toBe(p1);
    expect(artifact.cues[1].text).toBe(p2);
    // line split per cue: p1 = 50 > 42 → 2 dòng, join khớp text
    expect(artifact.cues[0].lines.join(" ")).toBe(p1);
    for (const line of artifact.cues[0].lines) expect([...line].length).toBeLessThanOrEqual(42);
    expect(artifact.cues[1].lines).toEqual([p2]); // 17 ≤ 42 → 1 dòng
    // timeBudget = window word đầu→cuối
    expect(artifact.segments[0].timeBudget).toBe(10);
  });

  test("marks hụt (count ≠ n) → DP repair: số cue = n, re-ghép khớp text", async () => {
    const transcript = transcriptOf([{ id: "seg-001", text: "长", start: 0, end: 10 }]);
    // 3 marks khi n = 2 → invalid → DP fallback
    replies = [finalOf(`${p1}\n${p2}\nthừa`)];
    const ctx = await makeCtx({
      transcript,
      translation: [{ segmentId: "seg-001", textLiteral: longLiteral }],
      stylePrompt: "x",
    });
    await buildSubtitlesStage.run(ctx);
    const artifact = await readArtifact();
    expect(artifact.cues).toHaveLength(2);
    const rejoined = artifact.cues.map((c) => c.text).join(" ");
    expect(rejoined).toBe(`${p1} ${p2} thừa`);
  });

  test("cue > 42 chars → line split 2 dòng ≤ 42 (render-ready)", async () => {
    // textFinal 52 ký tự > 42 → 2 dòng; window 6s → n = 1
    const text = "một hai ba bốn năm sáu bảy tám chín mười mười một hai ba";
    const transcript = transcriptOf([{ id: "seg-001", text: "长", start: 0, end: 6 }]);
    replies = [finalOf(text)];
    const ctx = await makeCtx({
      transcript,
      translation: [{ segmentId: "seg-001", textLiteral: text }],
      stylePrompt: "x",
    });
    await buildSubtitlesStage.run(ctx);
    const artifact = await readArtifact();
    expect(artifact.cues).toHaveLength(1);
    const lines = artifact.cues[0].lines;
    expect(lines).toHaveLength(2);
    for (const line of lines) expect([...line].length).toBeLessThanOrEqual(42);
    expect(lines.join(" ")).toBe(text);
  });

  test("timing multi-cue proportional + gap 2 frames (fps 25) + cps per cue", async () => {
    const transcript = transcriptOf([{ id: "seg-001", text: "长", start: 2, end: 12 }]);
    replies = [finalOf(`${p1}\n${p2}`)];
    const ctx = await makeCtx({
      transcript,
      translation: [{ segmentId: "seg-001", textLiteral: longLiteral }],
      stylePrompt: "x",
    });
    await buildSubtitlesStage.run(ctx);
    const artifact = await readArtifact();
    const [c1, c2] = artifact.cues;
    // window [2, 12] = 10s; chars cue1 51 / cue2 17 (share 51/68) → start2 = 9.5
    expect(c1.start).toBeCloseTo(2, 6);
    expect(c2.start).toBeCloseTo(2 + 10 * (51 / 68), 6);
    // c1 end cơ sở = start2 − gap 0.08 = 9.42 → ceiling start1 + maxCueDuration = 9 bite
    expect(c1.end).toBe(9);
    expect(c1.flags).toEqual([]); // clamp không flag
    expect(c2.end).toBeCloseTo(12.5, 6); // max(12 + 0.5, start2 + 0.625); ceiling min(·, ·, 14, 120)
    expect(c1.cps).toBeGreaterThan(0);
    expect(Number.isFinite(c2.cps)).toBe(true);
  });
});

// ── Fail — đúng phase, không ghi artifact nửa vời ───────────────────────────

describe("buildSubtitlesStage — fail phase prepare", () => {
  test("translation.json thiếu → throw phase prepare", async () => {
    const ctx = await makeCtx();
    await rm(path.join(dirOf(), "translation.json"), { force: true });
    const error = await buildSubtitlesStage.run(ctx).catch((e: unknown) => e);
    expect(phaseOf(error)).toBe("prepare");
  });

  test("transcript.json thiếu → throw phase prepare", async () => {
    const ctx = await makeCtx();
    await rm(path.join(dirOf(), "transcript.json"), { force: true });
    const error = await buildSubtitlesStage.run(ctx).catch((e: unknown) => e);
    expect(phaseOf(error)).toBe("prepare");
  });

  test("metadata.json thiếu / fps xấu → throw phase prepare (fps cho gap 2 frames)", async () => {
    const ctx = await makeCtx({ metadata: { duration: 0, fps: 0 } });
    const error = await buildSubtitlesStage.run(ctx).catch((e: unknown) => e);
    expect(phaseOf(error)).toBe("prepare");
  });

  test("terms.json thiếu → throw phase prepare (input contract spec §4.6)", async () => {
    const ctx = await makeCtx();
    await rm(path.join(dirOf(), "terms.json"), { force: true });
    const error = await buildSubtitlesStage.run(ctx).catch((e: unknown) => e);
    expect(phaseOf(error)).toBe("prepare");
  });

  test("translation segmentId không khớp transcript → throw phase prepare", async () => {
    const ctx = await makeCtx({ translation: [{ segmentId: "seg-999", textLiteral: "x" }] });
    const error = await buildSubtitlesStage.run(ctx).catch((e: unknown) => e);
    expect(phaseOf(error)).toBe("prepare");
  });

  test("provider null → throw phase polish (mọi segment đều cần LLM — fast-path đã bỏ)", async () => {
    const ctx = await makeCtx({ provider: null });
    const error = await buildSubtitlesStage.run(ctx).catch((e: unknown) => e);
    expect(phaseOf(error)).toBe("polish");
  });
});

// ── Edge: transcript rỗng ───────────────────────────────────────────────────

describe("buildSubtitlesStage — transcript rỗng", () => {
  test("0 segment → artifact {segments: [], cues: []} + vi.srt rỗng (không HALT)", async () => {
    const ctx = await makeCtx({
      transcript: { language: "zh", duration: 0, segments: [] },
      translation: [],
      provider: null,
    });
    await buildSubtitlesStage.run(ctx);
    const artifact = await readArtifact();
    expect(artifact).toEqual({ segments: [], cues: [] });
    expect(await readSrt()).toBe("");
  });
});
