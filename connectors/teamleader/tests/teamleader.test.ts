import { describe, expect, test } from "bun:test"
import {
  customFieldsByDefinitionId,
  customFieldsByLabel,
  defineTeamleaderWebhook,
  TeamleaderApiError,
  teamleader,
} from "../src"
import { createTeamleaderClient } from "../src/client"
import type {
  TeamleaderCompanyAddressInput,
  TeamleaderContactAddressInput,
  TeamleaderCustomField,
  TeamleaderCustomFieldDefinition,
  TeamleaderDealCreateRequest,
  TeamleaderDealUpdateRequest,
  TeamleaderProductAddRequest,
  TeamleaderProductUpdateRequest,
  TeamleaderQuotationSendRequest,
} from "../src/types"

type IsExact<TActual, TExpected> = [TActual] extends [TExpected]
  ? [TExpected] extends [TActual]
    ? true
    : false
  : false

const contactAddressInputTypesAreExact: IsExact<
  TeamleaderContactAddressInput["type"],
  "invoicing" | "delivery" | "visiting"
> = true
const genericContactAddressFieldIsForbidden: IsExact<
  TeamleaderContactAddressInput["address"]["address"],
  undefined
> = true
const companyAddressInputTypesAreExact: IsExact<
  TeamleaderCompanyAddressInput["type"],
  "primary" | "invoicing" | "delivery" | "visiting"
> = true
const genericCompanyAddressFieldIsForbidden: IsExact<
  TeamleaderCompanyAddressInput["address"]["address"],
  undefined
> = true

type CapturedRequest = {
  readonly input: RequestInfo | URL
  readonly init: RequestInit | undefined
}

function mockFetch(
  implementation: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
): typeof fetch {
  return implementation as typeof fetch
}

function jsonResponse(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  })
}

