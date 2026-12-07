---
name: sixb-models
description: Generate images, video clips, speech, or audio transcriptions with `sixb models`.
---

# Project Models

Call the project's configured media and language models through `sixb models`. Each call is billed:
make what the task needs, not exploratory drafts, unless the user asks for options.

## Images

```sh
sixb models image "<what it shows>" --model <id> --output out/image.png
sixb models image "<what to change>" --model <id> --image <input-file> --output out/image.png
```

- Use `sixb models image` whenever an image must be created or edited. Never write code that draws
  or edits pixels.
- Inspect every generated image with `read` before using or presenting it.
- Standalone image: in a conversation, the command shows the output to the user. Do not call
  `publish_artifact` for a standalone image, and generate one image unless the user asks for
  options.
- Images for an artifact: write them into the artifact's working folder and publish them with the
  artifact, one image per picture shown (one per board, frame, or shot; never combine several
  pictures into a grid or contact sheet).

## Video

```sh
sixb models video "<what happens, shot by shot>" --model <id> --duration <seconds> --output out/clip.mp4
sixb models video "<what happens>" --model <id> --first-frame <image> --duration <seconds> --output out/clip.mp4
```

- Video generation takes minutes: pass `timeoutMs: 600000` or `run_in_background: true` on `bash`.
- If a call stops before finishing, resume the same clip without paying twice:
  `sixb models video --call <call-id> --output out/clip.mp4`.
- Make one clip unless the user asks for options.

## Speech

```sh
sixb models speech "<text>" --model <id> --output out/speech.mp3
```

## Transcription

```sh
sixb models transcribe <audio-file> --model <id>
```

## Text (another language model)

```sh
sixb models text "<prompt>" --model <tier-or-model>
sixb models text --file - --model <tier-or-model>
```

Answers once from the prompt alone, without project data or tools, so include all needed context.
