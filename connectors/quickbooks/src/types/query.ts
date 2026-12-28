import type { QuickBooksRecurringTemplateType } from "./transactions"

export interface QuickBooksPage<T> {
  readonly items: readonly T[]
  /** Provider metadata, absent when omitted by QuickBooks (including empty responses). */
  readonly startPosition?: number
  readonly maxResults?: number
  readonly totalCount?: number
  readonly time?: string
}

/** get, list and listAll for a read-only resource. */
export interface QuickBooksReadResource<T, TOptions> {
  get(id: string): Promise<T>
  list(options?: TOptions): Promise<QuickBooksPage<T>>
  listAll(options?: TOptions): AsyncIterable<T>
}

export interface QuickBooksPaginationOptions {
  /** One-based offset. Defaults to 1. */
  readonly startPosition?: number
  /** Page size, 1–1000. Defaults to 100. */
  readonly maxResults?: number
}

/** Sort direction for query `ORDERBY`. */
export type QuickBooksSortDirection = "ASC" | "DESC"

/** IDs, a modification bound and sorting: the predicates shared by every paged list. */
export interface QuickBooksBaseListOptions<
  TSort extends string = "Id",
> extends QuickBooksPaginationOptions {
  readonly ids?: readonly string[]
  /** `MetaData.LastUpdatedTime >=` bound; rows at exactly the bound second can be omitted. */
  readonly updatedSince?: Date
  readonly orderBy?: {
    readonly field: "Id" | TSort
    readonly direction?: QuickBooksSortDirection
  }
}

export interface QuickBooksListOptions<
  TName extends string = "Name",
> extends QuickBooksBaseListOptions<TName> {
  /** Defaults to active records. `all` explicitly includes inactive records. */
  readonly active?: boolean | "all"
  /** Exact provider Name or DisplayName match. */
  readonly name?: string
}

export type QuickBooksCustomerListOptions = QuickBooksListOptions<"DisplayName">
export type QuickBooksVendorListOptions = QuickBooksListOptions<"DisplayName">
export type QuickBooksEmployeeListOptions = QuickBooksListOptions<"DisplayName">
export type QuickBooksAccountListOptions = QuickBooksListOptions
export type QuickBooksItemListOptions = QuickBooksListOptions
export type QuickBooksTermListOptions = QuickBooksListOptions
export type QuickBooksClassListOptions = QuickBooksListOptions
export type QuickBooksDepartmentListOptions = QuickBooksListOptions
export type QuickBooksCustomerTypeListOptions = QuickBooksListOptions
export type QuickBooksPaymentMethodListOptions = QuickBooksListOptions
export type QuickBooksTaxCodeListOptions = QuickBooksListOptions
export type QuickBooksTaxRateListOptions = QuickBooksListOptions
export type QuickBooksBudgetListOptions = QuickBooksListOptions
/** TaxAgency has no Active property; `name` matches the agency display name. */
export type QuickBooksTaxAgencyListOptions = Omit<QuickBooksListOptions, "active">
/** CompanyCurrency has no name filter; select currencies by ID. */
export type QuickBooksCompanyCurrencyListOptions = Omit<QuickBooksListOptions<never>, "name">

/** Supported transaction query subset; dates are inclusive, calendar dates in YYYY-MM-DD form. */
export interface QuickBooksTransactionListOptions extends QuickBooksPaginationOptions {
  readonly ids?: readonly string[]
  readonly txnDateFrom?: string
  readonly txnDateTo?: string
  /** `MetaData.LastUpdatedTime >=` bound; rows at exactly the bound second can be omitted. */
  readonly updatedSince?: Date
  /** Exact `DocNumber` match. */
  readonly docNumber?: string
  readonly orderBy?: {
    readonly field: "Id" | "TxnDate"
    readonly direction?: QuickBooksSortDirection
  }
}

export interface QuickBooksCustomerTransactionListOptions extends QuickBooksTransactionListOptions {
  /** Nonempty customer ID array, serialized as `CustomerRef IN (...)`. */
  readonly customerIds?: readonly string[]
}

