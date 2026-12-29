# Files

A `file` artifact is exactly one file, delivered as it is. Publish one when the user asked for a
format (PDF, DOCX, XLSX, PPTX, CSV), or when the deliverable is a binary such as an image or an
archive. When no format was asked for, write a `document`, a `sheet`, or `slides` instead.

```bash
sixb artifacts publish work/service-report.pdf --kind file --title "Harbor Point service report"
```

- The artifact keeps the file's name, which is what the user downloads. Name it for the
  deliverable: `harbor-point-service-report.pdf`, not `output.pdf`.
- The app shows images, PDFs, Markdown, CSV and TSV tables, and plain text in place, and plays
  video (MP4, WebM, MOV) and sound (MP3, M4A, WAV, Ogg) with a player. Other formats download.
- The file may be up to 2 GB, such as a screen recording: publish it from where it is, without
  splitting or compressing it to fit.
- Check the file before publishing it: render documents, decks, and spreadsheets with
  `sixb-render` and inspect the previews; open a CSV and check its header row and a few rows.
- Publish each file the user asked for as its own artifact.
- To replace the file later, name the artifact and the revision you last published:
  `sixb artifacts publish work/service-report.pdf --id art_k3m9q2x7tp --revision 1`.
