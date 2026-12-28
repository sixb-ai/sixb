import type { MetaAdsApi } from "./ads"
import type { MetaBatchApi } from "./batch"
import type { FacebookPageApi } from "./facebook"
import type { InstagramMediaApi, InstagramUserApi } from "./instagram"
import type { MetaInstagramAccount, PagesApi } from "./pages"
import type { FacebookVideoApi, InstagramContainerApi, MetaResourceOptions } from "./publishing"

export interface MetaClient {
  /** Read-only Marketing API: ad accounts, campaigns, ad sets, ads, creatives and Ads Insights. */
  readonly ads: MetaAdsApi

  /** Read-only Graph API batch requests. */
  readonly batch: MetaBatchApi

  /** `GET /me/accounts` — Facebook Pages and their linked Instagram accounts. */
  readonly pages: PagesApi

  /** Scope for an Instagram Business/Creator user node. */
  instagram(igUserId: string, options?: MetaResourceOptions): InstagramUserApi

  /** Scope for a single IG media node and its own insights edge. */
  instagramMedia(mediaId: string, options?: MetaResourceOptions): InstagramMediaApi

  instagramContainer(containerId: string, options?: MetaResourceOptions): InstagramContainerApi

  facebookVideo(videoId: string, options?: MetaResourceOptions): FacebookVideoApi

  /**
   * Scope for a Facebook Page node. Pass the Page access token (from
   * `MetaFacebookPage.access_token`) to authorize Page-level operations; without it the
   * connector falls back to the default user/system token.
   */
  facebook(pageId: string, options?: MetaResourceOptions): FacebookPageApi
}

/** The Facebook Page an OAuth connection was granted for. */
export interface MetaConnectedPage {
  readonly pageId: string
  readonly name: string
  /** The Instagram Business/Creator account linked to the Page, read when the client connects. */
  readonly instagram?: MetaInstagramAccount
}

/** The Instagram professional account a Unified Login connection was granted for. */
export interface MetaConnectedInstagramAccount {
  readonly instagramAccountId: string
  readonly username?: string
  readonly name?: string
}

/**
 * Client for one Instagram account connected through Unified Login. Every request defaults to
 * the grant's token. Pages and ads are absent: the account needs none, and the token reaches none.
 */
export interface MetaInstagramAccountClient extends Omit<
  MetaClient,
  "ads" | "pages" | "facebook" | "facebookVideo"
> {
  readonly account: MetaConnectedInstagramAccount
}

/**
 * Client for one Page connected through Facebook Login. Every request defaults to the Page access
 * token. `pages` is absent: it needs the user token, which Meta expires after about 60 days. `ads`
 * is absent too: a Page token reads no ad account.
 */
export interface MetaPageClient extends Omit<MetaClient, "ads" | "pages"> {
  readonly account: MetaConnectedPage
}

/** The ad account a Facebook Login connection was granted for, read when the client connects. */
export interface MetaConnectedAdAccount {
  /** The bare numeric id, without `act_`. */
  readonly adAccountId: string
  readonly name: string
  /** The business portfolio that owns the account, when it has one and Meta shares its name. */
  readonly businessName?: string
  /** ISO 4217 code of the account's currency, which its spend is reported in. */
  readonly currency?: string
  /** IANA time zone of the account, which Ads Insights dates are in. */
  readonly timeZone?: string
}

/**
 * Client for one ad account connected through Facebook Login. Every request defaults to the
 * signed-in person's user token. Only `ads.account()` and `batch` remain: the token is a person's,
 * so Pages, Instagram, publishing and business-portfolio listings belong to other connections.
 */
export interface MetaAdAccountClient extends Pick<MetaClient, "batch"> {
  readonly ads: Pick<MetaAdsApi, "account">
  readonly account: MetaConnectedAdAccount
}
