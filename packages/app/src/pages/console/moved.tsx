/** Console pages that became part of another, so a saved link still leads to what it showed. */
import { Navigate, useSearchParams } from "react-router-dom"
import { objectTypesMapHref } from "../routes"

/** `/console/graph` is the Map of Object types. */
export function ConsoleGraphRedirect() {
  const [params] = useSearchParams()
  return <Navigate to={objectTypesMapHref(params.get("type") ?? undefined)} replace />
}
