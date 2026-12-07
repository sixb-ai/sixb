/** What the connected user's Canva plan and team settings allow. Some endpoints require one. */
export type CanvaCapability =
  | "analytics"
  | "autofill"
  | "background_removal"
  | "brand_template"
  | "design_generation"
  | "export_png_transparency"
  | "image_generation"
  | "image_to_design_imports"
  | "resize"
  | "team_restricted_app"

export interface CanvaUserProfile {
  display_name?: string
}
