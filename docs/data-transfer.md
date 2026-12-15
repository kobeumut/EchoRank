# Export and import

**Settings → Data** moves everything a server stores to another EchoRank, or keeps a copy of it: one file out, one
file in. Nothing has to be copied on the server itself, so it also works where you have no shell (a container
behind a reverse proxy). Rows travel through Prisma and not as a database file, so the file is not tied to SQLite;
only SQLite to SQLite is tested.

## What the file holds

Every site with its crawl sessions, pages, knowledge graph, audits, actions, visibility records, products, reports,
marketing runs and so on, plus the server-wide data: settings (`AppSetting`), personal API tokens and paired agent
devices. Two tables are left out because they mean nothing elsewhere: the login rate limiter and the agent job queue.

The list is read from the Prisma schema, so a model added later is carried without touching the export code
(`src/lib/data-transfer/models.ts`).

**Treat the file like the database.** It holds integration keys as they are stored (`Site.integrations`: encrypted
with `SECRETS_ENCRYPTION_KEY` if the source server has one, otherwise plain) and the hashes of API and device tokens.
A server that imports encrypted integration keys needs the same `SECRETS_ENCRYPTION_KEY` to read them.

Format: gzip-compressed text, one JSON value per line.

```
{"format":"echorank-export","version":1,"app":"0.1.1","exportedAt":"…","models":{"Site":7,…}}
{"m":"Site","r":{"id":"…","url":"https://example.com",…}}        parents before children
…
{"end":true,"rows":113187}                                         a file without it was cut short
```

The export is not a snapshot. Rows written while it runs may be missing, or arrive without their parent; the import
reports those as failed and carries on. For an exact copy, export while no audit or product check is running.

## Importing

1. **Choose the file.** It is uploaded in 4 MB chunks, so body-size limits of a proxy do not matter.
2. **The server reads it without writing** and shows what it found: each site and each server-wide group, how many
   records are new and how many are already here.
3. **Choose what happens to what is already here**, per site and per group:

   | Choice | Records that are here | Records that are missing |
   | --- | --- | --- |
   | **Keep existing** (default) | stay as they are | are added |
   | **Use imported** | are overwritten from the file | are added |
   | **Skip** | stay as they are | are not added |

   Nothing is ever deleted: a record that exists here and not in the file stays, whatever you choose.
4. **Start the import.** It runs in the background; the page shows progress and can be reloaded.

A record is "already here" when it has the same id, or the same unique key under another id. The second case is a
site that was added separately on both servers: it shows as *same address, added separately on both servers*. Its
records are merged into the site that is here, and everything that pointed at the file's ids (pages, graph relations,
product discrepancies, …) follows the ids here.

Rows are written in batches, not in one transaction. An import that stops half-way (an error, a restart, Cancel)
leaves what it wrote; importing the same file again with **Keep existing** adds only the rest.

A file from an older version imports: fields it does not have get their defaults. A file from a newer format version
is refused; unknown fields and models from a newer app version are left out and counted.

## Who may use it

The dashboard session or `API_TOKEN`, never a personal `ert_` token: an export contains every secret the server
stores, and an import can add API tokens and devices. Without `API_TOKEN` (an open local install) only the dashboard
itself.

## API

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/api/settings/data/export` | The export file (`application/gzip`, streamed) |
| `GET` | `/api/settings/data/import` | The import in progress: `{ job: { id, state, received, processed, total, analysis, result, error } \| null }` |
| `POST` | `/api/settings/data/import` | Start an upload (one import at a time; replaces one that is not running) |
| `PUT` | `/api/settings/data/import/:id?offset=&length=` | One chunk of the file, at most 8 MB, in order |
| `POST` | `/api/settings/data/import/:id/analyze` | `{ size }`: read the uploaded file against the database, without writing |
| `POST` | `/api/settings/data/import/:id/run` | `{ sites: { <site id in the file>: "keep" \| "replace" \| "skip" }, models: { <Model>: … } }`: write it |
| `DELETE` | `/api/settings/data/import/:id` | Cancel and remove the uploaded file |

`state` goes `uploading → analyzing → ready → importing → done`, or `failed` with `error` one of `invalid_file`,
`incomplete_file`, `unsupported_version`, `too_large`, `internal`.

From a shell:

```bash
curl -fH "Authorization: Bearer $API_TOKEN" https://echorank.example.com/api/settings/data/export -o echorank-export.ndjson.gz
```

The uploaded file waits in the server's temporary directory (`ECHORANK_IMPORT_DIR` to change it) and is removed when
the import ends, is cancelled, or is left alone for six hours.