describe("teamleader connector", () => {
  test("loads with an absent token, which the first call names before any request", async () => {
    let requests = 0

    for (const accessToken of [undefined, " "] as string[]) {
      const client = createTeamleaderClient({
        accessToken,
        fetch: mockFetch(() => {
          requests += 1
          return Promise.resolve(jsonResponse({ data: [] }))
        }),
      })
      const error = await client.deals.list().catch((caught: unknown) => caught)

      expect(String(error)).toContain("[SixbTeamleader] accessToken must not be empty.")
    }
    expect(requests).toBe(0)
  })

  test("connects an adapter that POSTs JSON with a resolved bearer token and forwards webhooks", async () => {
    const requests: CapturedRequest[] = []
    const webhook = defineTeamleaderWebhook("events").handle(() => {})
    const adapter = teamleader({
      accessToken: () => "resolved-token",
      webhooks: [webhook],
      fetch: mockFetch((input, init) => {
        requests.push({ input, init })
        return Promise.resolve(jsonResponse({ data: [{ id: "deal-1" }] }))
      }),
    })
    const client = await adapter.connect({
      projectId: "demo",
      connectorId: "teamleader",
      signal: new AbortController().signal,
    })

    const response = await client.deals.list({
      filter: { ids: ["deal-1"] },
      includes: "custom_fields",
    })

    const [request] = requests
    const headers = new Headers(request.init?.headers)

    expect(adapter.type).toBe("teamleader")
    expect(adapter.webhooks).toEqual([webhook])
    expect(String(request.input)).toBe("https://api.focus.teamleader.eu/deals.list")
    expect(request.init?.method).toBe("POST")
    expect(headers.get("authorization")).toBe("Bearer resolved-token")
    expect(headers.get("accept")).toBe("application/json")
    expect(headers.get("content-type")).toBe("application/json")
    expect(JSON.parse(String(request.init?.body))).toEqual({
      filter: { ids: ["deal-1"] },
      includes: "custom_fields",
    })
    expect(response.data).toEqual([{ id: "deal-1" }])
  })

  test("supports documented deal actions", async () => {
    const requests: CapturedRequest[] = []
    const client = createTeamleaderClient({
      accessToken: "test-token",
      fetch: mockFetch((input, init) => {
        requests.push({ input, init })
        const path = new URL(String(input)).pathname

        if (path === "/deals.create") {
          return Promise.resolve(
            jsonResponse({ data: { type: "deal", id: "deal-1" } }, { status: 201 })
          )
        }

        return Promise.resolve(new Response(undefined, { status: 204 }))
      }),
    })

    const createRequest: TeamleaderDealCreateRequest = {
      lead: {
        customer: { type: "company", id: "company-1" },
        contact_person_id: "contact-1",
      },
      title: "Interesting business deal",
      summary: "Additional information",
      source_id: "source-1",
      department_id: "department-1",
      responsible_user_id: "user-1",
      phase_id: "phase-1",
      estimated_value: { amount: 123.3, currency: "EUR" },
      estimated_probability: 0.75,
      estimated_closing_date: "2017-05-09",
      custom_fields: [{ id: "field-1", value: "BeHome" }],
      currency: { code: "EUR", exchange_rate: 1 },
      purchase_order_number: "000023",
    }
    const updateRequest: TeamleaderDealUpdateRequest = {
      id: "deal-1",
      title: "Updated deal",
      summary: null,
      source_id: null,
      department_id: null,
      responsible_user_id: null,
      estimated_value: null,
      estimated_probability: null,
      estimated_closing_date: null,
      custom_fields: [{ id: "field-1", value: ["BeHome", "Placard"] }],
      currency: { code: "EUR", exchange_rate: 1 },
      purchase_order_number: null,
    }
    const loseRequest = {
      id: "deal-1",
      reason_id: "lost-reason-1",
      extra_info: "Decision postponed",
    }

    const created = await client.deals.create(createRequest)
    await client.deals.update(updateRequest)
    await client.deals.move({ id: "deal-1", phase_id: "phase-2" })
    await client.deals.win({ id: "deal-1" })
    await client.deals.lose(loseRequest)
    await client.deals.delete({ id: "deal-1" })

    expect(created.data).toEqual({ type: "deal", id: "deal-1" })
    expect(requests.map((request) => new URL(String(request.input)).pathname)).toEqual([
      "/deals.create",
      "/deals.update",
      "/deals.move",
      "/deals.win",
      "/deals.lose",
      "/deals.delete",
    ])
    expect(requests.map((request) => JSON.parse(String(request.init?.body)))).toEqual([
      createRequest,
      updateRequest,
      { id: "deal-1", phase_id: "phase-2" },
      { id: "deal-1" },
      loseRequest,
      { id: "deal-1" },
    ])
  })

  test("supports documented quotation actions", async () => {
    const requests: CapturedRequest[] = []
    const client = createTeamleaderClient({
      accessToken: "test-token",
      fetch: mockFetch((input, init) => {
        requests.push({ input, init })
        const path = new URL(String(input)).pathname

        if (path === "/quotations.create") {
          return Promise.resolve(jsonResponse({ data: { type: "quotation", id: "quotation-1" } }))
        }

        if (path === "/quotations.download") {
          return Promise.resolve(
            jsonResponse({
              data: {
                location: "https://cdn.teamleader.eu/file",
                expires: "2018-02-05T16:44:33+00:00",
              },
            })
          )
        }

        return Promise.resolve(new Response(undefined, { status: 204 }))
      }),
    })

    const created = await client.quotations.create({
      deal_id: "deal-1",
      text: "Quotation text",
    })
    const download = await client.quotations.download({ id: "quotation-1", format: "pdf" })
    const sendRequest: TeamleaderQuotationSendRequest = {
      quotations: ["quotation-1"],
      recipients: { to: [{ email_address: "quentin@sixb.ai" }] },
      subject: "Quotation",
      content: "Sign your offer here #LINK",
      language: "fr",
    }
    await client.quotations.send(sendRequest)
    await client.quotations.update({ id: "quotation-1", text: "Updated text" })
    await client.quotations.accept({ id: "quotation-1" })
    await client.quotations.delete({ id: "quotation-1" })

    expect(created.data).toEqual({ type: "quotation", id: "quotation-1" })
    expect(download.data.location).toBe("https://cdn.teamleader.eu/file")
    expect(requests.map((request) => new URL(String(request.input)).pathname)).toEqual([
      "/quotations.create",
      "/quotations.download",
      "/quotations.send",
      "/quotations.update",
      "/quotations.accept",
      "/quotations.delete",
    ])
    expect(requests.map((request) => JSON.parse(String(request.init?.body)))).toEqual([
      { deal_id: "deal-1", text: "Quotation text" },
      { id: "quotation-1", format: "pdf" },
      sendRequest,
      { id: "quotation-1", text: "Updated text" },
      { id: "quotation-1" },
      { id: "quotation-1" },
    ])
  })

  test("supports documented product actions", async () => {
    const requests: CapturedRequest[] = []
    const client = createTeamleaderClient({
      accessToken: "test-token",
      fetch: mockFetch((input, init) => {
        requests.push({ input, init })
        const path = new URL(String(input)).pathname

        if (path === "/products.add") {
          return Promise.resolve(jsonResponse({ data: { type: "product", id: "product-1" } }))
        }

        return Promise.resolve(new Response(undefined, { status: 204 }))
      }),
    })

    const addRequest: TeamleaderProductAddRequest = {
      name: "Hosting",
      code: "HOST-001",
      description: "Product used for hosting web solutions",
      purchase_price: { amount: 50, currency: "EUR" },
      selling_price: { amount: 100, currency: "EUR" },
      unit_of_measure_id: "unit-1",
      price_list_prices: [
        { price_list_id: "price-list-1", price: { amount: 90, currency: "EUR" } },
      ],
      stock: { amount: 12 },
      configuration: { stock_threshold: { minimum: 4, action: "notify" } },
      department_id: "department-1",
      product_category_id: "category-1",
      tax_rate_id: "tax-rate-1",
      custom_fields: [{ id: "field-1", value: "external-reference" }],
    }
    const updateRequest: TeamleaderProductUpdateRequest = {
      id: "product-1",
      name: "Updated hosting",
      code: null,
      description: null,
      purchase_price: null,
      selling_price: { amount: 120, currency: "EUR" },
      unit_of_measure_id: null,
      price_list_prices: [
        { price_list_id: "price-list-1", price: { amount: 110, currency: "EUR" } },
      ],
      stock: { amount: 10 },
      configuration: null,
      department_id: "department-1",
      product_category_id: "category-1",
      tax_rate_id: "tax-rate-1",
      custom_fields: [{ id: "field-1", value: "updated-reference" }],
    }

    const added = await client.products.add(addRequest)
    await client.products.update(updateRequest)
    await client.products.delete({ id: "product-1" })

    expect(added.data).toEqual({ type: "product", id: "product-1" })
    expect(requests.map((request) => new URL(String(request.input)).pathname)).toEqual([
      "/products.add",
      "/products.update",
      "/products.delete",
    ])
    expect(requests.map((request) => JSON.parse(String(request.init?.body)))).toEqual([
      addRequest,
      updateRequest,
      { id: "product-1" },
    ])
  })

  test("supports every documented contact endpoint", async () => {
    expect(contactAddressInputTypesAreExact).toBe(true)
    expect(genericContactAddressFieldIsForbidden).toBe(true)

    const requests: CapturedRequest[] = []
    const client = createTeamleaderClient({
      accessToken: "test-token",
      fetch: mockFetch((input, init) => {
        requests.push({ input, init })
        const path = new URL(String(input)).pathname

        if (path === "/contacts.list") {
          return Promise.resolve(jsonResponse({ data: [] }))
        }

        if (path === "/contacts.info") {
          return Promise.resolve(jsonResponse({ data: { id: "contact-1" } }))
        }

        if (path === "/contacts.add") {
          return Promise.resolve(
            jsonResponse({ data: { type: "contact", id: "contact-1" } }, { status: 201 })
          )
        }

        return Promise.resolve(new Response(undefined, { status: 204 }))
      }),
    })

    const addRequest = {
      first_name: "John",
      last_name: "Smith",
      emails: [{ type: "primary", email: "john@example.com" }],
      salutation: "Mr",
      telephones: [{ type: "mobile", number: "+32470000000" }],
      website: "https://example.com",
      addresses: [
        {
          type: "invoicing",
          address: {
            addressee: "John Smith",
            line_1: "Dok Noord 3A 101",
            postal_code: "9000",
            city: "Ghent",
            country: "BE",
            area_level_two_id: "area-1",
          },
        },
      ],
      language: "en",
      gender: "prefers_not_to_say",
      birthdate: "1989-08-19",
      iban: "BE12123412341234",
      bic: "BICBANK",
      national_identification_number: "01234567-X",
      remarks: "Met at expo",
      tags: ["prospect", "expo"],
      custom_fields: [{ id: "field-1", value: "external-reference" }],
      marketing_mails_consent: false,
    } as const
    const updateRequest = {
      id: "contact-1",
      first_name: null,
      last_name: "Jones",
      salutation: null,
      emails: [{ type: "primary", email: null }],
      telephones: null,
      website: null,
      addresses: [],
      language: "fr",
      gender: null,
      birthdate: null,
      iban: null,
      bic: null,
      national_identification_number: "19346758-T",
      remarks: null,
      tags: [],
      custom_fields: [{ id: "field-1", value: "updated-reference" }],
      custom_fields_update_strategy: "partial",
      marketing_mails_consent: true,
    } as const
    const tagRequest = { id: "contact-1", tags: ["customer", "newsletter"] } as const
    const untagRequest = { id: "contact-1", tags: ["prospect"] } as const
    const linkRequest = {
      id: "contact-1",
      company_id: "company-1",
      position: "CEO",
      decision_maker: true,
    } as const
    const unlinkRequest = { id: "contact-1", company_id: "company-1" } as const
    const updateLinkRequest = {
      id: "contact-1",
      company_id: "company-1",
      position: "CTO",
      decision_maker: false,
    } as const
    const uploadAvatarRequest = { id: "contact-1", image: null } as const

    await client.contacts.list({
      filter: { status: "active", marketing_mails_consent: true },
      includes: "custom_fields,price_list",
    })
    await client.contacts.info({ id: "contact-1" })
    const added = await client.contacts.add(addRequest)
    await client.contacts.update(updateRequest)
    await client.contacts.delete({ id: "contact-1" })
    await client.contacts.tag(tagRequest)
    await client.contacts.untag(untagRequest)
    await client.contacts.linkToCompany(linkRequest)
    await client.contacts.unlinkFromCompany(unlinkRequest)
    await client.contacts.updateCompanyLink(updateLinkRequest)
    await client.contacts.uploadAvatar(uploadAvatarRequest)

    expect(added.data).toEqual({ type: "contact", id: "contact-1" })
    expect(requests.map((request) => new URL(String(request.input)).pathname)).toEqual([
      "/contacts.list",
      "/contacts.info",
      "/contacts.add",
      "/contacts.update",
      "/contacts.delete",
      "/contacts.tag",
      "/contacts.untag",
      "/contacts.linkToCompany",
      "/contacts.unlinkFromCompany",
      "/contacts.updateCompanyLink",
      "/contacts.uploadAvatar",
    ])
    expect(requests.map((request) => JSON.parse(String(request.init?.body)))).toEqual([
      {
        filter: { status: "active", marketing_mails_consent: true },
        includes: "custom_fields,price_list",
      },
      { id: "contact-1" },
      addRequest,
      updateRequest,
      { id: "contact-1" },
      tagRequest,
      untagRequest,
      linkRequest,
      unlinkRequest,
      updateLinkRequest,
      uploadAvatarRequest,
    ])
  })

  test("supports every documented company endpoint", async () => {
    expect(companyAddressInputTypesAreExact).toBe(true)
    expect(genericCompanyAddressFieldIsForbidden).toBe(true)

    const requests: CapturedRequest[] = []
    const client = createTeamleaderClient({
      accessToken: "test-token",
      fetch: mockFetch((input, init) => {
        requests.push({ input, init })
        const path = new URL(String(input)).pathname

        if (path === "/companies.list") {
          return Promise.resolve(jsonResponse({ data: [] }))
        }

        if (path === "/companies.info") {
          return Promise.resolve(jsonResponse({ data: { id: "company-1" } }))
        }

        if (path === "/companies.add") {
          return Promise.resolve(
            jsonResponse({ data: { type: "company", id: "company-1" } }, { status: 201 })
          )
        }

        return Promise.resolve(new Response(undefined, { status: 204 }))
      }),
    })

    const addRequest = {
      name: "Pied Piper",
      business_type_id: "business-type-1",
      vat_number: "BE0899623035",
      national_identification_number: "63326426",
      emails: [
        { type: "primary", email: "info@piedpiper.eu" },
        { type: "invoicing", email: "invoicing@piedpiper.eu" },
      ],
      telephones: [
        { type: "phone", number: "092980615" },
        { type: "fax", number: "092980616" },
      ],
      website: "https://piedpiper.com",
      addresses: [
        {
          type: "primary",
          address: {
            addressee: "Pied Piper",
            line_1: "Dok Noord 3A 101",
            postal_code: "9000",
            city: "Ghent",
            country: "BE",
            area_level_two_id: "area-1",
          },
        },
      ],
      iban: "BE12123412341234",
      bic: "BICBANK",
      language: "en",
      responsible_user_id: "user-1",
      remarks: "Met at expo",
      tags: ["prospect", "expo"],
      custom_fields: [{ id: "field-1", value: "external-reference" }],
      marketing_mails_consent: false,
      preferred_currency: "EUR",
    } as const
    const updateRequest = {
      id: "company-1",
      name: "Pied Piper Europe",
      business_type_id: null,
      vat_number: null,
      national_identification_number: null,
      emails: [{ type: "primary", email: "hello@piedpiper.eu" }],
      telephones: [{ type: "phone", number: "092980617" }],
      website: "https://piedpiper.eu",
      addresses: [],
      iban: null,
      bic: null,
      language: null,
      responsible_user_id: null,
      remarks: null,
      tags: [],
      custom_fields: [{ id: "field-1", value: "updated-reference" }],
      custom_fields_update_strategy: "partial",
      marketing_mails_consent: true,
      preferred_currency: null,
    } as const
    const tagRequest = { id: "company-1", tags: ["customer", "newsletter"] } as const
    const untagRequest = { id: "company-1", tags: ["prospect"] } as const
    const uploadLogoRequest = { id: "company-1", image: null } as const

    await client.companies.list({
      filter: {
        email: { type: "primary", email: "info@piedpiper.eu" },
        ids: ["company-1"],
        term: "Pied Piper",
        updated_since: "2016-02-04T16:44:33+00:00",
        tags: ["prospect"],
        vat_number: "BE0899623035",
        national_identification_number: "63326426",
        status: "active",
        marketing_mails_consent: false,
      },
      page: { size: 20, number: 1 },
      sort: [{ field: "name", order: "asc" }],
      includes: "custom_fields,price_list",
    })
    await client.companies.info({
      id: "company-1",
      includes: "related_companies,related_contacts",
    })
    const added = await client.companies.add(addRequest)
    await client.companies.update(updateRequest)
    await client.companies.delete({ id: "company-1" })
    await client.companies.tag(tagRequest)
    await client.companies.untag(untagRequest)
    await client.companies.uploadLogo(uploadLogoRequest)

    expect(added.data).toEqual({ type: "company", id: "company-1" })
    expect(requests.map((request) => new URL(String(request.input)).pathname)).toEqual([
      "/companies.list",
      "/companies.info",
      "/companies.add",
      "/companies.update",
      "/companies.delete",
      "/companies.tag",
      "/companies.untag",
      "/companies.uploadLogo",
    ])
    expect(requests.map((request) => JSON.parse(String(request.init?.body)))).toEqual([
      {
        filter: {
          email: { type: "primary", email: "info@piedpiper.eu" },
          ids: ["company-1"],
          term: "Pied Piper",
          updated_since: "2016-02-04T16:44:33+00:00",
          tags: ["prospect"],
          vat_number: "BE0899623035",
          national_identification_number: "63326426",
          status: "active",
          marketing_mails_consent: false,
        },
        page: { size: 20, number: 1 },
        sort: [{ field: "name", order: "asc" }],
        includes: "custom_fields,price_list",
      },
      { id: "company-1", includes: "related_companies,related_contacts" },
      addRequest,
      updateRequest,
      { id: "company-1" },
      tagRequest,
      untagRequest,
      uploadLogoRequest,
    ])
  })

  test("exposes quotation reference endpoints", async () => {
    const requests: CapturedRequest[] = []
    const client = createTeamleaderClient({
      accessToken: "test-token",
      fetch: mockFetch((input, init) => {
        requests.push({ input, init })
        const path = new URL(String(input)).pathname

        if (path === "/products.info") {
          return Promise.resolve(jsonResponse({ data: { id: "product-1", name: "Product" } }))
        }

        if (path === "/paymentTerms.list") {
          return Promise.resolve(
            jsonResponse({ data: [{ id: "term-1" }], meta: { default: "term-1" } })
          )
        }

        return Promise.resolve(jsonResponse({ data: [] }))
      }),
    })

    await client.products.list({ filter: { term: "kitchen" }, page: { size: 20 } })
    await client.products.info({ id: "product-1", includes: "suppliers" })
    await client.productCategories.list({ filter: { department_id: "department-1" } })
    await client.priceLists.list({ filter: { ids: ["price-list-1"] } })
    await client.taxRates.list({ filter: { department_id: "department-1" } })
    await client.unitsOfMeasure.list()
    const paymentTerms = await client.paymentTerms.list()
    await client.paymentMethods.list({ filter: { status: ["active"] }, page: { size: 20 } })
    await client.documentTemplates.list({
      filter: {
        department_id: "department-1",
        document_type: "quotation",
        status: ["active"],
      },
    })

    expect(paymentTerms.meta?.default).toBe("term-1")
    expect(requests.map((request) => new URL(String(request.input)).pathname)).toEqual([
      "/products.list",
      "/products.info",
      "/productCategories.list",
      "/priceLists.list",
      "/taxRates.list",
      "/unitsOfMeasure.list",
      "/paymentTerms.list",
      "/paymentMethods.list",
      "/documentTemplates.list",
    ])
    expect(requests.map((request) => JSON.parse(String(request.init?.body)))).toEqual([
      { filter: { term: "kitchen" }, page: { size: 20 } },
      { id: "product-1", includes: "suppliers" },
      { filter: { department_id: "department-1" } },
      { filter: { ids: ["price-list-1"] } },
      { filter: { department_id: "department-1" } },
      {},
      {},
      { filter: { status: ["active"] }, page: { size: 20 } },
      {
        filter: {
          department_id: "department-1",
          document_type: "quotation",
          status: ["active"],
        },
      },
    ])
  })

  test("paginates listAll requests", async () => {
    const requestedPages: number[] = []
    const client = createTeamleaderClient({
      accessToken: "test-token",
      fetch: mockFetch((_, init) => {
        const body = JSON.parse(String(init?.body))
        const pageNumber = body.page.number
        requestedPages.push(pageNumber)

        return Promise.resolve(
          jsonResponse({
            data:
              pageNumber === 1 ? [{ id: "contact-1" }, { id: "contact-2" }] : [{ id: "contact-3" }],
            meta: {
              matches: 3,
              page: { size: 2, number: pageNumber },
            },
          })
        )
      }),
    })

    const contacts = []
    for await (const contact of client.contacts.listAll(
      { filter: { status: "active" } },
      { pageSize: 2 }
    )) {
      contacts.push(contact)
    }

    expect(requestedPages).toEqual([1, 2])
    expect(contacts.map((contact) => contact.id)).toEqual(["contact-1", "contact-2", "contact-3"])
  })

  test("preserves and formats every Teamleader API error", async () => {
    const errors = [
      {
        title: "address must not be present",
        key: "validation_error",
        meta: { field: "addresses[0].address.address" },
      },
      {
        title: 'type must be in { "invoicing", "delivery", "visiting" }',
        key: "validation_error",
        meta: { field: "addresses[0].type" },
      },
    ]
    const client = createTeamleaderClient({
      accessToken: "test-token",
      fetch: mockFetch(() => Promise.resolve(jsonResponse({ errors }, { status: 400 }))),
    })

    try {
      await client.contacts.add({ last_name: "Smith" })
      throw new Error("Expected request to fail")
    } catch (error) {
      expect(error).toBeInstanceOf(TeamleaderApiError)
      expect((error as TeamleaderApiError).status).toBe(400)
      expect((error as TeamleaderApiError).errors).toEqual(errors)
      expect((error as Error).message).toBe(
        "[SixbTeamleader] API request failed with 400: " +
          "addresses[0].address.address: address must not be present; " +
          'addresses[0].type: type must be in { "invoicing", "delivery", "visiting" }'
      )
    }
  })

  test("registers and unregisters outgoing webhooks", async () => {
    const bodies: unknown[] = []
    const client = createTeamleaderClient({
      accessToken: "test-token",
      fetch: mockFetch((_, init) => {
        bodies.push(JSON.parse(String(init?.body)))
        return Promise.resolve(new Response(undefined, { status: 204 }))
      }),
    })

    const registration = {
      url: "https://example.com/teamleader",
      types: ["deal.updated", "company.updated"] as const,
    }

    await client.webhooks.register(registration)
    await client.webhooks.unregister(registration)

    expect(bodies).toEqual([registration, registration])
  })
})

