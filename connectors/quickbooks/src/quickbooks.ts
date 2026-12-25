import { type OAuthConnectorAdapter, requireInProduction } from "@sixb/core"
import { createQuickBooksHttp } from "./http"
import { createQuickBooksOAuth } from "./oauth"
import { createAccountsResource } from "./resources/accounts"
import { createAttachmentsResource } from "./resources/attachments"
import { createBillPaymentsResource } from "./resources/bill-payments"
import { createBillsResource } from "./resources/bills"
import { createCdcResource } from "./resources/cdc"
import { createClassesResource } from "./resources/classes"
import { createCreditMemosResource } from "./resources/credit-memos"
import { createCustomersResource } from "./resources/customers"
import { createDepartmentsResource } from "./resources/departments"
import { createDepositsResource } from "./resources/deposits"
import { createEmployeesResource } from "./resources/employees"
import { createEstimatesResource } from "./resources/estimates"
import { createExchangeRatesResource } from "./resources/exchange-rates"
import { createInvoicesResource } from "./resources/invoices"
import { createItemsResource } from "./resources/items"
import { createJournalEntriesResource } from "./resources/journal-entries"
import { createPaymentMethodsResource } from "./resources/payment-methods"
import { createPaymentsResource } from "./resources/payments"
import { createPreferencesResource } from "./resources/preferences"
import { createPurchaseOrdersResource } from "./resources/purchase-orders"
import { createPurchasesResource } from "./resources/purchases"
import {
  createBudgetsResource,
  createCompanyCurrenciesResource,
  createCustomerTypesResource,
  createTaxAgenciesResource,
  createTaxCodesResource,
  createTaxRatesResource,
} from "./resources/read-only-lists"
import {
  createCreditCardPaymentsResource,
  createInventoryAdjustmentsResource,
  createReimburseChargesResource,
  createTaxPaymentsResource,
} from "./resources/read-only-transactions"
import { createRecurringTransactionsResource } from "./resources/recurring-transactions"
import { createRefundReceiptsResource } from "./resources/refund-receipts"
import { createReportsResource } from "./resources/reports"
import { createSalesReceiptsResource } from "./resources/sales-receipts"
import { createTaxClassificationsResource } from "./resources/tax-classifications"
import { createTermsResource } from "./resources/terms"
import { createTimeActivitiesResource } from "./resources/time-activities"
import { createTransfersResource } from "./resources/transfers"
import { createVendorCreditsResource } from "./resources/vendor-credits"
import { createVendorsResource } from "./resources/vendors"
import type { QuickBooksClient, QuickBooksCompanyInfo, QuickBooksConnectorOptions } from "./types"
import { isRecord, nonEmpty, realmId } from "./validation"
import { quickbooksEventsWebhook } from "./webhooks"
import { updateEntity } from "./write"

export type QuickBooksConnector = OAuthConnectorAdapter<"quickbooks", QuickBooksClient>

