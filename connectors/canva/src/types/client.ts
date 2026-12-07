import type { OAuthConnectorAdapter } from "@sixb/core"
import type {
  CanvaAsset,
  CanvaAssetUploadInput,
  CanvaAssetUploadJob,
  CanvaCompletedAssetUploadJob,
  CanvaUpdateAssetInput,
  CanvaUrlAssetUploadInput,
} from "./assets"
import type { CanvaAutofillInput, CanvaAutofillJob, CanvaCompletedAutofillJob } from "./autofills"
import type {
  CanvaBrandTemplate,
  CanvaListBrandTemplatesOptions,
  CanvaPublishBrandTemplateInput,
} from "./brand-templates"
import type {
  CanvaCreateReplyInput,
  CanvaCreateThreadInput,
  CanvaListRepliesOptions,
  CanvaReply,
  CanvaThread,
} from "./comments"
import type {
  CanvaJobResource,
  CanvaPage,
  CanvaRequestOptions,
  CanvaTeamUserSummary,
} from "./common"
import type {
  CanvaCreateDesignInput,
  CanvaDataset,
  CanvaDesign,
  CanvaDesignPage,
  CanvaExportFormatOptions,
  CanvaListDesignPagesOptions,
  CanvaListDesignsOptions,
} from "./designs"
import type { CanvaCompletedExportJob, CanvaCreateExportInput, CanvaExportJob } from "./exports"
import type {
  CanvaCreateFolderInput,
  CanvaFolder,
  CanvaFolderItem,
  CanvaListFolderItemsOptions,
  CanvaMoveFolderItemInput,
  CanvaUpdateFolderInput,
} from "./folders"
import type {
  CanvaCompletedDesignImportJob,
  CanvaCompletedImageToDesignImportJob,
  CanvaDesignImportInput,
  CanvaDesignImportJob,
  CanvaImageToDesignImportInput,
  CanvaImageToDesignImportJob,
  CanvaUrlImportInput,
} from "./imports"
import type { CanvaCompletedResizeJob, CanvaResizeInput, CanvaResizeJob } from "./resizes"
import type { CanvaDesignReview, CanvaListReviewsOptions, CanvaUpdateReviewInput } from "./reviews"
import type { CanvaCapability, CanvaUserProfile } from "./users"

/**
 * The Canva REST API on behalf of one connected user. Method names, inputs and results follow
 * Canva's reference; each group names the scopes its endpoints require.
 */
export interface CanvaClient {
  users: {
    /** The connected user's ids. No scope required. */
    me(options?: CanvaRequestOptions): Promise<CanvaTeamUserSummary>
    /** Scope `profile:read`. */
    profile(options?: CanvaRequestOptions): Promise<CanvaUserProfile>
    /** Scope `profile:read`. */
    capabilities(options?: CanvaRequestOptions): Promise<CanvaCapability[]>
  }

  /** Reads need `design:meta:read` or `design:content:read`; `create` needs `design:content:write`. */
  designs: {
    list(options?: CanvaListDesignsOptions): Promise<CanvaPage<CanvaDesign>>
    listAll(options?: CanvaListDesignsOptions): AsyncIterable<CanvaDesign>
    get(designId: string, options?: CanvaRequestOptions): Promise<CanvaDesign>
    create(input: CanvaCreateDesignInput, options?: CanvaRequestOptions): Promise<CanvaDesign>
    /** Preview. Fails for designs without pages, such as Canva Docs. */
    listPages(designId: string, options?: CanvaListDesignPagesOptions): Promise<CanvaDesignPage[]>
    exportFormats(
      designId: string,
      options?: CanvaRequestOptions
    ): Promise<CanvaExportFormatOptions>
    /** The design's autofill fields; empty when it has none. */
    dataset(designId: string, options?: CanvaRequestOptions): Promise<CanvaDataset>
  }

  /** Scope `design:content:read`. Canva limits each user to 20 exports a minute and 500 a day. */
  exports: CanvaJobResource<CanvaCreateExportInput, CanvaExportJob, CanvaCompletedExportJob>

  /** Preview. Scopes `comment:read` and `comment:write`. Canva has no endpoint listing threads. */
  comments: {
    createThread(
      designId: string,
      input: CanvaCreateThreadInput,
      options?: CanvaRequestOptions
    ): Promise<CanvaThread>
    getThread(
      designId: string,
      threadId: string,
      options?: CanvaRequestOptions
    ): Promise<CanvaThread>
    /** A thread holds at most 100 replies. */
    createReply(
      designId: string,
      threadId: string,
      input: CanvaCreateReplyInput,
      options?: CanvaRequestOptions
    ): Promise<CanvaReply>
    getReply(
      designId: string,
      threadId: string,
      replyId: string,
      options?: CanvaRequestOptions
    ): Promise<CanvaReply>
    listReplies(
      designId: string,
      threadId: string,
      options?: CanvaListRepliesOptions
    ): Promise<CanvaPage<CanvaReply>>
    listAllReplies(
      designId: string,
      threadId: string,
      options?: CanvaListRepliesOptions
    ): AsyncIterable<CanvaReply>
  }

