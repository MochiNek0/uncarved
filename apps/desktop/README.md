# Jade desktop

The desktop app for jade: a Tauri 2 window that starts a `jade --desktop` for each folder in use and talks to them over stdin/stdout (protocol: `docs/design/desktop.md`).

- `src-tauri/`: Rust. It only manages the process: finds `jade` on PATH, starts it in the folder, forwards its output line by line to the window, writes its stderr to the app's log folder (`jade.log`). Besides that it only opens a changed file with the default program for the diff review (`open_file`; files that would run are shown in their folder instead) and reads an image the user picked or dropped (`read_image`: PNG, JPEG, GIF or WebP up to 20 MB). No protocol logic here.
- `src/`: the window (SolidJS + Vite). `jade.ts` is the JSON-RPC connection (the `Rpc` from `@uncarved/jade-api/rpc`), `store.ts` the state and how notifications land in it, `app.ts` the controller, `ui/` the components.
- `test/`: `bun test`. `store.test.ts` tests the state; `app.test.ts` runs the controller against a real `jade --desktop` with a scripted model.

The window is hidden from screen capture (`contentProtected` in `tauri.conf.json`) so computer use does not see or click jade itself; Settings -> General -> Hide from screen capture turns that off, for example to take a screenshot of the window.

## Running it

Needs Rust 1.93 or newer and Bun. From the repository root: `bun install`, then in `apps/desktop`:

```sh
# use the jade in this repository instead of the one on PATH
JADE_DESKTOP_JADE="bun C:/path/to/uncarved/apps/jade/bin/jade.js" bunx tauri dev
```

The sidebar lists the folders you added (kept in the window's `localStorage`) and every folder in jade's session index. Each folder with an open session has its own `jade --desktop`, started when needed and stopped after 10 minutes without open sessions. At start the app selects the folder given as its first argument; otherwise nothing is selected and the middle shows your activity heatmap and recent folders, while the first folder you added (or your home folder) runs a jade to answer the sidebar. `JADE_DESKTOP_JADE` is split on whitespace, so the paths cannot contain spaces.

`bunx tauri build` makes the installer (NSIS, about 1.3 MB; it does not include Node or jade: the installed app finds `jade` on PATH as above). The Rust crates are pinned (`rust-version = "1.93"` with the MSRV-aware resolver) and the `@tauri-apps/*` npm packages follow them: the Tauri CLI refuses mismatched minor versions.

The window's icon (title bar, taskbar, installer) is drawn from `apps/jade/assets/logo.svg` into `src-tauri/icons`. After changing those files run `cargo clean -p jade-desktop` in `src-tauri` before building: an incremental build keeps the old icon in the executable. Icons inside the window are Lucide (`lucide-solid`) through `src/ui/icons.tsx`; the window does not use emoji or symbol characters as icons.
