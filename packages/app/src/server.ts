/**
 * The custom app's dev server, production build, and serving, for the `sixb` CLI.
 *
 * Runs only in Bun. App code imports `@sixb/app`, which never reaches this module, so none of it
 * enters the browser bundle.
 */
export {
  AppPackagesMissingError,
  type CreateCustomAppOptions,
  type CustomAppBuildOptions,
  type CustomAppDevMount,
  type CustomAppHandlerOptions,
  type CustomAppInstance,
  type CustomAppMount,
  type CustomAuthExperienceBuildOptions,
  type CustomAuthExperienceBuildResult,
  createCustomApp,
} from "./createCustomApp"
