/** Console pages that became part of another, so a saved link still leads to what it showed. */
import { Navigate, useSearchParams } from "react-router-dom"
import { datasetsStorageHref, objectTypesMapHref } from "../routes"

/** `/console/graph` is the Map of Object types. */
export function ConsoleGraphRedirect() {
  const [params] = useSearchParams()
  return <Navigate to={objectTypesMapHref(params.get("type") ?? undefined)} replace />
}

/** `/console/lake-health` is the Storage view of Datasets. */
export function ConsoleLakeHealthRedirect() {
  return <Navigate to={datasetsStorageHref} replace />
}
