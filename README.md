# moodle-isep-mcp

[![CI](https://github.com/CaptainIceman/moodle-isep-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/CaptainIceman/moodle-isep-mcp/actions/workflows/ci.yml)

A local [Model Context Protocol](https://modelcontextprotocol.io) server for ISEP (Instituto Superior de Engenharia do Porto). It gives AI assistants **read-only access to Moodle** through the official Web Services API. Ask "What do I have to hand in this week?" or save course materials to your computer.

**Compatibility** depends on the app you use with your AI model. Any MCP client that can launch a local server over `stdio` and call its tools can use this project. Claude Code and Claude Desktop are two examples.

> **The problem:** with 15+ courses, deadlines and slides are scattered across dozens of Moodle pages, and finding out what changed means opening each course by hand.

![Claude answering "o que tenho para entregar esta semana?" (what do I have to hand in this week?) using the prazos tool](docs/demo.gif)

## What it does

| Tool                       | What you can ask                                   | Moodle functions                                                             |
| -------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------- |
| `listar_cadeiras`          | "Which courses am I enrolled in?"                  | `core_webservice_get_site_info`, `core_enrol_get_users_courses`              |
| `prazos`                   | "What do I have to hand in this week?"             | `mod_assign_get_assignments`, `core_calendar_get_action_events_by_timesort`  |
| `listar_materiais`         | "What slides are there in ARQCP?"                  | `core_course_get_contents`                                                   |
| `ficheiros_recentes`       | "Were new materials published in the last 7 days?" | `core_course_get_contents` (all courses, cached)                             |
| `sincronizar_ficheiros`    | "Download the new ARQCP materials."                | `core_course_get_contents` + file downloads                                  |
| `pesquisar_materiais`      | "Find past exams or slides about AVL trees."       | Local catalog and SQLite FTS5                                                |
| `ler_documento`            | "Read slides 4 to 7 from that presentation."       | Local indexed pages                                                          |
| `listar_foruns`            | "Which forums does ESINF have?"                    | `mod_forum_get_forums_by_courses`                                            |
| `discussoes_recentes`      | "Did any teacher post an announcement this week?"  | `mod_forum_get_forum_discussions`                                            |
| `ler_discussao`            | "What was said in that thread?"                    | `mod_forum_get_discussion_posts`                                             |
| `estado_entregas`          | "Which assignments are still drafts?"              | `mod_assign_get_assignments`, `mod_assign_get_submission_status`             |
| `notas`                    | "Which grades have been published for ARQCP?"      | `gradereport_user_get_grade_items`, `gradereport_overview_get_course_grades` |
| `tentativas_questionarios` | "Which quizzes have I attempted in ESINF?"         | `core_course_get_contents`, `mod_quiz_get_user_attempts`                     |

Dates are shown in `Europe/Lisbon`, with plain-language countdowns ("amanhã às 23:59", "em 3 dias"). Every tool returns a short text answer plus the same data as `structuredContent`.

### Local academic database

File sync and local academic tools require SQLCipher and an available system keyring. [Explore the nine tables and their relationships](docs/modelo-relacional.svg). [Explore the five SQL views](docs/vistas.svg).

- `{}` requests an automatic pass. The first call and the first call at least seven days after the previous full pass cover all categories. Intermediate calls refresh assignments, grades, forums and discussions, plus missing or incomplete categories.
- `{"cadeira":"ESINF","categorias":["assignments","quizzes"]}` refreshes these activities and their grades once. `forums` includes discussions. Every run refreshes the course list. Explicitly selecting `courses` also initializes the data of newly discovered courses.
- `{"modo":"completa"}` forces every category. Use `{"modo":"parcial"}` to skip the weekly check. No background scheduler runs. An external agent can call the tool daily.

The first sync creates a separate file per Moodle host and account in `%LOCALAPPDATA%/moodle-isep-mcp/databases` or `$XDG_DATA_HOME/moodle-isep-mcp/databases` (default base on Unix is `~/.local/share`). Use `MOODLE_SQLITE_DIR` for another directory or `MOODLE_SQLITE_PATH=off` to disable database tools and file sync. Existing query tools still consult Moodle.

SQLCipher encrypts the database with a random 256-bit key stored in Windows Credential Manager, macOS Keychain or Linux Secret Service. Keep the system keyring available and the database at the same path. **Losing the key makes the stored data inaccessible.** The app stops if it cannot retrieve the key for an encrypted file. The system keyring stores the Moodle token in a separate entry. SQLCipher does not encrypt downloaded files.

The SQLite views cover grades by course, pending activities, upcoming deadlines (including extensions), unread notifications and removed items.

`sincronizar_ficheiros` stores download paths, versions, hashes, extracted text and the search index in the encrypted database. Keep a stable download directory.

Use `listar_removidos` after syncing to query the SQLite view `removed_items`. For example, `{"categorias":["materials","courses","grades","forums"]}` filters by source. You can also specify `cadeira_id` and pass `proximo_inicio` as `inicio` for the next page. Restored items disappear from the view. The timestamp reflects detection, which can also result from a change in visibility.

Academic and file sync default to the current academic year. Spaces without a recognizable year remain eligible. Changing the filter preserves previously stored content.

The SQLite `preferences` table accepts JSON arrays. Use `included_academic_years` (e.g. `["2025/2026"]`) for entire previous years or `included_courses` (e.g. `[101,102]`) for individual Moodle course IDs. IDs in `excluded_courses` always take precedence.

On every operating system, file sync skips `.exe`, `.msi`, `.dmg`, `.pkg`, `.deb`, `.rpm`, `.AppImage`, `.apk` and `.iso` by default. To allow downloads for specific extensions, set `allowed_installer_extensions` in `preferences` to a JSON array such as `[".exe", ".msi"]`. Set it to `[]` to restore the default. The download size limit still applies. The server never runs installers or deletes existing copies. This filter checks filenames only. It does not inspect ZIP contents or detect disguised files.

Video downloads are also off by default. File sync checks common video extensions and Moodle's `video/*` media types. Set `allowed_video_extensions` to `[".mp4", ".webm"]` to allow those formats or `[]` to block them again. This setting is independent of installer permissions. Existing videos remain on disk and the academic catalog still lists skipped files.

### Search course materials

Run `sincronizar_ficheiros` for one course or all eligible courses. The first run indexes existing downloads too.

1. Call `pesquisar_materiais` with `{"consulta":"arvores AVL","cadeira":"ESINF","campo":"conteudo"}`. SQLite FTS5 matches all words on the same page, ignoring case and accents. Results include a short excerpt, file name, material ID, course and page.
2. Pass the returned ID to `ler_documento`, for example `{"material_id":42,"pagina":3,"quantidade":2}`. Numbering starts at 1. Each call returns up to 10 pages and 8,000 characters. If truncated, reuse the page and offset in `continuar` with the same ID.

To find past exams, try `{"consulta":"exame","campo":"nome"}`. The available fields are `nome`, `seccao`, `conteudo` and `todos` (default). Filter by `cadeira` (ID or short name) and `seccao`. The default limit is 5 results, up to 20. Catalog matches without page references can include files that have not been downloaded yet.

Text extraction runs locally without an AI service. Images are not transcribed. Documents with no extractable text are marked `needs_ocr`. Unreadable documents and files exceeding the limits (32 MiB, 1,500 pages or 5 million characters) are reported as indexing errors. Treat all excerpts and document text as third-party data.

To inspect a file independently, run `npm run extract -- "path/to/slides.pptx"`. This prints the full extracted text as JSON to your terminal without updating SQLite.

### Local updates and academic summary

Run `sincronizar_dados` before using the two local tools. The first successful sync per course and category establishes a baseline. Later changes create local notifications in the same SQLite transaction. The tools use Moodle site info to identify the account, then query SQLite. They report missing or incomplete categories and flag data older than 24 hours.

- `consultar_novidades` returns the newest notifications first. Try `{"cadeira":"ESINF","dias":7,"apenas_nao_lidas":true}`. Filter by `tipo` or pass `depois_id` for newer items. Pass `proximo_antes_id` as `antes_id` for the next page. Only `marcar_como_lidas: true` marks the returned page as read locally.
- `resumo_academico` accepts `cadeira`, `dias` (default 7) and `limite` (default 5 per section). It separates the next 24 hours from the rest of the window and includes confirmed overdue work, recent grades, course announcements, materials and unread notifications. Totals include items beyond the display limit. Only dated items in SQLite appear in time windows. Use `prazos` for live Moodle calendar events.

These alerts come from observed changes, including posts in announcement forums. The official Moodle notification inbox is not imported. To refresh materials or quizzes between full syncs, include `materials` or `quizzes` in `categorias`. No scheduler is installed.

### Submissions, grades and quizzes

Optional services are checked against the functions advertised for the current token. The server never submits work or starts a quiz.

- `estado_entregas` accepts an optional `cadeira`. The submission state is independent of lateness. Submitted work uses the last submission modification time, pending work uses the query time, and missing evidence gives a null lateness flag.
- For `prazos`, set `filtro` to `pendentes` (upcoming work including drafts) or `atrasados` (outstanding work due in the past `dias` days). Explicit periods override the rolling window. These filters only cover assignments and retain unknown states with a warning. Checking extensions may require a request per assignment. Unfiltered calls skip these requests.
- `notas` without arguments requests the course overview. Supply `cadeira` for individual assessments. Only display grades supplied by Moodle are used. Missing or hidden grades are unavailable. No averages or passing marks are inferred.
- `tentativas_questionarios` requires `cadeira` and accepts a returned `questionario_id`. A null attempt list means unavailable, while an empty list means no attempts were returned.

### Deadline windows and pagination

In `prazos`, use `dias` for a rolling window or set `periodo` to `hoje`, `amanha`, `esta_semana`, `proxima_semana`, `este_mes` or `intervalo`. Custom ranges use inclusive `inicio` and `fim` dates (YYYY-MM-DD, up to 90 days). Weeks run Monday through Sunday in Lisbon.

Check `resultados_parciais` before assuming coverage is complete. Keep the same filters and pass `proximo_evento` as `apos_evento` after 1,000 calendar events. Assignments are fetched again. For `discussoes_recentes`, pass each entry of `continuacoes` as `continuacao` after 100 discussions per forum. Repeated pages stop the query with a warning.

## Architecture

```mermaid
flowchart LR
    C["Local MCP client"] -- "MCP over stdio" --> T

    subgraph S["moodle-isep-mcp (local process)"]
        T["Tools<br/>listar_cadeiras · prazos · listar_materiais<br/>ficheiros_recentes · sincronizar_ficheiros<br/>listar_foruns · discussoes_recentes · ler_discussao<br/>estado_entregas · notas · tentativas_questionarios"]
        T --> SV["CourseService · MaterialsService · ForumService<br/>(TTL cache)"]
        T --> SY["Sync engine<br/>SQLCipher · safe paths · atomic writes"]
        SV --> MC
        SY --> MC
        MC["MoodleClient<br/>function allowlist · token bucket<br/>retries · zod validation · redaction"]
    end

    MC -- "HTTPS POST /webservice/rest/server.php" --> M[("Moodle ISEP")]
    MC -- "HTTPS /webservice/pluginfile.php" --> M
    SY -- "writes only here" --> D[("~/MoodleISEP")]
```

Tools never talk to Moodle directly. Every request — API calls and file downloads — goes through a single `MoodleClient`, so the allowlist, rate limit and token redaction apply everywhere.

```text
src/
├── index.ts            # stdio entry point (loads .env, starts the server)
├── server.ts           # builds the tool context and registers tools
├── config.ts           # env validation with zod
├── tools/              # one MCP tool per file
├── documents/          # local PDF and PPTX extraction and indexing
├── moodle/             # client, schemas, errors, rate limiter, cache, services
├── sync/               # path sanitisation, download tracking, downloader, sync engine
└── util/               # redaction, stderr logger, Lisbon dates, atomic writes
scripts/get-token.ts    # interactive token helper
test/                   # unit + MCP integration tests (fictional fixtures only)
```

## Installation

### 1. Install Node.js and npm

If you don't already have Node.js 20.12 or later and npm, follow the [official Node.js installation instructions](https://nodejs.org/en/download) for your operating system. We recommend Node.js 24 LTS, which this project tests in CI.

Open a new terminal and check that both commands print a version number before continuing.

```bash
node --version
npm --version
```

### 2. Install and build the MCP server

You'll need [Git](https://git-scm.com/downloads) to clone the repository and an ISEP Moodle account to sign in.

```bash
git clone https://github.com/CaptainIceman/moodle-isep-mcp.git
cd moodle-isep-mcp
npm ci
cp .env.example .env
npm run get-token   # asks for your student number and password; stores only the token
npm run build
npm run test:live   # optional: checks the token against the real Moodle (read-only)
```

`npm run get-token` uses the **student number** as username (the institutional email returns `invalidlogin`). The password is read without echo, sent once to `/login/token.php` and never stored. The OS credential manager stores the token separately from the database key. The helper discards `privatetoken`.

On Windows, if your workspace syncs to OneDrive, skip the copy step and run `npm run get-token -- --local` to store non-secret settings in `%LOCALAPPDATA%/moodle-isep-mcp/.env`. The server and live tests prefer an existing project `.env` and otherwise use this local file.

### Formatting before commits

After `npm ci`, run `npm run hooks:install` once per clone to enable the
pre-commit hook. This sets the local Git hooks directory to `.githooks`.
Prettier formats staged files automatically. Changes left out of the commit
stay unstaged. If formatting fails, fix the reported error and retry the commit.

### Configuration

| Variable     | Required | Default | Description                  |
| ------------ | -------- | ------- | ---------------------------- |
| `MOODLE_URL` | yes      | —       | `https://moodle.isep.ipp.pt` |

| `MOODLE_DOWNLOAD_DIR` | no | `~/MoodleISEP` | Sync destination |
| `MOODLE_RATE_LIMIT_RPS` | no | `2` | Max requests per second (API + files) |
| `MOODLE_CACHE_TTL_S` | no | `300` | In-memory cache lifetime |
| `MOODLE_TIMEOUT_MS` | no | `15000` | Per-request timeout |
| `MOODLE_MAX_FILE_MB` | no | `200` | Larger files are skipped and reported |

The credential is scoped to the configuration file path and Moodle URL. After moving the file or changing sites, run `npm run get-token` again. To move an existing token out of `.env`, run `npm run get-token -- --migrate` (add `--local` for the Windows local file). The helper verifies the saved credential before replacing the file.

### Connect your AI assistant

In your client's MCP settings, add a local server named `moodle-isep`. Select `stdio` as the transport, set the command to `node` and pass the absolute path to `dist/index.js` as the only argument. If your client only accepts a remote server URL, it cannot connect directly to this server.

#### Example with Claude Code

```bash
claude mcp add -s user moodle-isep -- node /absolute/path/to/moodle-isep-mcp/dist/index.js
```

Start a new session and ask: _"o que tenho para entregar esta semana?"_

#### Example with Claude Desktop

Add to `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows), then restart the app:

```json
{
  "mcpServers": {
    "moodle-isep": {
      "command": "node",
      "args": ["/absolute/path/to/moodle-isep-mcp/dist/index.js"]
    }
  }
}
```

## Design decisions & trade-offs

- **Course links stay in Moodle.** The SQLite materials catalog omits external URL resources and file download URLs. External resources are therefore absent from local search. Use `listar_materiais` to retrieve their links from Moodle or its short-lived in-memory cache.
- **Official Web Services API, not scraping.** Stable, typed JSON and the same token the Moodle mobile app uses. The cost: only functions enabled for the `moodle_mobile_app` service are available.
- **Local stdio transport.** The MCP client starts the server as a local process and communicates through standard input and output. The server opens no listening port.
- **One gatekeeper (`MoodleClient`).** Allowlist, rate limiting, retries, error mapping and redaction live in one place instead of being repeated in each tool.
- **Moodle errors arrive as HTTP 200.** Every response is checked for `{exception, errorcode, message}` and mapped to typed errors (`invalidtoken` → `TokenInvalidError`). Retries happen only on network errors and 5xx, never on Moodle errors.
- **zod at the boundaries.** Tool inputs and Moodle responses are validated; unknown fields are ignored, missing required fields fail loudly.
- **Token bucket shared by API calls and downloads** (2 req/s by default), plus a 5-minute cache for site info, course list and materials. The sync never uses the cache, so it always sees fresh data.
- **Incremental, SQLCipher-backed sync.** Keyed by `courseid:contextid:filepath:filename`. A file is downloaded only if it is new, its `timemodified` changed, or the local copy disappeared. Files removed on Moodle are marked, never deleted.
- **Atomic writes.** New downloads use exclusive hard links from a temporary file in the same folder. Updates recheck the SHA-256 digest before renaming. Edited files and older copies without a digest stay in place. Both paths appear in `conflitos`, including during dry runs. Writers share a per-folder lock. After a crash, check that no sync is running before removing an abandoned empty `.moodle-sync.lock` directory.
- **Stable local paths.** Name collisions (including case-only collisions on macOS/Windows) get a deterministic `(m<moduleId>)` suffix, and existing paths are reused from SQLite, so files do not move between runs.
- **Plain-language dates computed on the Lisbon calendar**, so "amanhã" is correct across the DST change.

## Security

The server acts with the student's identity, so security is a functional requirement.

- **Credential storage.** The MCP stores the Moodle token and database key in separate entries in Windows Credential Manager, macOS Keychain or Linux Secret Service. The `get-token` helper verifies that it can retrieve the token before removing it from `.env`. See [Known limitations](#known-limitations) for risks if an attacker gains access to the keyring or the MCP process.
- **Database encryption.** SQLCipher encrypts each local database with its own randomly generated 256-bit key. If the key is unavailable, the MCP stops the sync. Downloaded documents remain ordinary files outside the encrypted database.
- **Read-only, enforced in code.** `MoodleClient` accepts only twelve read-only `wsfunction`s; anything else throws before a request is made, and a test fails if the list changes. `tool_mobile_get_autologin_key`, every forum write function and `mod_forum_view_*` (which would log views on the user's behalf) are deliberately excluded.
- **Token handling.** It travels in the POST body (not the URL), is only appended to `pluginfile.php` URLs on the configured host, and `redact()` masks it — and any `token=`/`wstoken=`/`privatetoken=` parameter — in every log line, error and tool output.
- **stdout is sacred.** With stdio, stdout is the MCP channel; all logging goes to stderr, and ESLint forbids `console.log`.
- **Untrusted names.** Course, section and file names are sanitised (`..`, separators, control characters, characters invalid on macOS/Windows, reserved Windows names, length limits) and every final path is checked to stay inside `MOODLE_DOWNLOAD_DIR`.
- **Moodle content is data, not instructions.** Tool descriptions tell the model that titles and forum posts come from third parties (teachers and other students). Forum HTML is converted to plain text (no scripts, links or images survive) and long posts are truncated; download and attachment URLs are never returned to the model.
- **Repository hygiene.** `.env`, the sync folder and local databases are git-ignored; CI runs [gitleaks](https://github.com/gitleaks/gitleaks) over the full history. Test fixtures are entirely fictional.

## Testing

```bash
npm test               # unit + MCP integration tests, no network
npm run test:coverage  # enforces ≥ 80% on src/moodle and src/sync
npm run test:live      # optional, uses your .env; never downloads, never runs in CI
```

Integration tests start the real MCP server and talk to it through an in-memory MCP client, against a fake Moodle (`test/helpers/fakeMoodle.ts`). CI runs lint, format check, typecheck, tests with coverage and build on Node 20, 22 and 24, plus gitleaks.

## Known limitations

- **Credential storage limitations.** Although the Moodle token and database encryption key are securely stored in the operating system's credential manager, applications with sufficient permissions may also retrieve them. If the MCP process itself is compromised, an attacker may gain access to the credentials while they are being used. The level of protection depends on the operating system and its security policies.
- Submission status, grade reports and quiz attempts depend on token and course permissions.
- Calendar data comes from _action events_ (things you must do: submit, attempt a quiz). Plain course events with no action, such as an exam date typed into the calendar, are not listed.
- Forum attachments are listed by name but not downloaded. The unread count is only meaningful if forum read-tracking is enabled in the user's Moodle preferences.
- Only `resource` and `folder` modules are downloaded; `url` modules are listed but not fetched; pages, labels, quizzes and other module types are ignored.
- The first full sync of every course can take several minutes (rate-limited to protect the ISEP server); progress notifications are sent when the client supports them.
- Local deletions are never propagated, and files removed on Moodle are kept locally (by design).
- Token lifetime is controlled by the Moodle site; when it expires, tools tell you to run `npm run get-token` again.
- No scheduled sync, no writing to Moodle (including forums).

## Roadmap

- Semantic search (RAG) over the synced folder: _"where do the slides explain the RISC-V stack?"_
- Scheduled sync (e.g. hourly) with a notification for new files.

## How this was built

<!-- TODO (author): write this section yourself. -->

_To be written by the author._

## Licence

Private project, all rights reserved.
