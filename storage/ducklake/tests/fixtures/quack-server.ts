import { DuckDBInstance } from "@duckdb/node-api"

/**
 * A Quack server for tests: serves the DuckDB catalog file in argv[2] on localhost with the token
 * in argv[3], on the port in argv[4] (0: any free one), and prints the port it took.
 */
const [path, token, port = "0"] = process.argv.slice(2)
if (!path || !token) throw new Error("Expected a catalog path and a token.")

const instance = await DuckDBInstance.create(path)
const connection = await instance.connect()
for (const extension of ["ducklake", "quack"]) {
  await connection.run(`INSTALL ${extension}`)
  await connection.run(`LOAD ${extension}`)
}

const served = await connection.runAndReadAll(
  `CALL quack_serve('quack:localhost:${Number(port)}', token = '${token}')`
)
const [server] = served.getRowObjectsJson()
console.log(JSON.stringify({ port: Number(String(server?.listen_uri).split(":").at(-1)) }))

// Serve until killed. The timer holds the connection: the server stops when it is collected.
setInterval(() => connection, 1 << 30)
