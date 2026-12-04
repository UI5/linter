# UI5 Linter Architecture

## 1. Summary

UI5 linter is a static code analysis tool for OpenUI5 / SAPUI5 projects. It is a Node.js project written in TypeScript (ESM) and distributed as a single npm package, `@ui5/linter`, that exposes the `ui5lint` command-line interface and a programmatic Node.js API.

The linter scans the JavaScript, TypeScript, XML, JSON, YAML, HTML, and `.library` files of an OpenUI5 / SAPUI5 project and reports findings — primarily usages of deprecated APIs, global variables, deprecated libraries and components, possible CSP violations, and outdated `manifest.json` configuration. The hints and fixes it provides target a UI5 runtime of version 1.136 or newer, i.e. the move to UI5 2.x. Many findings can be corrected automatically via the `--fix` option.

At its core, UI5 linter drives the [TypeScript compiler](https://github.com/microsoft/TypeScript/) over the project sources — transpiling AMD modules and XML views into a form the compiler can analyze — and asks the compiler, enriched with the SAPUI5 type definitions, about deprecations and type information.

## 2. Project Status

The project is actively maintained. The current major version is v1. Development follows [Conventional Commits](https://www.conventionalcommits.org/) and semantic versioning, with releases automated via [release-please](https://github.com/googleapis/release-please). Issues are tracked via [GitHub](https://github.com/UI5/linter/issues). Contributions are welcome and follow the project's [contribution guidelines](../CONTRIBUTING.md).

## 3. Introduction

UI5 linter exposes a `ui5lint` command-line interface (via [yargs](https://yargs.js.org/)) and an equivalent Node.js API. Both orchestrate the following concerns:

- **Project detection**: Locating the OpenUI5 / SAPUI5 project at the current working directory, reading its `ui5.yaml` (or inferring the project type from the folder layout), and modelling it as a project graph via `@ui5/project`.
- **Resource collection**: Mapping the project's physical files into a virtual filesystem (`@ui5/fs`) using the project namespace, and applying `files` / `ignores` patterns.
- **Linting**: Running a set of file-type-specific linters plus a central TypeScript-based linter to produce findings.
- **Autofixing** (optional): Applying automatic corrections to the sources and re-linting until the result stabilizes.
- **Reporting**: Formatting the findings as stylish text, JSON, Markdown, HTML, or a coverage report.

This document describes the architecture of UI5 linter: its modules, the key design patterns within them, the interactions between them, and the rationale behind major technical decisions.

## 4. Architecture Input

### Goals

The primary goal of UI5 linter is to help developers prepare an OpenUI5 / SAPUI5 project for UI5 2.x by detecting — and where possible automatically fixing — usages that were deprecated with or before UI5 1.136. Key objectives include:

- Detecting as many 2.x-relevant issues as possible with a high degree of accuracy, by reusing the official SAPUI5 type definitions and SDK metadata.
- Reporting findings with precise source positions, mapped back to the original file even when the analyzed representation was transpiled.
- Supporting the common OpenUI5 / SAPUI5 project types (application and library) and their typical folder layouts, with or without an explicit `ui5.yaml`.
- Offering safe, opt-in automatic fixes that never change the runtime behavior of the code.
- Being usable both as a standalone CLI and as an embeddable library (e.g. in IDE integrations and build pipelines).

### Requirements

- **Accuracy**: Analysis is based on the TypeScript compiler and the real SAPUI5 type definitions rather than on heuristics or regular expressions wherever possible.
- **Determinism**: For a given input, findings are produced in a stable, sorted order, independent of the parallel execution of the individual linters.
- **Safety of fixes**: Autofixes are validated (the fixed source must still parse) and only applied for 1:1 replacements or for cases that can be statically proven safe.
- **Performance**: Analysis is fast enough to run on large libraries; a shared language service allows repeated runs to reuse expensive state.
- **Extensibility of rules**: New checks and fixes can be added following consistent patterns (message catalog, reporters, fix collections).

### Given / Existing Technology and Components

The tool builds on the UI5 Tooling packages and well-established Node.js libraries:

- **[TypeScript](https://www.typescriptlang.org/)** — parsing, type checking, and AST transformation; the backbone of the core analysis.
- **[`@sapui5/types`](https://www.npmjs.com/package/@sapui5/types)** — the TypeScript definitions of all SAPUI5 libraries (pinned to a fixed version, see [Technical Debts](#14-technical-debts)).
- **`@ui5/project`** — project detection and project graph construction from `ui5.yaml`.
- **`@ui5/fs`** — virtual filesystem abstraction for reading project resources.
- **`@ui5/logger`** — structured, level-based logging.
- **[`sax-wasm`](https://www.npmjs.com/package/sax-wasm)** and **[`fast-xml-parser`](https://www.npmjs.com/package/fast-xml-parser)** — streaming and validating XML parsing for views, fragments, and `.library` files.
- **[`magic-string`](https://www.npmjs.com/package/magic-string)** and **[`@jridgewell/*`](https://www.npmjs.com/package/@jridgewell/sourcemap-codec)** — source text manipulation and source map handling for transpilation and autofix.
- **[`minimatch`](https://www.npmjs.com/package/minimatch)** — glob matching for `files` / `ignores` patterns.
- **[`yargs`](https://yargs.js.org/)** — CLI argument parsing and command dispatch.
- **[`chalk`](https://www.npmjs.com/package/chalk)**, **[`figures`](https://www.npmjs.com/package/figures)** — terminal formatting.
- **[`he`](https://www.npmjs.com/package/he)**, **[`data-with-position`](https://www.npmjs.com/package/data-with-position)**, **[`json-source-map`](https://www.npmjs.com/package/json-source-map)**, **[`semver`](https://www.npmjs.com/package/semver)** — HTML entity decoding, position-aware YAML/JSON parsing, and version handling.

### Node.js Requirement

`^20.11.0 || >=22.0.0`, with npm `>= 8`. The package is published as ESM (`"type": "module"`).

## 5. Architecture Overview

Unlike a monorepo, UI5 linter is a **single npm package** (`@ui5/linter`) written in TypeScript. Sources live under `src/` and are compiled to `lib/` for distribution. The package exposes three entry points via its `exports` map:

```
.                      → lib/index.js                              Node.js API (ui5lint, UI5LinterEngine)
./Ui5TypeInfoMatcher   → lib/linter/ui5Types/Ui5TypeInfoMatcher.js Public helper for matching UI5 API symbols
./package.json         → package.json
```

The `ui5lint` binary (`bin/ui5lint.js`) is a thin bootstrap into `src/cli.ts`.

### Module Structure

The source tree is organized by concern:

| Directory | Responsibility |
|-----------|---------------|
| `src/cli/` | yargs command definition, option parsing, middlewares (logging, update notifier), profiling |
| `src/index.ts` | Public Node.js API: `ui5lint()` function and `UI5LinterEngine` class |
| `src/linter/` | Linting orchestration, the central `LinterContext`, the message catalog, and all file-type linters |
| `src/linter/ui5Types/` | The TypeScript-based core analysis (type checking, AMD transpilation, fixes) |
| `src/linter/xmlTemplate/` | Transpilation of XML views/fragments into analyzable JavaScript |
| `src/linter/manifestJson/`, `html/`, `yaml/`, `dotLibrary/`, `fileTypes/` | Dedicated linters for non-JS resources |
| `src/autofix/` | Orchestration of automatic fixes and change-set generation per file type |
| `src/formatter/` | Output formatters (text, JSON, Markdown, HTML, coverage) |
| `src/utils/` | Shared utilities: config loading, performance tracing, path/XML helpers, API extract, text changes |
| `resources/` | Bundled data: SAPUI5 type references, pseudo-module declarations, and the SDK `api-extract.json` |

### Internal Dependency Flow

```
bin/ui5lint.js
  └── src/cli.ts (yargs)
        └── src/cli/base.ts                → formatters (src/formatter)
              └── src/index.ts  (ui5lint / UI5LinterEngine)
                    └── src/linter/linter.ts            → @ui5/project (project graph)
                                                        → @ui5/fs (virtual filesystem)
                          └── src/linter/lintWorkspace.ts
                                ├── file-type linters   (xml, manifest.json, html, yaml, .library, fileTypes)
                                ├── src/linter/ui5Types/TypeLinter.ts   → TypeScript + @sapui5/types
                                └── src/autofix/autofix.ts  (only with --fix)
```

The `LinterContext` instance threads through all linters and collects their findings; the `SharedLanguageService` is owned by the `UI5LinterEngine` and reused across linting runs.

---

### CLI (`src/cli`)

The CLI is built with yargs and defines a **single default command** (`$0 [files...]`). `src/cli.ts` sets up the yargs instance (script name `ui5lint`, version info, terminal-width wrapping) and `src/cli/base.ts` declares the command, its options, and the result handling.

Options include `--fix`, `--details`, `--format`, `--quiet`, `--ignore-pattern`, `--config`, `--ui5-config`, `--coverage`, and the logging options `--log-level`, `--verbose`, `--perf`, `--silent`. The handler calls the public `ui5lint()` API, applies `--quiet` filtering, writes the chosen format to `stdout` (or `stderr` for the default stylish text), and sets a non-zero exit code when any error-severity finding exists. A global `fail` handler renders errors and points users to the issue tracker.

Yargs **middlewares** (`src/cli/middlewares/`) initialize the logger (`base.js`, `logger.js`) and the update notifier (`updateNotifier.js`) before the handler runs.

### Public API (`src/index.ts`)

The package exports an asynchronous `ui5lint(options)` function and a `UI5LinterEngine` class. Both return an array of `LintResult` objects whose shape mirrors the ESLint `LintResult` type for easy integration.

`UI5LinterEngine` owns a single `SharedLanguageService` and guards against concurrent linting (`lint()` may only run once at a time). Reusing an engine across multiple `lint()` calls lets the costly TypeScript language service state be cached between runs — the recommended pattern for integrations that lint repeatedly.

### Linting Orchestration (`src/linter/linter.ts`, `lintWorkspace.ts`)

`lintProject()` is the heart of a run:

1. Loads the `ui5lint.config.(js|mjs|cjs)` configuration (unless `noConfig`).
2. Builds a project graph via `@ui5/project`'s `graphFromObject()`. If no `ui5.yaml` is found, the project type and source paths are **inferred from the folder layout** (`webapp/`, `src/main/webapp`, `src/`, `WebContent`, etc.) using a synthesized configuration with specVersion `4.0`. Framework dependencies are deliberately **not** resolved (`resolveFrameworkDependencies: false`) — the linter supplies types from its own bundled `@sapui5/types`.
3. Creates `@ui5/fs` readers that map the physical source (and, for libraries, test) paths into virtual paths `/resources/<namespace>/` and `/test-resources/<namespace>/`.
4. Applies `files` and `ignores` patterns as filter readers, and wraps everything in an in-memory workspace (a `DuplexCollection`).
5. Delegates to `lintWorkspace()`, then transforms virtual resource paths back to filesystem paths and sorts the results deterministically.

`lintWorkspace()` runs the actual analysis. Without `--fix` it runs the linters once and returns the results. With `--fix` it enters an **autofix loop** (up to 10 iterations): lint → collect fixable findings → apply fixes → re-lint, stopping as soon as an iteration produces no further changes. Autofix and parsing errors that appear during fixing are merged into the final context so they remain visible to the user.

### LinterContext and the Message Catalog (`src/linter/LinterContext.ts`, `messages.ts`)

`LinterContext` is the shared, per-run state object passed to every linter. It collects:

- **Raw messages** per resource (a message id, optional arguments, position, optional `Fix`, and optional `Ui5TypeInfo`).
- **Coverage info** per resource (used by the coverage report).
- **Metadata** per resource (directives, transformed imports, XML↔JS position mappings).
- The root reader for resolving resources on demand.

It turns raw messages into user-facing `LintMessage`s via the **message catalog** in `messages.ts`, applies [directive](#directives) filtering, and computes error/warning/fatal counts. The catalog defines:

- `RULES` — the set of rule ids (e.g. `no-deprecated-api`, `no-globals`, `csp-unsafe-inline-script`, `no-deprecated-library`, `async-component-flags`, `no-outdated-manifest-version`, …; see [Rules.md](./Rules.md)).
- `MESSAGE` — an enum of individual message types.
- `MESSAGE_INFO` — for each message: its severity, rule id, a message-text function, and a details-text function (shown with `--details`).

This indirection keeps finding **detection** (the linters) separate from finding **presentation** (the catalog), so message wording and severity live in one place.

### File-Type Linters

`lintWorkspace()` runs the non-JS linters in parallel and then the TypeScript-based linter:

| Linter | Path | Scope |
|--------|------|-------|
| XML templates | `src/linter/xmlTemplate/` | `*.view.xml`, `*.fragment.xml` |
| `manifest.json` | `src/linter/manifestJson/` | `**/manifest.json` |
| HTML | `src/linter/html/` | `**/*.html` (UI5 bootstrap, CSP) |
| YAML | `src/linter/yaml/` | `ui5.yaml` and its variants |
| `.library` | `src/linter/dotLibrary/` | `**/.library` |
| File types | `src/linter/fileTypes/` | Deprecated view/fragment file types (`.view.json`, `.view.html`, `.view.tmpl`, `.fragment.html`) |

The `manifestJson`, `html`, `yaml`, and `dotLibrary` linters each follow a **parser → linter → reporter** pattern and add findings to the `LinterContext`. The `fileTypes` linter is a simple glob-based check. The XML and TypeScript linters are more involved and are described below.

#### TypeScript Core (`src/linter/ui5Types/`)

This subsystem is where most findings originate. `TypeLinter` drives it:

1. Collects all `*.js`, `*.ts`, and `*.js.map` resources from the workspace into an in-memory map.
2. Creates a **virtual TypeScript language service host** (`host.ts`) configured with the project namespace path mappings and the SAPUI5 type references.
3. Acquires the `SharedLanguageService`, obtains a `Program` and `TypeChecker`.
4. Iterates every (non-declaration) source file and runs a `SourceFileLinter`, which performs the individual checks using the type checker and the API extract. A `SourceFileReporter` maps findings — through source maps where applicable — back to the original source position.
5. Lints the JavaScript that the [XML transpiler](#xml-templates-srclinterxmltemplate) produced for views and fragments, including inline views/fragments extracted from JS.

Key collaborators:

- **`SharedLanguageService`** (`SharedLanguageService.ts`) — wraps a single `ts.LanguageService` behind a `LanguageServiceHostProxy` and `DocumentRegistryProxy`. `acquire()`/`release()` swap the concrete host in and out, and an incrementing `projectScriptVersion` invalidates cached program state between runs. This is what makes repeated `UI5LinterEngine.lint()` calls efficient.
- **Virtual Language Service Host** (`host.ts`) — resolves module imports against the bundled SAPUI5 `.d.ts` files, pseudo-module declarations, and `jquery.sap` types. `sap.ui.core` and the project's declared `manifest.json` library dependencies are loaded by default; others are loaded on demand via `paths` mappings. When autofixing, **all** library types are loaded so that import targets for replaced globals can be resolved.
- **AMD Transpiler** (`amdTranspiler/`) — rewrites `sap.ui.define` / `sap.ui.require` modules into ESM `import`/`export` form so the TypeScript compiler can resolve dependencies and types. It is a TypeScript transformer pipeline (parse module declaration, rewrite `extend` calls, convert require expressions, prune nodes, …) and emits source maps.
- **API Extract** (`../../utils/ApiExtract.ts` + `resources/api-extract.json`) — supplementary information extracted from the UI5 SDK `api.json` that is not available through the TypeScript definitions alone (e.g. certain aggregation and control metadata).
- **Type info and matching** (`Ui5TypeInfo.ts`, `Ui5TypeInfoMatcher.ts`) — a normalized description of a matched UI5 API symbol. `Ui5TypeInfoMatcher` is also exported publicly so that external tooling can match UI5 API usages.

#### XML Templates (`src/linter/xmlTemplate/`)

XML views and fragments cannot be analyzed directly by the TypeScript compiler, so the `transpiler.ts` **transpiles them to a JavaScript representation**. A streaming `sax-wasm` parser feeds a `Parser` that builds control nodes; generators (`ViewGenerator`, `FragmentGenerator`, `Writer`) emit JavaScript that mirrors the control tree and its bindings/event handlers. The generated JS is then handed to the `TypeLinter`, and findings are mapped back to the original XML via source maps.

Additionally, `ControllerByIdInfo` + `ControllerByIdDtsGenerator` synthesize a virtual `.d.ts` so that `byId()` access in controllers can be type-checked against the controls declared in the corresponding view.

#### `manifest.json`, HTML, YAML, `.library`

These linters apply targeted, mostly hard-coded or schema-driven checks that do not benefit from the TypeScript compiler:

- **`manifest.json`** — outdated descriptor version, legacy `minUI5Version`, deprecated libraries/components, deprecated model/view types, removed properties.
- **HTML** — deprecated/abandoned/missing UI5 bootstrap parameters, deprecated themes/libraries in the bootstrap, and CSP `unsafe-inline` script usage.
- **YAML** (`ui5.yaml`) — deprecated configuration.
- **`.library`** — deprecated library descriptor content.

### Autofix (`src/autofix/`)

When `--fix` is active, every finding may carry a `Fix` object. The autofix orchestrator (`autofix.ts`) groups fixable resources by type (JS, XML, HTML, JSON) and generates a **change set** per resource (`generateChangesJs/Xml/Html/Json`), which is applied to the source text via `utils/textChanges.ts`. Before applying, the **original** source is checked for pre-existing syntax errors (such files are skipped); after applying, the **result** is re-validated (a syntax error indicates an internal bug and is surfaced as an `autofix-error` rather than written to disk).

For JavaScript, the actual replacements come from a library of **fix classes** under `src/linter/ui5Types/fix/` — `CallExpressionFix`, `AccessExpressionFix`, `PropertyAssignmentFix` (plus generator variants), `EventHandlersFix`, `GlobalFix`, `ObsoleteImportFix`, and others — selected by a `FixFactory`. Fixes are organized into per-library **collections** (`sapUiCoreFixes`, `jqueryFixes`, `sapMFixes`, `sapUiLayoutFixes`, `sapUiCompFixes`, `globalFixes`) that a `Ui5TypeInfoMatcher` maps onto matched API usages. HTML and `manifest.json` fixes have their own dedicated `Fix` classes under their respective subfolders.

The guiding principles for which fixes are safe (1:1 vs. complex replacements, return-value usage, argument type checks, whitespace/comment preservation) are documented in the [Autofix Checklist](./Development.md#autofix-checklist), and the known limits in [Scope of Autofix](./Scope-of-Autofix.md). A dry-run mode (`UI5LINT_FIX_DRY_RUN`) reports what would be changed without writing files.

### Formatters (`src/formatter`)

The `LintResult[]` output is rendered by one of several formatters:

| Formatter | Output |
|-----------|--------|
| `Text` | Default "stylish" terminal output (written to `stderr`) |
| `Json` | Machine-readable JSON (identical to the Node.js API result) |
| `Markdown` | Markdown report |
| `Html` | Standalone HTML report |
| `Coverage` | `ui5lint-report.html` coverage report (enabled via `--coverage`) |

Shared helpers under `src/formatter/lib/` resolve documentation links (`resolveLinks.ts`) and encode XML (`encodeXML.ts`).

### Resources and Types (`resources/`)

The package bundles the data needed for offline, version-pinned analysis:

- `resources/types/sapui5/` — references into `@sapui5/types` wrapped so additional types (e.g. pseudo modules) are loaded alongside them.
- `resources/types/pseudo-modules/` — hand-maintained declarations for enums and data types exposed as "pseudo modules".
- `resources/types/jquery.sap*.d.ts` — declarations for the legacy `jQuery.sap` APIs.
- `resources/api-extract.json` — the SDK metadata extract described above.

These are kept in sync with the pinned `@sapui5/types` version via `npm run update-sapui5-types` (see [Development.md](./Development.md#updating-sapui5-types)).

## 6. Linting Pipeline

A complete `ui5lint` execution follows these steps:

1. **CLI dispatch**: `src/cli/base.ts` parses arguments and calls `ui5lint()`.
2. **Configuration loading**: `ConfigManager` loads `ui5lint.config.(js|mjs|cjs)` (unless disabled).
3. **Project resolution**: `lintProject()` detects the OpenUI5 / SAPUI5 project and builds a single-root project graph via `@ui5/project` (framework dependencies are not resolved).
4. **Resource mapping**: Source and test paths are mapped into a virtual filesystem under `/resources/` and `/test-resources/`; `files` / `ignores` patterns are applied as filter readers.
5. **Workspace setup**: An in-memory workspace is created and passed, together with a fresh `LinterContext`, to `lintWorkspace()`.
6. **File-type linting**: The XML, `manifest.json`, HTML, YAML, `.library`, and file-type linters run in parallel, adding findings to the context.
7. **TypeScript linting**: `TypeLinter` builds a virtual language service (reusing the `SharedLanguageService`), transpiles AMD modules and XML templates as needed, type-checks every source file, and reports findings mapped back to original positions.
8. **Autofix (optional)**: With `--fix`, fixable findings are collected, applied as validated change sets, written to disk (unless dry-run), and the project is re-linted. This repeats until stable or until 10 iterations are reached.
9. **Result assembly**: The context produces `LintResult[]`; virtual paths are converted back to filesystem paths and results are sorted deterministically.
10. **Reporting**: The selected formatter writes the output; the process exits non-zero if any error-severity finding exists.

## 7. Architecture Decisions

### Technology Decisions

- **TypeScript (ESM)**: The linter is written in TypeScript and uses the TypeScript compiler API as its analysis engine. Reusing the compiler and the real SAPUI5 type definitions yields far higher accuracy than custom parsing or pattern matching, and directly surfaces the framework's own deprecation annotations.
- **Transpile-then-analyze**: Rather than teaching the compiler about AMD and XML, the linter transpiles `sap.ui.define`/`sap.ui.require` modules and XML views/fragments into plain ESM/JS and lets the compiler analyze that. Source maps map every finding back to the original location.
- **Bundled, version-pinned types**: `@sapui5/types`, the pseudo-module declarations, and `api-extract.json` are shipped with the linter and pinned to a fixed version. This makes analysis deterministic and offline, decoupled from whatever framework version a project happens to resolve.
- **Shared language service**: A single, reusable `ts.LanguageService` behind proxy host/registry objects lets repeated runs (via `UI5LinterEngine`) reuse program state, which dominates the cost of analysis.
- **Virtual filesystem (`@ui5/fs`)**: Resources are read and written through an in-memory workspace, so transpilation outputs, generated virtual `.d.ts` files, and autofix results never touch the real filesystem until explicitly persisted — which also keeps the linter fully testable.
- **Central message catalog**: Severity, rule id, and wording for every finding live in a single catalog, decoupled from detection logic.

### Rules and Directives Design

Rules are a fixed, enabled-by-default set. Instead of per-rule configuration, developers suppress findings locally with `ui5lint-disable` / `ui5lint-enable` [directives](#directives) that the `LinterContext` resolves during result generation. This keeps the tool opinionated about what "UI5 2.x-ready" means while still giving developers an escape hatch.

### Autofix Design

Autofixes are modelled as `Fix` objects attached to findings and resolved through a `FixFactory` with per-library collections. The design favors safety: fixes are only produced for replacements that are provably equivalent, the fixed output is re-parsed before being written, and the whole project is re-linted after each fix round so that cascading or newly-revealed issues are caught.

## 8. Logging

All logging goes through `@ui5/logger`. The log level is controlled by the `--log-level` option (or `--verbose` / `--perf` / `--silent`), with levels `silent`, `error`, `warn`, `info` (default), `perf`, `verbose`, `silly`. The CLI uses the logger's `Console` writer.

Performance tracing is implemented in `src/utils/perf.ts`: `taskStart()` returns a stop function that logs the elapsed time at the `perf` level, highlighting slow single tasks. This underlies the `--perf` option and the benchmarks in [Performance.md](./Performance.md).

Diagnostic output is kept on `stderr` (including the default stylish report), so that machine-readable formats on `stdout` stay clean for piping.

## 9. Configuration

Project-level configuration is read from a `ui5lint.config.js`, `ui5lint.config.mjs`, or `ui5lint.config.cjs` file in the project root (or a path given via `--config`). `src/utils/ConfigManager.ts` imports the file as a module and reads its default export. Supported options:

| Option | Purpose |
|--------|---------|
| `files` | Glob patterns selecting which files to lint (equivalent to the CLI `[files...]` arguments, which take precedence) |
| `ignores` | Glob patterns to exclude; later patterns override earlier ones, and a leading `!` re-includes |
| `ui5Config` | Path to the `ui5.yaml` to use (equivalent to `--ui5-config`) |

Patterns are relative to the project root and use POSIX separators only. The OpenUI5 / SAPUI5 project configuration itself (`ui5.yaml`) is consumed via `@ui5/project`.

## 10. Performance and Caching

UI5 linter does not maintain a persistent, on-disk cache. Instead, performance rests on a few design choices:

- **Shared language service reuse**: `UI5LinterEngine` keeps one `SharedLanguageService` alive across `lint()` calls. The TypeScript document registry caches parsed source files, and an incrementing `projectScriptVersion` invalidates only what changed between runs.
- **On-demand type loading**: Only `sap.ui.core` and the manifest's declared library dependencies are loaded eagerly; all other SAPUI5 library types are resolved lazily through `paths` mappings (except during autofix, where all are needed).
- **`skipLibCheck`**: The bundled `.d.ts` files are trusted and not re-checked.
- **Parallel file-type linters**: The XML, `manifest.json`, HTML, YAML, `.library`, and file-type linters run concurrently.
- **Streaming XML parsing**: `sax-wasm` parses XML resources from streams rather than buffering whole files.

Representative run times for OpenUI5 libraries of various sizes are tracked in [Performance.md](./Performance.md).

## 11. Security

### Input

UI5 linter operates on the files of a local OpenUI5 / SAPUI5 project: JavaScript/TypeScript sources, XML views and fragments, `manifest.json`, `ui5.yaml`, HTML, and `.library` files. It additionally loads the project's `ui5lint.config.(js|mjs|cjs)` file and resolves the bundled SAPUI5 type definitions from its own `node_modules`.

### Threat Model

#### Summary

UI5 linter runs as a normal (unprivileged) process on a developer's local machine or in a CI environment. It reads project files, and with `--fix` it writes modified source files back in place. It does **not** resolve or download framework dependencies over the network (`resolveFrameworkDependencies: false`) and makes no outbound requests as part of linting; the only network interaction is the optional npm **update notifier**.

The most security-relevant behavior is that loading the configuration file **executes JavaScript** from the project (`import()` of `ui5lint.config.*`), as is customary for JavaScript tooling.

### Overview & Trust Boundaries

- **Core asset**: The developer's local machine and the project's source files (which `--fix` may rewrite).
- **Privileged component**: The linter process and any config file it imports and executes.
- **Untrusted input source**: Arbitrary project files passed for analysis.
- **Trust boundary**: The boundary between passively analyzed data (sources, manifests, XML) and actively executed code (the config file).

### What UI5 Linter Trusts

- The `ui5lint.config.*` file of the project being linted — it is imported and executed as code. Running the linter on a project is equivalent, in trust terms, to running that project's tooling.
- The bundled `@sapui5/types`, pseudo-module declarations, and `api-extract.json` shipped with the package.
- The `ui5.yaml` / project configuration as interpreted by `@ui5/project`.

### What UI5 Linter Does NOT Trust

- The **content** of the analyzed source files. These are parsed and type-checked as data; they are transpiled and generated into in-memory representations but are never executed by the linter.

### Security Measures

- Analysis never executes the code under inspection; it only parses and type-checks it.
- No network requests are made as part of analysis (framework dependency resolution is disabled); the update notifier is the only optional network component.
- Autofix only writes a file after the fixed output has been re-parsed successfully, reducing the risk of corrupting sources.

## 12. Building and Testing

### Test Framework

Testing uses **[AVA](https://github.com/avajs/ava)** with **[`esmock`](https://www.npmjs.com/package/esmock)** for ESM module mocking and **[`sinon`](https://sinonjs.org/)** for stubs/spies, plus snapshot testing.

- Unit tests live in `test/lib/**/*.ts`, mirroring the `src/` structure.
- Fixtures live in `test/fixtures/` (sample projects, rule fixtures, general inputs); snapshots in `test/lib/snapshots/`.
- End-to-end tests (`test/e2e/`, config `ava-e2e.config.js`) run the packaged `ui5lint` — including `--fix` — against the `com.ui5.troublesome.app` fixture.
- Temporary files are written under `test/tmp/` (cleaned with `rimraf`).
- Coverage is measured with [NYC](https://github.com/istanbuljs/nyc) (Istanbul).

### Key Commands

```bash
npm run build          # Compile TypeScript from src/ to lib/
npm test               # Full gate: lint + type-check + coverage + e2e + knip + license check
npm run unit           # AVA unit tests
npm run unit-watch     # AVA in watch mode
npm run coverage       # NYC coverage
npm run lint           # ESLint
npm run e2e            # Build and run end-to-end tests
```

### Code Style

Code style is enforced with [ESLint](https://eslint.org/) (flat config, with the TypeScript, stylistic, and AVA plugins). The project uses tabs, double quotes, and semicolons. Dead-code and unused-dependency checks run via [`knip`](https://knip.dev/), and license compliance via [`licensee`](https://www.npmjs.com/package/licensee) and the [REUSE](https://reuse.software/) tool. Commit messages follow Conventional Commits, enforced by commitlint and husky.

## 13. Distribution

UI5 linter is published to the npm registry as the single package [`@ui5/linter`](https://www.npmjs.com/package/@ui5/linter). The `ui5lint` binary is exposed via the package's `bin` field and is typically installed globally (`npm install --global @ui5/linter`), as a project dev dependency, or used via `npx`. The package ships the compiled `lib/`, the bundled `resources/`, and license metadata.

Releases are automated with [release-please](https://github.com/googleapis/release-please): Conventional Commit history drives the changelog and the semantic version bump, and a release pull request (titled `release: v<version>`) is merged to publish.

## 14. Technical Debts

- **Pinned SAPUI5 types require manual updates**: `@sapui5/types`, `api-extract.json`, and the pseudo-module declarations are pinned to a fixed version and must be updated manually via `npm run update-sapui5-types`. This keeps analysis deterministic but means the linter lags the newest framework version until a maintainer updates it.
- **Message catalog not yet an enum-only model**: `src/linter/messages.ts` carries a `TODO` to migrate the `RULES` map to an enum; it is currently kept as an object to avoid churn in test snapshots.
- **Vendored legacy declarations**: Several `.d.ts` files (e.g. `BindingParser`, `JSTokenizer`, `EventHandlerResolver`) are copied from UI5 and must be kept in sync manually.
- **Dual transpilation overhead**: AMD modules and XML templates are transpiled to intermediate JavaScript purely for analysis. This adds processing cost and a source-map layer, and transpilation edge cases can occasionally mislocate findings despite source maps.
- **Supplementary API extract**: Some checks rely on `api-extract.json` because the information is not available through the TypeScript definitions. Maintaining this parallel data source alongside the types is extra surface area.
- **Autofix coverage**: Autofix is intentionally conservative; many deprecated APIs cannot be migrated automatically (see [Scope of Autofix](./Scope-of-Autofix.md)), and complex or sync-to-async migrations remain manual.
</content>
</invoke>
