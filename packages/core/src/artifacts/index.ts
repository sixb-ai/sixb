/**
 * What a client needs to show an artifact the way publishing read it: the kinds and what each
 * holds, the slugs its headings get, its theme, a sheet's workbook and CSV, the limits a version
 * keeps within, the `artifact:` addresses that point into it, and the messages a viewer and a
 * deck's frame exchange, versioned as `sixb-frame/1`. Browser-safe: no storage, no Bun APIs.
 */

export {
  type ArtifactAddress,
  type CellRange,
  formatArtifactAddress,
  isArtifactAddress,
  parseArtifactAddress,
  parseSheetPart,
  type SheetPart,
} from "./address"
export {
  CANVAS_FILE,
  type Canvas,
  type CanvasArrow,
  type CanvasBoard,
  type CanvasEmbed,
  type CanvasEnd,
  type CanvasItem,
  type CanvasNote,
  type CanvasSection,
  type CanvasShape,
  type CanvasShapeItem,
  type CanvasText,
  type CanvasTextSize,
  formatCanvas,
  parseCanvas,
} from "./canvas"
export {
  BOARD_PREVIEW_WAIT_MS,
  CANVAS_FIT_PADDING,
  CANVAS_TEXT_PIXELS,
  type CanvasBox,
  type CanvasPoint,
  canvasArrowLine,
  canvasNoteFontSize,
  canvasShapeFontSize,
  SMALL_BOARD_PREVIEW_WIDTH,
} from "./canvas-display"
export { placeVideoComment, type VideoCommentPlace, videoSceneAt } from "./comment-place"
export { quoteArtifactComment } from "./comment-text"
export { CsvParseError, type CsvTable, formatCsv, parseCsv } from "./csv"
export {
  checkFormula,
  columnFormulaType,
  evaluateComputedColumns,
  FORMULA_ERRORS,
  FormulaCycleError,
  type FormulaErrorCode,
  type FormulaNode,
  type FormulaOperator,
  type FormulaType,
  formulaDependencies,
  formulaFitsColumn,
  formulaReferences,
  parseFormula,
  renameColumnReferences,
} from "./formula"
export {
  type DeckMode,
  FRAME_PROTOCOL,
  FRAME_THEME_TOKENS,
  type FrameCall,
  type FrameCallResult,
  type FrameEditTarget,
  type FrameEmbed,
  type FrameEvent,
  type FramePan,
  type FramePoint,
  type FrameRect,
  type FrameRequest,
  type FrameResponse,
  type FrameStart,
  type FrameVideoText,
  type FrameZoom,
  type FrameZoomStep,
  frameStartHash,
  parseFrameCall,
  parseFrameEvent,
} from "./frames/protocol"
export { ARTIFACT_KINDS, type ArtifactKind } from "./kinds"
export {
  ARTIFACT_COMMENT_LIMITS,
  ARTIFACT_HOLDERS_LIMIT,
  ARTIFACT_LIMITS,
  ARTIFACT_SHARING_LIMIT,
  ARTIFACT_STATE_LIMITS,
  type ArtifactSizeLimits,
  artifactSizeLimits,
} from "./limits"
export {
  type LiveSheetColumn,
  type LiveSheetLayout,
  type LiveSheetRow,
  type LiveSheetTable,
  liveSheetColumns,
  liveSheetTable,
} from "./live-sheet"
export {
  type ArtifactOutline,
  type CanvasOutline,
  type CanvasOutlineItem,
  createHeadingSlugger,
  type DocumentHeading,
  type DocumentHolder,
  type DocumentOutline,
  type FileOutline,
  type SheetOutline,
  type SheetSummary,
  type SlidesOutline,
  type VideoOutline,
  type VideoOutlineScene,
} from "./outline"
export type { DocumentPaper } from "./paper"
export { DOCUMENT_PDF_WAIT_MS } from "./pdf-job"
export {
  type ArtifactFacetsQueryResult,
  type ArtifactObjectsQueryResult,
  type ArtifactQueryProperty,
  type ArtifactQueryPropertyType,
  type ArtifactQueryResult,
  type ArtifactQuerySchema,
  artifactQueryName,
} from "./queries"
export {
  type ArtifactAddressTarget,
  type ResolvedArtifactPart,
  resolveArtifactAddress,
} from "./resolve"
export { checkSheet } from "./sheet-rules"
export {
  ARTIFACT_THEME_FILE,
  type ArtifactTheme,
  type ArtifactThemeMode,
  parseArtifactTheme,
} from "./theme"
export { ARTIFACT_TONES, type ArtifactTone } from "./tones"
export {
  type ArtifactRestorePointRef,
  type ArtifactVersionRef,
  artifactVersionRef,
  parseArtifactVersionRef,
} from "./version-ref"
export { videoPosterMs } from "./video/project"
export {
  type LiveSheetColumnSource,
  type LiveSheetSource,
  NUMERIC_COLUMN_TYPES,
  parseSheetDate,
  parseSheetNumber,
  parseWorkbook,
  SHEET_COLUMN_TYPES,
  SHEET_HIGHLIGHTS,
  SHEET_TOTALS,
  type SheetChartAggregate,
  type SheetChartType,
  type SheetColumnFormat,
  type SheetColumnType,
  type SheetHighlight,
  type SheetTotal,
  sheetFilePath,
  WORKBOOK_FILE,
  type Workbook,
  type WorkbookChart,
  type WorkbookSheet,
} from "./workbook"
