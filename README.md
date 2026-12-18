# Madek Exporter

Desktop application for exporting data from Madek.

Export can use Madek `/api` (JSON-ROA), `/api-v2` (REST), or **both** (writes into `api/` and `api-v2/` subfolders). After login, the UI probes both APIs and lets you pick the export mode.

The **shipped app version** is the first entry in `releases.yml`. Run `bundle exec ./bin/update-releases` after editing it so `app/*/releases.json`, `app/*/info.yml`, `package.json`, `package-lock.json`, `project.clj`, and the JVM version resource stay aligned.

Packaged builds also place `info.yml` next to `jvm-main.jar` under `Resources` (macOS) / `resources` (Windows/Linux). `config.performance-view` defaults to `true` and enables the Debug Performance tab (`MADEK_EXPORTER_DEBUG=1` still forces it on; set `performance-view: false` in `info.yml` to hide it).

## Setup

Requires `mise` (pins in `.tool-versions`: Java 21, Node 22, Ruby, Leiningen), Git, and npm. Cider uses the `mise` trait and `bin/env/*-setup` (same style as leihs/Madek).

```zsh
mise install
git submodule update --init --recursive vendor
npm install
bundle install
```

Use `./bin/with-mise …` or `./bin/lein` so shims resolve the pinned versions.

## Build and run

Build the production app for macOS (Intel and Apple Silicon):

```zsh
npm run build:prod
npm run run:prod
```

Oneliner
```
npm run build:clean && npm run build:prod && npm run run:prod
```

Build packages and zip files for all supported platforms:

```zsh
npm run build:all:prod
```

Build outputs are written to `target/packages/` and `target/dist/`.

## Development

```zsh
./bin/build-electron-dev
npx electron app/dev
```

(Electron spawns the JVM backend on port 8383 with a local Basic Auth password; a separate `./bin/lein run -m madek.exporter.main server` is only needed without Electron.)

## Testing

Fake Madek API (v1 JSON-ROA + v2 REST) for local checks:

```zsh
npm run fake-madek-api
```

JVM connect/probe tests against the fake server:

```zsh
npm run test:login
```

Local JVM Basic Auth / path-sanitization unit tests:

```zsh
./bin/with-mise ./bin/lein with-profile test test :only madek.exporter.http-auth-test
```

Playwright Electron UI tests (starts fake server automatically; uses `app/dev`):

```zsh
./bin/build-electron-dev   # once, if app/dev artifacts are missing
npm run test:e2e
```

Prod smoke against advanced-compiled `app/prod` (also run in Cider-CI as `playwright-prod`):

```zsh
npm run build:electron:prod && npm run build:jvm:prod
npm run test:e2e:prod
```

Dependency audit (npm + OSV). Cider-CI `security-audit` fails the job on OSV findings; it does not gate the `build` job. `npm audit` inside the script is advisory:

```zsh
npm run audit:security
```

Scan only `package-lock.json` + `Gemfile.lock` (and optionally bump vulnerable packages) with:

```zsh
./bin/with-mise ./bin/verify-npm-bundle-vulns
./bin/with-mise ./bin/verify-npm-bundle-vulns --fix
```

`--fix` runs `npm update` / `bundle update` for packages osv-scanner reported, then rescans. Accepted exceptions go in `osv-scanner/osv-scanner.toml`. Requires `osv-scanner` (`mise install`).

Run login + default e2e:

```zsh
npm test
```

### Live artefact tests

Live checks against a real Madek host, using the shipped zip for this OS and architecture. These stay out of `npm test` (live host and secrets).

```zsh
cp .env.example .env
```

Fill `MADEK_URL` and `MADEK_TOKEN` in `.env`. Optional: `MADEK_ROUTES_FILE`, `MADEK_DOWNLOAD_TIMEOUT_MS`, `MADEK_ARTEFACT_ZIP`. Put one Madek entity URL or path per line in `tests/artefact/routes.txt` (`/entries/…`, `/sets/…`, speaking URLs, or a full `https://…`). Blank lines and `#` comments are ignored.

Export wizard options can be set in `.env` and overridden per route:

- `MADEK_EXPORT_API`: `api`, `api-v2`, or `both`. Default `both`.
- `MADEK_EXPORT_RECURSIVE`: `1` or `0`. Unset recurses on `/sets/` and leaves entries non-recursive.
- `MADEK_EXPORT_MEDIA_FILES`: `1` downloads media files, `0` skips them. Default `1`.
- `MADEK_EXPORT_PREFIX`: meta-key id such as `madek_core:title`, or empty / `none` for no prefix.

A route line may add `recursive=1|0`, `media-files=1|0`, `skip-files=1|0`, and `prefix=…` after the URL. Example: `/sets/film_minormaterial_2025 recursive=1 media-files=1 prefix=madek_core:title`.

