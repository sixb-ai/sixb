import type { CanvaHttp } from "../http"
import { createJobResource } from "../jobs"
import type { CanvaClient } from "../types"
import { base64, envelope, fileBody, pathId } from "../validation"

export function createAssetsResource(http: CanvaHttp): CanvaClient["assets"] {
  return {
    async get(assetId, options) {
      return envelope(await http.json("GET", assetPath(assetId), options), "asset")
    },

    async update(assetId, input, options) {
      const body = await http.json("PATCH", assetPath(assetId), {
        body: input,
        signal: options?.signal,
      })

      return envelope(body, "asset")
    },

    async delete(assetId, options) {
      await http.empty("DELETE", assetPath(assetId), options)
    },
  }
}

export function createAssetUploadsResource(http: CanvaHttp): CanvaClient["assetUploads"] {
  return createJobResource(http, {
    path: "asset-uploads",
    label: "asset upload",
    result: "asset",
    start: (input, signal) =>
      http.upload(
        "asset-uploads",
        fileBody(input.file, "The asset file"),
        {
          header: "Asset-Upload-Metadata",
          value: { name_base64: base64(input.name, "The asset name") },
        },
        signal
      ),
  })
}

export function createUrlAssetUploadsResource(http: CanvaHttp): CanvaClient["urlAssetUploads"] {
  return createJobResource(http, {
    path: "url-asset-uploads",
    label: "URL asset upload",
    result: "asset",
    start: (input, signal) => http.json("POST", "url-asset-uploads", { body: input, signal }),
  })
}

function assetPath(assetId: string): string {
  return `assets/${pathId(assetId, "asset id")}`
}
