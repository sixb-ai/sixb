import type { GetAuthProfileResponse } from "@sixb/client"
import { getAuthProfileQueryKey, getAuthSessionQueryKey } from "@sixb/client/hooks"
import { useQueryClient } from "@tanstack/react-query"

/** Shows your profile as the server just saved it, everywhere the app names you. */
export function useShowOwnProfile() {
  const queryClient = useQueryClient()

  return async (saved: GetAuthProfileResponse) => {
    queryClient.setQueryData(getAuthProfileQueryKey(), saved)
    // The rest of the app reads your name and picture from the session.
    await queryClient.invalidateQueries({ queryKey: getAuthSessionQueryKey() })
  }
}
