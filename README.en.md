# umem · Local memory for conversational AI

[中文文档](README.md) · [Run the example](examples/recall.mjs) · [MIT](LICENSE)

Two people ask the same assistant what they should bring to a meeting. Both can see the meeting place. Only the owner can see a private reminder about a notebook. **umem decides which records each caller can retrieve before an application builds the model prompt.**

The core runs on Node.js and SQLite without third-party packages. Use it inside a trusted Node process or behind a local HTTP service. Applications supply their own chat interface and model.

## Try it offline

Use Node.js 24 with built-in SQLite. From a terminal, run

```sh
git clone https://github.com/rjyzzzz/umem.git
cd umem
node examples/recall.mjs
```

Expected output, apart from any Node SQLite warning

```text
Guest | Meet at the library
Owner | Bring the blue notebook / Meet at the library
```

The example creates two synthetic records in memory and asserts the exact set of IDs returned for each caller. It needs no API key and discards both records when it exits. Try changing the second record’s sensitivity to `normal` and run it again. The guest assertion should fail because the reminder is now visible.

## How the pieces fit

```mermaid
flowchart TD
  App["Trusted chat application"] -->|In process| Core["UnifiedMemory"]
  App -->|Local HTTP| Auth["Token and identity checks"]
  Auth --> Core
  Core --> Recall["Recall and access checks"]
  Core --> Rules["Worldbook activation and budgets"]
  Core --> Affinity["Affinity limits and audit"]
  Recall --> DB[("Core SQLite database")]
  Rules --> DB
  Affinity --> DB
  App --> Files["Optional file plugin"]
  Files --> Index[("Separate SQLite index")]
  Files --> Objects["Originals and parsed artifacts"]
```

- **Recall.** A caller can read a record as owner, as its author, or with sufficient access level. Unknown callers default to level zero. The in-process API trusts the identity supplied by the host.
- **Knowledge injection.** Worldbook entries let the application add matching context within a book’s limits. Recursive activation is not implemented.
- **Chinese search.** JavaScript splits Chinese text into overlapping character pairs for SQLite FTS5. Retrieval works without an embedding service.
- **Evidence.** The optional [extractor](src/extract/CONTRACT.md) checks quoted evidence against source text. A matching quote alone does not establish that a model’s interpretation is true.
- **Files.** The [file plugin](plugins/umem-files/README.md) has its own lifecycle. Deleting a core memory does not erase an imported file. Configure owner scopes for shared deployments.

## Run a persistent service

```sh
node src/umem/cli.js --help
node src/umem/cli.js serve
```

The default service listens on loopback. Keep `state/umem-token` private. The service token can act as other users. Give end users identity-bound client tokens and keep the service behind an authenticated gateway. See the [HTTP contract](src/umem/CONTRACT.md) and [deployment checklist](docs/团队部署清单.md) in Chinese.

Use a single writer process. Back up the database and associated files before migration. File storage is unencrypted by default. External model extraction is disabled by default and requires explicit configuration, including a retention policy and audit destination.

## Verify changes

```sh
npm test
npm run test:files
node examples/recall.mjs
```

The core suite includes architecture and outbound network checks. The file suite needs SQLite 3.47 or later with the required FTS5 options. Use synthetic fixtures in bug reports and tests. Include the Node version, operating system, reproduction steps and expected visibility for each caller. Keep tokens, private conversations and real databases out of issues.
