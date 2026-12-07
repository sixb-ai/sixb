import type {
  CanvaFileBody,
  CanvaJob,
  CanvaJobFailure,
  CanvaTeamUserSummary,
  CanvaThumbnail,
} from "./common"

export type CanvaAssetType = "image" | "video"

export type CanvaAssetMetadata =
  | { type: "image"; width?: number; height?: number; smart_tags?: string[] }
  /** `duration` is in seconds. */
  | { type: "video"; width: number; height: number; duration?: number }

export interface CanvaAsset {
  type: CanvaAssetType
  id: string
  name: string
  tags: string[]
  /** Unix timestamp, in seconds. */
  created_at: number
  /** Unix timestamp, in seconds. */
  updated_at: number
  owner: CanvaTeamUserSummary
  thumbnail?: CanvaThumbnail
  metadata?: CanvaAssetMetadata
}

/** The asset as a folder lists it. */
export interface CanvaAssetSummary {
  type: CanvaAssetType
  id: string
  name: string
  tags: string[]
  /** Unix timestamp, in seconds. */
  created_at: number
  /** Unix timestamp, in seconds. */
  updated_at: number
  thumbnail?: CanvaThumbnail
}

export interface CanvaUpdateAssetInput {
  /** At most 50 characters. Left out or empty, the name is kept. */
  name?: string
  /** Replaces every tag of the asset. At most 50 tags. */
  tags?: string[]
}

export interface CanvaAssetUploadInput {
  /** Canva keeps at most 50 characters. */
  name: string
  /** Images up to 50 MB, videos up to 500 MB. */
  file: CanvaFileBody
}

export interface CanvaUrlAssetUploadInput {
  /** 1 to 255 characters. */
  name: string
  /** A publicly reachable URL. Videos fetched this way are limited to 100 MB. */
  url: string
}

export type CanvaAssetUploadErrorCode = "file_too_big" | "import_failed" | "fetch_failed"

export interface CanvaAssetUploadJob extends CanvaJob {
  error?: CanvaJobFailure<CanvaAssetUploadErrorCode>
  asset?: CanvaAsset
}

export type CanvaCompletedAssetUploadJob = CanvaAssetUploadJob & {
  status: "success"
  asset: CanvaAsset
}
