# Examples

Runnable examples that drive a target Electron app with the `spektros` library.

## Prerequisites

- Node.js >= 22
- `npm i spektros`
- An Electron app to target (a packaged `app.asar`, or an unpacked app directory / main script)
- An `electron` binary on PATH, or set `ELECTRON_PATH=/path/to/electron`
- On headless Linux: `xvfb` (the app opens a window). The examples wrap the app with `xvfb-run`; on a desktop you can launch the electron binary directly instead.

Only run these against apps you are authorized to test.

## scan-app.mjs

Injects the hook, launches the app, runs the main/renderer security probe suite, restores the app, and exits non-zero if any probe fails. This is the shape you put in CI.

```bash
node scan-app.mjs /path/to/app.asar
# or point at an unpacked app directory
node scan-app.mjs ./myapp
```

## run-code.mjs

Provisions the app, enumerates its execution contexts, and runs code in the main process and a renderer, then tears it down. Shows the lower-level `harness` + `control` pieces that sit under `scan()`.

```bash
node run-code.mjs /path/to/app.asar
```

## CLI equivalent

The same engine is available as a command, no script needed:

```bash
npx spektros scan /path/to/app.asar \
  --command xvfb-run --arg=-a --arg electron --arg /path/to/app.asar --arg=--no-sandbox \
  --isolate
```