export interface QuickBooksVendorTransactionListOptions extends QuickBooksTransactionListOptions {
  /** Nonempty vendor ID array, serialized as `VendorRef IN (...)`. */
  readonly vendorIds?: readonly string[]
}

export interface QuickBooksInvoiceListOptions extends QuickBooksCustomerTransactionListOptions {
  /** Sends `include=invoiceLink`; queries return `InvoiceLink` only with it. */
  readonly includeInvoiceLink?: boolean
}
export type QuickBooksEstimateListOptions = QuickBooksCustomerTransactionListOptions
export type QuickBooksSalesReceiptListOptions = QuickBooksCustomerTransactionListOptions
export type QuickBooksRefundReceiptListOptions = QuickBooksCustomerTransactionListOptions
/** Payments do not store DocNumber; their reference number is PaymentRefNum. */
export interface QuickBooksPaymentListOptions extends Omit<
  QuickBooksCustomerTransactionListOptions,
  "docNumber"
> {
  /** Exact `PaymentRefNum`, e.g. a check number. */
  readonly paymentRefNum?: string
}
export type QuickBooksCreditMemoListOptions = QuickBooksCustomerTransactionListOptions
export type QuickBooksBillListOptions = QuickBooksVendorTransactionListOptions
export type QuickBooksBillPaymentListOptions = QuickBooksVendorTransactionListOptions
export type QuickBooksVendorCreditListOptions = QuickBooksVendorTransactionListOptions
export type QuickBooksPurchaseOrderListOptions = QuickBooksVendorTransactionListOptions
/** Purchase `EntityRef` is not queryable, so purchases have no party filter. */
export type QuickBooksPurchaseListOptions = QuickBooksTransactionListOptions
export type QuickBooksDepositListOptions = QuickBooksTransactionListOptions
/** QuickBooks does not store DocNumber on transfers. */
export type QuickBooksTransferListOptions = Omit<QuickBooksTransactionListOptions, "docNumber">
export type QuickBooksJournalEntryListOptions = QuickBooksTransactionListOptions
/** QuickBooks does not store DocNumber on card payments. */
export type QuickBooksCreditCardPaymentListOptions = Omit<
  QuickBooksTransactionListOptions,
  "docNumber"
>
export type QuickBooksInventoryAdjustmentListOptions = QuickBooksTransactionListOptions
/** TimeActivity has no DocNumber. */
export type QuickBooksTimeActivityListOptions = Omit<
  QuickBooksCustomerTransactionListOptions,
  "docNumber"
>

/** ReimburseCharge accepts neither TxnDate nor DocNumber predicates. */
export interface QuickBooksReimburseChargeListOptions extends QuickBooksBaseListOptions<never> {
  readonly customerIds?: readonly string[]
}

/** Recurring templates are filtered by template ID, template type and modification time. */
export interface QuickBooksRecurringTransactionListOptions extends QuickBooksBaseListOptions<never> {
  /** Template entity type, e.g. `Bill` or `Invoice`. */
  readonly type?: QuickBooksRecurringTemplateType
}

/** Not available in US companies; QuickBooks returns error 5030 there. */
export type QuickBooksTaxPaymentListOptions = QuickBooksBaseListOptions<never>

/** Identifies one exchange rate; rates have no entity ID. */
export interface QuickBooksExchangeRateKey {
  /** ISO 4217 code of the foreign currency, e.g. `EUR`. */
  readonly sourceCurrencyCode: string
  /** YYYY-MM-DD. Omit for the current rate. */
  readonly asOfDate?: string
}

export interface QuickBooksExchangeRateListOptions extends QuickBooksPaginationOptions {
  /** `MetaData.LastUpdatedTime >=` bound; rows at exactly the bound second can be omitted. */
  readonly updatedSince?: Date
}

export interface QuickBooksTaxClassificationListOptions {
  readonly ids?: readonly string[]
  /** Exact classification name. */
  readonly name?: string
  /** Hierarchy level, e.g. `1` for top-level groups. */
  readonly level?: string
  /** Parent classification ID. */
  readonly parentId?: string
}
