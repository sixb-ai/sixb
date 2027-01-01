import {
  BlobServiceClient,
  type ContainerClient,
  ContainerSASPermissions,
  generateBlobSASQueryParameters,
  SASProtocol,
  StorageSharedKeyCredential,
} from "@azure/storage-blob"

// The Azurite of `docker-compose.yml`.

const AZURE_ACCOUNT = "sixbtest"
const AZURE_ACCOUNT_KEY = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY="
export const AZURE_CONTAINER = "sixb-ducklake"

const BLOB_ENDPOINT = `http://127.0.0.1:19010/${AZURE_ACCOUNT}`

export const AZURE_CONNECTION_STRING = `DefaultEndpointsProtocol=http;AccountName=${AZURE_ACCOUNT};AccountKey=${AZURE_ACCOUNT_KEY};BlobEndpoint=${BLOB_ENDPOINT};`

/** The test container through Azure's own client, beside DuckDB's. */
export function azureContainer(): ContainerClient {
  return BlobServiceClient.fromConnectionString(AZURE_CONNECTION_STRING).getContainerClient(
    AZURE_CONTAINER
  )
}

/** Every blob under a prefix of the test container. */
export async function listContainer(prefix: string): Promise<string[]> {
  const names: string[] = []
  for await (const blob of azureContainer().listBlobsFlat({ prefix })) names.push(blob.name)
  return names.sort()
}

/** A connection string that allows only `permissions` on the test container: "rl" reads and lists. */
export function azureConnectionStringAllowing(permissions: string): string {
  const signature = generateBlobSASQueryParameters(
    {
      containerName: AZURE_CONTAINER,
      permissions: ContainerSASPermissions.parse(permissions),
      expiresOn: new Date(Date.now() + 3_600_000),
      protocol: SASProtocol.HttpsAndHttp,
    },
    new StorageSharedKeyCredential(AZURE_ACCOUNT, AZURE_ACCOUNT_KEY)
  )
  return `BlobEndpoint=${BLOB_ENDPOINT};SharedAccessSignature=${signature}`
}
