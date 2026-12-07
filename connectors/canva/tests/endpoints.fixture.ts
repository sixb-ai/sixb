import type { CanvaClient } from "../src"

/**
 * One row per Canva operation the connector covers: the call, the request Canva's reference
 * documents for it, a response, and what the call returns.
 */
export interface Endpoint {
  name: string
  call(client: CanvaClient): Promise<unknown>
  method: "GET" | "POST" | "PATCH" | "DELETE"
  /** Relative to https://api.canva.com/rest/v1/. */
  path: string
  query?: Record<string, string>
  /** The JSON body. File uploads are covered by the job tests. */
  body?: unknown
  /** Left out for the operations Canva answers with 204. */
  response?: unknown
  result: unknown
}

const design = { id: "DAF1", title: "Launch", urls: { edit_url: "e", view_url: "v" } }
const thread = { id: "T1", design_id: "DAF1", thread_type: { type: "comment" } }
const reply = { id: "R1", design_id: "DAF1", thread_id: "T1" }
const asset = { id: "A1", type: "image", name: "Logo", tags: [] }
const folder = { id: "F1", name: "Clients" }
const template = { id: "BT1", title: "Post" }
const review = { design, status: "approved", team_id: "team-1" }
const running = { id: "J1", status: "in_progress" }

export const ENDPOINTS: Endpoint[] = [
  {
    name: "users.me",
    call: (canva) => canva.users.me(),
    method: "GET",
    path: "users/me",
    response: { team_user: { user_id: "user-1", team_id: "team-1" } },
    result: { user_id: "user-1", team_id: "team-1" },
  },
  {
    name: "users.profile",
    call: (canva) => canva.users.profile(),
    method: "GET",
    path: "users/me/profile",
    response: { profile: { display_name: "Ada" } },
    result: { display_name: "Ada" },
  },
  {
    name: "users.capabilities",
    call: (canva) => canva.users.capabilities(),
    method: "GET",
    path: "users/me/capabilities",
    response: { capabilities: ["autofill", "resize"] },
    result: ["autofill", "resize"],
  },

  {
    name: "designs.list",
    call: (canva) =>
      canva.designs.list({
        query: "summer sale",
        ownership: "owned",
        sort_by: "modified_descending",
        limit: 50,
        continuation: "next",
      }),
    method: "GET",
    path: "designs",
    query: {
      query: "summer sale",
      ownership: "owned",
      sort_by: "modified_descending",
      limit: "50",
      continuation: "next",
    },
    response: { items: [design], continuation: "after" },
    result: { items: [design], continuation: "after" },
  },
  {
    name: "designs.get",
    call: (canva) => canva.designs.get("DAF1"),
    method: "GET",
    path: "designs/DAF1",
    response: { design },
    result: design,
  },
  {
    name: "designs.create",
    call: (canva) =>
      canva.designs.create({
        type: "type_and_asset",
        design_type: { type: "custom", width: 1080, height: 1350 },
        title: "Launch",
      }),
    method: "POST",
    path: "designs",
    body: {
      type: "type_and_asset",
      design_type: { type: "custom", width: 1080, height: 1350 },
      title: "Launch",
    },
    response: { design },
    result: design,
  },
  {
    name: "designs.listPages",
    call: (canva) => canva.designs.listPages("DAF1", { offset: 3, limit: 200 }),
    method: "GET",
    path: "designs/DAF1/pages",
    query: { offset: "3", limit: "200" },
    response: { items: [{ page_number: 3, design_type: "custom" }] },
    result: [{ page_number: 3, design_type: "custom" }],
  },
  {
    name: "designs.exportFormats",
    call: (canva) => canva.designs.exportFormats("DAF1"),
    method: "GET",
    path: "designs/DAF1/export-formats",
    response: { formats: { png: {}, mp4: { page_numbers: [2] } } },
    result: { png: {}, mp4: { page_numbers: [2] } },
  },
  {
    name: "designs.dataset",
    call: (canva) => canva.designs.dataset("DAF1"),
    method: "GET",
    path: "designs/DAF1/dataset",
    response: { dataset: { headline: { type: "text" } } },
    result: { headline: { type: "text" } },
  },

  {
    name: "exports.create",
    call: (canva) =>
      canva.exports.create({ design_id: "DAF1", format: { type: "png", pages: [1, 2] } }),
    method: "POST",
    path: "exports",
    body: { design_id: "DAF1", format: { type: "png", pages: [1, 2] } },
    response: { job: running },
    result: running,
  },
  {
    name: "exports.get",
    call: (canva) => canva.exports.get("J1"),
    method: "GET",
    path: "exports/J1",
    response: { job: { id: "J1", status: "success", urls: ["https://export.test/1.png"] } },
    result: { id: "J1", status: "success", urls: ["https://export.test/1.png"] },
  },

  {
    name: "comments.createThread",
    call: (canva) =>
      canva.comments.createThread("DAF1", {
        message_plaintext: "Page 3: [user-2:team-1] the logo is cropped",
        assignee_id: "user-2",
      }),
    method: "POST",
    path: "designs/DAF1/comments",
    body: {
      message_plaintext: "Page 3: [user-2:team-1] the logo is cropped",
      assignee_id: "user-2",
    },
    response: { thread },
    result: thread,
  },
  {
    name: "comments.getThread",
    call: (canva) => canva.comments.getThread("DAF1", "T1"),
    method: "GET",
    path: "designs/DAF1/comments/T1",
    response: { thread },
    result: thread,
  },
  {
    name: "comments.createReply",
    call: (canva) => canva.comments.createReply("DAF1", "T1", { message_plaintext: "Fixed" }),
    method: "POST",
    path: "designs/DAF1/comments/T1/replies",
    body: { message_plaintext: "Fixed" },
    response: { reply },
    result: reply,
  },
  {
    name: "comments.getReply",
    call: (canva) => canva.comments.getReply("DAF1", "T1", "R1"),
    method: "GET",
    path: "designs/DAF1/comments/T1/replies/R1",
    response: { reply },
    result: reply,
  },
  {
    name: "comments.listReplies",
    call: (canva) => canva.comments.listReplies("DAF1", "T1", { limit: 100, continuation: "next" }),
    method: "GET",
    path: "designs/DAF1/comments/T1/replies",
    query: { limit: "100", continuation: "next" },
    response: { items: [reply] },
    result: { items: [reply] },
  },

  {
    name: "reviews.list",
    call: (canva) => canva.reviews.list({ sort_by: "due_at_ascending", limit: 10 }),
    method: "GET",
    path: "reviews",
    query: { status: "needs_review", sort_by: "due_at_ascending", limit: "10" },
    response: { items: [review] },
    result: { items: [review] },
  },
  {
    name: "reviews.update",
    call: (canva) =>
      canva.reviews.update("DAF1", { review_decision: "request_changes", review_note: "Typo" }),
    method: "PATCH",
    path: "designs/DAF1/review",
    body: { review_decision: "request_changes", review_note: "Typo" },
    response: { review },
    result: review,
  },

  {
    name: "assets.get",
    call: (canva) => canva.assets.get("A1"),
    method: "GET",
    path: "assets/A1",
    response: { asset },
    result: asset,
  },
  {
    name: "assets.update",
    call: (canva) => canva.assets.update("A1", { name: "Logo", tags: ["brand"] }),
    method: "PATCH",
    path: "assets/A1",
    body: { name: "Logo", tags: ["brand"] },
    response: { asset },
    result: asset,
  },
  {
    name: "assets.delete",
    call: (canva) => canva.assets.delete("A1"),
    method: "DELETE",
    path: "assets/A1",
    result: undefined,
  },
  {
    name: "assetUploads.get",
    call: (canva) => canva.assetUploads.get("J1"),
    method: "GET",
    path: "asset-uploads/J1",
    response: { job: running },
    result: running,
  },
  {
    name: "urlAssetUploads.create",
    call: (canva) =>
      canva.urlAssetUploads.create({ name: "Logo", url: "https://files.test/logo.png" }),
    method: "POST",
    path: "url-asset-uploads",
    body: { name: "Logo", url: "https://files.test/logo.png" },
    response: { job: running },
    result: running,
  },
  {
    name: "urlAssetUploads.get",
    call: (canva) => canva.urlAssetUploads.get("J1"),
    method: "GET",
    path: "url-asset-uploads/J1",
    response: { job: running },
    result: running,
  },

  {
    name: "folders.create",
    call: (canva) => canva.folders.create({ name: "Clients", parent_folder_id: "root" }),
    method: "POST",
    path: "folders",
    body: { name: "Clients", parent_folder_id: "root" },
    response: { folder },
    result: folder,
  },
  {
    name: "folders.get",
    call: (canva) => canva.folders.get("F1"),
    method: "GET",
    path: "folders/F1",
    response: { folder },
    result: folder,
  },
  {
    name: "folders.update",
    call: (canva) => canva.folders.update("F1", { name: "Clients 2027" }),
    method: "PATCH",
    path: "folders/F1",
    body: { name: "Clients 2027" },
    response: { folder },
    result: folder,
  },
  {
    name: "folders.delete",
    call: (canva) => canva.folders.delete("F1"),
    method: "DELETE",
    path: "folders/F1",
    result: undefined,
  },
  {
    name: "folders.listItems",
    call: (canva) =>
      canva.folders.listItems("root", {
        item_types: ["design", "brand_template"],
        sort_by: "title_ascending",
        pin_status: "pinned",
        limit: 100,
      }),
    method: "GET",
    path: "folders/root/items",
    query: {
      item_types: "design,brand_template",
      sort_by: "title_ascending",
      pin_status: "pinned",
      limit: "100",
    },
    response: { items: [{ type: "design", design }] },
    result: { items: [{ type: "design", design }] },
  },
  {
    name: "folders.moveItem",
    call: (canva) => canva.folders.moveItem({ to_folder_id: "F1", item_id: "DAF1" }),
    method: "POST",
    path: "folders/move",
    body: { to_folder_id: "F1", item_id: "DAF1" },
    result: undefined,
  },

  {
    name: "brandTemplates.list",
    call: (canva) =>
      canva.brandTemplates.list({ query: "post", dataset: "non_empty", ownership: "any" }),
    method: "GET",
    path: "brand-templates",
    query: { query: "post", dataset: "non_empty", ownership: "any" },
    response: { items: [template] },
    result: { items: [template] },
  },
  {
    name: "brandTemplates.get",
    call: (canva) => canva.brandTemplates.get("BT1"),
    method: "GET",
    path: "brand-templates/BT1",
    response: { brand_template: template },
    result: template,
  },
  {
    name: "brandTemplates.dataset",
    call: (canva) => canva.brandTemplates.dataset("BT1"),
    method: "GET",
    path: "brand-templates/BT1/dataset",
    response: {},
    result: {},
  },
  {
    name: "brandTemplates.publish",
    call: (canva) => canva.brandTemplates.publish({ design_id: "DAF1" }),
    method: "POST",
    path: "brand-templates",
    body: { design_id: "DAF1" },
    response: { brand_template: template },
    result: template,
  },

  {
    name: "autofills.create",
    call: (canva) =>
      canva.autofills.create({
        type: "create_from_brand_template",
        brand_template_id: "BT1",
        data: { headline: { type: "text", text: "Summer sale" } },
      }),
    method: "POST",
    path: "autofills",
    body: {
      type: "create_from_brand_template",
      brand_template_id: "BT1",
      data: { headline: { type: "text", text: "Summer sale" } },
    },
    response: { job: running },
    result: running,
  },
  {
    name: "autofills.get",
    call: (canva) => canva.autofills.get("J1"),
    method: "GET",
    path: "autofills/J1",
    response: { job: running },
    result: running,
  },

  {
    name: "resizes.create",
    call: (canva) =>
      canva.resizes.create({
        design_id: "DAF1",
        design_type: { type: "custom", width: 1080, height: 1920 },
      }),
    method: "POST",
    path: "resizes",
    body: { design_id: "DAF1", design_type: { type: "custom", width: 1080, height: 1920 } },
    response: { job: running },
    result: running,
  },
  {
    name: "resizes.get",
    call: (canva) => canva.resizes.get("J1"),
    method: "GET",
    path: "resizes/J1",
    response: { job: running },
    result: running,
  },

  {
    name: "imports.get",
    call: (canva) => canva.imports.get("J1"),
    method: "GET",
    path: "imports/J1",
    response: { job: running },
    result: running,
  },
  {
    name: "urlImports.create",
    call: (canva) =>
      canva.urlImports.create({
        title: "Brochure",
        url: "https://files.test/brochure.pdf",
        mime_type: "application/pdf",
      }),
    method: "POST",
    path: "url-imports",
    body: {
      title: "Brochure",
      url: "https://files.test/brochure.pdf",
      mime_type: "application/pdf",
    },
    response: { job: running },
    result: running,
  },
  {
    name: "urlImports.get",
    call: (canva) => canva.urlImports.get("J1"),
    method: "GET",
    path: "url-imports/J1",
    response: { job: running },
    result: running,
  },
  {
    name: "imageToDesignImports.create",
    call: (canva) => canva.imageToDesignImports.create({ image: { asset_id: "A1" }, title: "Ad" }),
    method: "POST",
    path: "image-to-design-imports",
    body: { image: { asset_id: "A1" }, title: "Ad" },
    response: { job: running },
    result: running,
  },
  {
    name: "imageToDesignImports.get",
    call: (canva) => canva.imageToDesignImports.get("J1"),
    method: "GET",
    path: "image-to-design-imports/J1",
    response: { job: running },
    result: running,
  },
]