  /**
   * Preview. Canva's own design approvals: `list` needs `design:meta:read`, `update` needs
   * `design:meta:write`. Only reviews assigned to the connected user are listed.
   */
  reviews: {
    list(options?: CanvaListReviewsOptions): Promise<CanvaPage<CanvaDesignReview>>
    listAll(options?: CanvaListReviewsOptions): AsyncIterable<CanvaDesignReview>
    update(
      designId: string,
      input: CanvaUpdateReviewInput,
      options?: CanvaRequestOptions
    ): Promise<CanvaDesignReview>
  }

  /** Scopes `asset:read` and `asset:write`. */
  assets: {
    get(assetId: string, options?: CanvaRequestOptions): Promise<CanvaAsset>
    update(
      assetId: string,
      input: CanvaUpdateAssetInput,
      options?: CanvaRequestOptions
    ): Promise<CanvaAsset>
    /** Moves the asset to the trash. Designs that already use it keep it. */
    delete(assetId: string, options?: CanvaRequestOptions): Promise<void>
  }

  /** Uploads a file into the user's library. `create` needs `asset:write`, `get` `asset:read`. */
  assetUploads: CanvaJobResource<
    CanvaAssetUploadInput,
    CanvaAssetUploadJob,
    CanvaCompletedAssetUploadJob
  >

  /** Has Canva fetch a public URL into the user's library. Same scopes as `assetUploads`. */
  urlAssetUploads: CanvaJobResource<
    CanvaUrlAssetUploadInput,
    CanvaAssetUploadJob,
    CanvaCompletedAssetUploadJob
  >

  /** Scopes `folder:read` and `folder:write`. `root` and `uploads` are valid folder ids. */
  folders: {
    create(input: CanvaCreateFolderInput, options?: CanvaRequestOptions): Promise<CanvaFolder>
    get(folderId: string, options?: CanvaRequestOptions): Promise<CanvaFolder>
    update(
      folderId: string,
      input: CanvaUpdateFolderInput,
      options?: CanvaRequestOptions
    ): Promise<CanvaFolder>
    /** The user's content goes to the trash; other people's content returns to their projects. */
    delete(folderId: string, options?: CanvaRequestOptions): Promise<void>
    /** Canva does not list video assets. */
    listItems(
      folderId: string,
      options?: CanvaListFolderItemsOptions
    ): Promise<CanvaPage<CanvaFolderItem>>
    listAllItems(
      folderId: string,
      options?: CanvaListFolderItemsOptions
    ): AsyncIterable<CanvaFolderItem>
    /** Fails with `item_in_multiple_folders` for an item that lives in several folders. */
    moveItem(input: CanvaMoveFolderItemInput, options?: CanvaRequestOptions): Promise<void>
  }

  /**
   * Scopes `brandtemplate:meta:read`, `brandtemplate:content:read` for `dataset` and
   * `brandtemplate:content:write` for `publish`. The user's Canva plan must include brand templates.
   */
  brandTemplates: {
    list(options?: CanvaListBrandTemplatesOptions): Promise<CanvaPage<CanvaBrandTemplate>>
    listAll(options?: CanvaListBrandTemplatesOptions): AsyncIterable<CanvaBrandTemplate>
    get(brandTemplateId: string, options?: CanvaRequestOptions): Promise<CanvaBrandTemplate>
    /** The template's autofill fields; empty when it has none. */
    dataset(brandTemplateId: string, options?: CanvaRequestOptions): Promise<CanvaDataset>
    /** Preview. The user must be a team admin or a brand designer. */
    publish(
      input: CanvaPublishBrandTemplateInput,
      options?: CanvaRequestOptions
    ): Promise<CanvaBrandTemplate>
  }

  /**
   * Fills the data fields of a brand template or a design. `create` needs `design:content:write`,
   * `get` `design:meta:read`. The user's Canva plan must include autofill.
   */
  autofills: CanvaJobResource<CanvaAutofillInput, CanvaAutofillJob, CanvaCompletedAutofillJob>

  /**
   * Copies a design at another size. Scopes `design:content:read` and `design:content:write`.
   * The user's Canva plan must include premium features.
   */
  resizes: CanvaJobResource<CanvaResizeInput, CanvaResizeJob, CanvaCompletedResizeJob>

  /** Turns a file into a design. Scope `design:content:write`. */
  imports: CanvaJobResource<
    CanvaDesignImportInput,
    CanvaDesignImportJob,
    CanvaCompletedDesignImportJob
  >

  /** Has Canva fetch a public URL and turn it into a design. Scope `design:content:write`. */
  urlImports: CanvaJobResource<
    CanvaUrlImportInput,
    CanvaDesignImportJob,
    CanvaCompletedDesignImportJob
  >

  /** Preview. Turns an image asset into an editable design. Scope `design:content:write`. */
  imageToDesignImports: CanvaJobResource<
    CanvaImageToDesignImportInput,
    CanvaImageToDesignImportJob,
    CanvaCompletedImageToDesignImportJob
  >

  /**
   * Fetches a file Canva links to, such as an export or a thumbnail. The request carries no
   * credentials, and the body is not buffered: stream it to where the file belongs.
   */
  download(url: string, options?: CanvaRequestOptions): Promise<Response>
}

export type CanvaConnector = OAuthConnectorAdapter<"canva", CanvaClient>
