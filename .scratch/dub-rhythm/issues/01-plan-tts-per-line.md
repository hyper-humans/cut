# 01 — dub_plan per-line + dub_tts per-line

Type: task
Status: resolved

## Mục tiêu

1 cue = 1 unit TTS (creator `TtsTask.lines`) — per-line realDur là input của
dub_fit cascade (ticket 02).

## Thay đổi

- `src/api/pipeline/types.ts`:
  - `DubLine` mới: `{ cueId, text, window }` — text = `cue.text` NFC, window =
    cue.start/end (provenance + anchor placement ở ticket 02).
  - `DubUnit.lines: DubLine[]`; `text` giữ (join lines text).
  - `DubTtsManifestEntry` thêm `lineIndex: number` + `cueId: string`; file =
    `u-001-1-<hash8>.wav`.
- `src/api/pipeline/pure/dub-plan.ts`: build `lines` từ cues theo `cueIds`
  (cues đã có trong input); estDur/flags giữ cấp unit.
- `src/api/pipeline/pure/dub-tts.ts`: `unitWavFileName` → `lineWavFileName(unitId,
  lineIndex, text, voice, model)`; hash key gồm text line.
- `src/api/pipeline/stages/dub-tts.ts`: loop per unit → per line: synth + retry
  3 + normalize ffmpeg per line; line text rỗng sau trim → silence wav 0.1s
  (pattern creator `_write_silence_wav`, không tính cue fail); contract:
  manifest đủ mọi line mọi unit.

## Tests

- `pure/dub-plan.test.ts` — lines theo cues, NFC, thứ tự.
- `pure/dub-tts.test.ts` — lineWavFileName hash per line.
- `stages/dub-plan.test.ts`, `stages/dub-tts.test.ts`, `stages/dub-chain.test.ts`
  — fixture DubUnit có lines; manifest per line.

## Answer

Đã implement: `DubUnit.lines[]` (cueId/text NFC/window cue timing) — `pure/dub-plan.ts` build từ cues theo segment, merge nối lines. `lineWavFileName(unitId, lineIndex, ...)` = `u-001-1-<hash8>.wav`; `silenceWavBytes` (0.1s) cho line rỗng — không gọi Piper. `stages/dub-tts.ts` loop per line: retry 3, normalize ffmpeg, manifest per line `{unitId, lineIndex, cueId, file, realDur, voice, model}`, progress i/N trên tổng lines. Tests: pure dub-tts + stage (per-line, silence, cache, orphan) — xanh.