export function quickbooks(input: QuickBooksConnectorOptions): QuickBooksConnector {
  const options = { ...input, retry: input.retry ? { ...input.retry } : undefined }
  // Left out or blank, signing in and refreshing report it: a project loads without them.
  if (options.clientId !== undefined && typeof options.clientId !== "string")
    throw new Error("[SixbQuickBooks] clientId must be a string.")
  if (options.clientSecret !== undefined && typeof options.clientSecret !== "string")
    throw new Error("[SixbQuickBooks] clientSecret must be a string.")
  requireInProduction("SixbQuickBooks", {
    clientId: options.clientId,
    clientSecret: options.clientSecret,
  })

  if (options.environment !== "sandbox" && options.environment !== "production")
    throw new Error("[SixbQuickBooks] environment must be sandbox or production.")
  for (const [name, value, minimum] of [
    ["minorVersion", options.minorVersion ?? 75, 75],
    ["timeoutMs", options.timeoutMs ?? 1, 1],
    ["minDelayMs", options.minDelayMs ?? 0, 0],
    ["retry.maxRetries", options.retry?.maxRetries ?? 2, 0],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < minimum)
      throw new Error(`[SixbQuickBooks] ${name} must be an integer >= ${minimum}.`)
  }
  return {
    type: "quickbooks",
    webhooks: options.webhooks ? [quickbooksEventsWebhook(options.webhooks)] : undefined,
    authentication: createQuickBooksOAuth(options),
    async discoverAccounts(context, credentials) {
      const id = realmId(credentials.authorizationContext?.realmId)
      const http = await createQuickBooksHttp(
        context,
        {
          async get() {
            return { accessToken: credentials.accessToken, invalidate() {} }
          },
        },
        options,
        id,
        false
      )
      const company = await readCompany(http, id)
      return [{ id, label: company.CompanyName, description: company.LegalName }]
    },
    async connect(context) {
      context.signal.throwIfAborted()
      const id = realmId(context.account.id)
      const http = await createQuickBooksHttp(context, context.tokenSource, options, id, true)
      return {
        companyInfo: {
          get: () => readCompany(http, id),
          async update(input, options) {
            if (input.CompanyName !== undefined) nonEmpty(input.CompanyName, "CompanyName")
            return updateEntity(http, "CompanyInfo", input, options)
          },
        },
        preferences: createPreferencesResource(http),
        customers: createCustomersResource(http),
        vendors: createVendorsResource(http),
        employees: createEmployeesResource(http),
        accounts: createAccountsResource(http),
        items: createItemsResource(http),
        terms: createTermsResource(http),
        classes: createClassesResource(http),
        departments: createDepartmentsResource(http),
        customerTypes: createCustomerTypesResource(http),
        paymentMethods: createPaymentMethodsResource(http),
        budgets: createBudgetsResource(http),
        companyCurrencies: createCompanyCurrenciesResource(http),
        taxCodes: createTaxCodesResource(http),
        taxRates: createTaxRatesResource(http),
        taxAgencies: createTaxAgenciesResource(http),
        taxClassifications: createTaxClassificationsResource(http),
        taxPayments: createTaxPaymentsResource(http),
        exchangeRates: createExchangeRatesResource(http),
        estimates: createEstimatesResource(http),
        invoices: createInvoicesResource(http),
        salesReceipts: createSalesReceiptsResource(http),
        refundReceipts: createRefundReceiptsResource(http),
        payments: createPaymentsResource(http),
        creditMemos: createCreditMemosResource(http),
        bills: createBillsResource(http),
        billPayments: createBillPaymentsResource(http),
        vendorCredits: createVendorCreditsResource(http),
        purchases: createPurchasesResource(http),
        purchaseOrders: createPurchaseOrdersResource(http),
        deposits: createDepositsResource(http),
        transfers: createTransfersResource(http),
        journalEntries: createJournalEntriesResource(http),
        creditCardPayments: createCreditCardPaymentsResource(http),
        timeActivities: createTimeActivitiesResource(http),
        inventoryAdjustments: createInventoryAdjustmentsResource(http),
        reimburseCharges: createReimburseChargesResource(http),
        recurringTransactions: createRecurringTransactionsResource(http),
        cdc: createCdcResource(http),
        attachments: createAttachmentsResource(http),
        reports: createReportsResource(http),
      }
    },
  }
}

async function readCompany(
  http: Awaited<ReturnType<typeof createQuickBooksHttp>>,
  id: string
): Promise<QuickBooksCompanyInfo> {
  const body = await http.get(`companyinfo/${id}`)
  const company = isRecord(body) ? body.CompanyInfo : undefined
  // The authenticated URL selects the realm. CompanyInfo.Id is a separate entity ID
  // ("1" in the live sandbox), not the OAuth realmId.
  if (
    !isRecord(company) ||
    typeof company.Id !== "string" ||
    !company.Id.trim() ||
    typeof company.CompanyName !== "string" ||
    !company.CompanyName.trim()
  ) {
    throw new Error(
      "[SixbQuickBooks] CompanyInfo response does not identify the requested company."
    )
  }
  return company as unknown as QuickBooksCompanyInfo
}
