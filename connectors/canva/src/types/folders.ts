import type { CanvaAssetSummary } from "./assets"
import type { CanvaBrandTemplate } from "./brand-templates"
import type { CanvaRequestOptions, CanvaThumbnail } from "./common"
import type { CanvaDesignSummary } from "./designs"

export interface CanvaFolder {
  id: string
  name: string
  /** Unix timestamp, in seconds. */
  created_at: number
  /** Unix timestamp, in seconds. */
  updated_at: number
  thumbnail?: CanvaThumbnail
}

export type CanvaFolderItemType = "design" | "folder" | "image" | "brand_template"

export type CanvaFolderItem =
  | { type: "folder"; folder: CanvaFolder }
  | { type: "design"; design: CanvaDesignSummary }
  | { type: "image"; image: CanvaAssetSummary }
  | { type: "brand_template"; brand_template: CanvaBrandTemplate }

export interface CanvaListFolderItemsOptions extends CanvaRequestOptions {
  continuation?: string
  /** 1 to 100. Canva returns 50 by default. */
  limit?: number
  /** Defaults to designs, folders and images. Brand templates are listed only when named here. */
  item_types?: CanvaFolderItemType[]
  sort_by?:
    | "created_ascending"
    | "created_descending"
    | "modified_ascending"
    | "modified_descending"
    | "title_ascending"
    | "title_descending"
  pin_status?: "any" | "pinned"
}

export interface CanvaCreateFolderInput {
  /** 1 to 255 characters. */
  name: string
  /** A folder id, `root` for the top of the user's projects, or `uploads`. */
  parent_folder_id: string
}

export interface CanvaUpdateFolderInput {
  /** 1 to 255 characters. */
  name: string
}

export interface CanvaMoveFolderItemInput {
  /** The destination folder id, or `root` for the top of the user's projects. */
  to_folder_id: string
  /** A design, folder or image id. Canva does not move video assets. */
  item_id: string
}