The runner uses the local zip in `target/dist/` for this OS and architecture (`Madek-Exporter_Mac-OS-ARM64.zip` on Darwin arm64, `Madek-Exporter_Mac-OS-x64.zip` on Darwin x64, the matching Linux portable zip, or `Madek-Exporter_Windows.zip`). If that zip is missing, `./bin/test-artefact-run` builds it with the local zip script. It unpacks the zip, launches the packaged app with Playwright, connects in the UI, sets API mode from `MADEK_EXPORT_API`, and walks the export wizard for each route with those options. The download view's "Logs & Timer" section shows a stop timer as `mm:ss.hh sec`, including separate `api` and `api-v2` times. On Step 3, after the review shows recursive, media-files, and prefix, Playwright pauses for `MADEK_EXPORT_CONFIG_PAUSE_MS` (default 2000) and writes `config.png` in the route directory.

```zsh
./bin/test-artefact-run
./bin/test-artefact-analyze
```

At the end of `./bin/test-artefact-run`, the same check runs automatically and prints a summary last: host, zip, duration, connect, then each route with title, URL, export options, timing, `/api` and `/api-v2` 2xx counts, compare counts, and every failed Madek request. Truncated file downloads count as failed requests even when the HTTP status was 200. The run fails if capture failed, any captured Madek request failed, or `/api` or `/api-v2` did not succeed. A failed run, or Ctrl+C / interrupt, pauses capture, leaves the packaged app and JVM open so Debug → Performance and Failed requests can still be inspected, and still prints that summary. The same text is written to `summary.txt` in the run directory. Results go under `tmp/artefact-tests/`. `./bin/test-artefact-analyze` defaults to the latest run; pass a run directory to check a specific one.

On headless Linux, a failed or paused run keeps `xvfb-run` alive until the app closes; the runner prints its display and X authority path for inspection.

Login coverage (fake API, JVM connect, Playwright UI) mirrors Madek `/api`:

| Credentials | Result |
|-------------|--------|
| api-token only | ok |
| login / api-token | ok |
| email / api-token | ok |
| login / account password | rejected (401) |
| email / account password | rejected (401) |
| api-client / api-client password | ok |

Cider-CI runs both suites in the `tests` job ("All tests") (`cider-ci/test-login-api.yml`, `cider-ci/test-login-e2e.yml`); Playwright runs headless under `xvfb-run` there.

Plus JVM edge cases (missing URL, unreachable host, empty credentials, v1-only hosts via `FAKE_MADEK_API_V2_DISABLED=1`) and UI form validation / disconnect.

## Release

The packaged version is the first entry in `releases.yml` (`major.minor.patch`, plus optional `-pre` and `+build`). Add a new entry at the top, with a `description` of `Fixes and Features` and optional `Notes`, then regenerate the JSON the app ships:

```zsh
bundle exec ./bin/update-releases
```

That writes `app/prod/releases.json` and `app/dev/releases.json`, and syncs the top release version into `package.json`, `package-lock.json`, and `project.clj` (not the long release-notes `description`). Commit those with `releases.yml`. CI rejects the branch if they are stale.

Push the branch. CI builds Linux (x64, ARM64), macOS (x64, ARM64), and Windows, then `./bin/prepare-release-infos` copies the zips to a durable path on the executor and prints the version, notes, fetch command, and draft URL. Fetch as soon as those platform jobs finish — the CI working tree is cleaned shortly after:

```zsh
./bin/fetch-server-artefacts <user@host> /var/tmp/madek-exporter-artefacts-<job-id>
```

Zips land in `target/server-artefacts/`:

- `Madek-Exporter_Linux-x64.zip`
- `Madek-Exporter_Linux-ARM64.zip`
- `Madek-Exporter_Mac-OS-x64.zip`
- `Madek-Exporter_Mac-OS-ARM64.zip`
- `Madek-Exporter_Windows.zip`

Open the printed draft URL (`https://github.com/Madek/madek-exporter/releases/new?tag=<version>&title=<version>`), attach the five zips, and publish. Publishing creates the git tag. There is no automated GitHub release.

## macOS signing / notarization

CI builds unsigned zips for distribution inside ZHdK. For public Gatekeeper
installs, notarize a packaged `.app` with your Apple Developer ID after
packaging. Helper (requires `APPLE_ID`, `APPLE_TEAM_ID`,
`APPLE_APP_SPECIFIC_PASSWORD`):

```zsh
./bin/notarize-mac target/packages/madek-exporter-darwin-arm64/madek-exporter.app
```

## License

Copyright Zuercher Hochschule der Kuenste (Zurich University of the Arts).

Licensed under the GNU General Public License v3. See `LICENSE`.