describe("custom field helpers", () => {
  const customFields: TeamleaderCustomField[] = [
    {
      definition: { type: "customFieldDefinition", id: "field-1" },
      value: "Alpha",
    },
    {
      definition: { type: "customFieldDefinition", id: "field-2" },
      value: 42,
    },
  ]

  const definitions: TeamleaderCustomFieldDefinition[] = [
    { id: "field-1", label: "Region" },
    { id: "field-2", label: "Score" },
  ]

  test("maps custom fields by definition id", () => {
    expect([...customFieldsByDefinitionId(customFields)]).toEqual([
      ["field-1", "Alpha"],
      ["field-2", 42],
    ])
  })

  test("maps custom fields by label", () => {
    expect([...customFieldsByLabel(customFields, definitions)]).toEqual([
      ["Region", "Alpha"],
      ["Score", 42],
    ])
  })
})

describe("defineTeamleaderWebhook", () => {
  test("builds a JSON POST webhook with a caller-typed body and idempotency key", async () => {
    type DealUpdatedBody = {
      readonly type: "deal.updated"
      readonly subject: {
        readonly type: "deal"
        readonly id: string
      }
    }

    const webhook = defineTeamleaderWebhook<DealUpdatedBody>("events")
      .idempotencyKey(({ body }) => body.subject.id)
      .handle(({ body }) => ({
        status: 200,
        body: { id: body.subject.id },
      }))

    const payload = { type: "deal.updated", subject: { type: "deal", id: "deal-1" } } as const
    const body = webhook.body.parse(payload)
    const idempotencyKey = await webhook.idempotencyKey?.({
      body,
      rawBody: new Uint8Array(),
      request: new Request("https://example.com"),
      connector: {} as never,
      webhook: {
        id: "events",
        method: "POST",
        route: "/api/webhooks/teamleader/events",
        bodyFormat: "json",
      },
    })

    expect(webhook.kind).toBe("webhook")
    expect(webhook.method).toBe("POST")
    expect(webhook.body.format).toBe("json")
    expect(body).toEqual(payload)
    expect(idempotencyKey).toBe("deal-1")
  })
})
