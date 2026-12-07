import type { CanvaHttp } from "./http"
import {
  createAssetsResource,
  createAssetUploadsResource,
  createUrlAssetUploadsResource,
} from "./resources/assets"
import { createAutofillsResource } from "./resources/autofills"
import { createBrandTemplatesResource } from "./resources/brand-templates"
import { createCommentsResource } from "./resources/comments"
import { createDesignsResource } from "./resources/designs"
import { createExportsResource } from "./resources/exports"
import { createFoldersResource } from "./resources/folders"
import {
  createImageToDesignImportsResource,
  createImportsResource,
  createUrlImportsResource,
} from "./resources/imports"
import { createResizesResource } from "./resources/resizes"
import { createReviewsResource } from "./resources/reviews"
import { createUsersResource } from "./resources/users"
import type { CanvaClient } from "./types"

export function createCanvaClient(http: CanvaHttp): CanvaClient {
  return {
    users: createUsersResource(http),
    designs: createDesignsResource(http),
    exports: createExportsResource(http),
    comments: createCommentsResource(http),
    reviews: createReviewsResource(http),
    assets: createAssetsResource(http),
    assetUploads: createAssetUploadsResource(http),
    urlAssetUploads: createUrlAssetUploadsResource(http),
    folders: createFoldersResource(http),
    brandTemplates: createBrandTemplatesResource(http),
    autofills: createAutofillsResource(http),
    resizes: createResizesResource(http),
    imports: createImportsResource(http),
    urlImports: createUrlImportsResource(http),
    imageToDesignImports: createImageToDesignImportsResource(http),

    download(url, options) {
      return http.download(url, options?.signal)
    },
  }
}
