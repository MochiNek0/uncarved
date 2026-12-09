# Jade desktop

The desktop app for jade: a Tauri 2 window that starts a `jade --desktop` for each folder in use and talks to them over stdin/stdout (protocol: `docs/design/desktop.md`).

- `src-tauri/`: Rust. It only manages the process: finds `jade` on PATH, starts it in the folder, forwards its output line by line to the window, writes its stderr to the app's log folder (`jade.log`). It also reports whether `jade`, `node` and `npm` are found (`jade_status`) and runs `npm install -g @uncarved/jade` for the window (`jade_install`). Besides that it only opens a changed file with the default program for the diff review (`open_file`; files that would run are shown in their folder instead) and reads an image the user picked or dropped (`read_image`: PNG, JPEG, GIF or WebP up to 20 MB). No protocol logic here.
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

`bunx tauri build` makes the installer for the system it runs on (Windows: NSIS, about 1.3 MB; macOS: `.app` and `.dmg`, from `tauri.macos.conf.json`; Linux: `.deb`, `.rpm` and `.AppImage`, from `tauri.linux.conf.json`). It does not include Node or jade: the installed app finds `jade` on PATH. When it is not found, the middle of the window is a setup page instead (`src/ui/Setup.tsx`): with Node 22.18 or newer and npm it installs jade with one button (and shows the command to run by hand), otherwise it links to the Node.js download page; Check again recomputes PATH (on Windows also from the registry, so a Node installed while the window is open is found) and starts jade once it is there. On macOS and Linux an app opened from Finder, the Dock or a desktop launcher gets only the system's default PATH, so the shell asks the user's login shell for its PATH once (`$SHELL -ilc`, at most 5 s), then adds its own and a few usual install folders (`/opt/homebrew/bin`, `/usr/local/bin`, `~/.volta/bin`, `~/.bun/bin`, ...); jade is started with that PATH so it finds `node` too. Tauri does not cross-compile: `.github/workflows/desktop-release.yml`, run by hand from the Actions page, builds all three on GitHub Actions (the macOS one universal, for Intel and Apple Silicon) and keeps them as the run's artifacts, unsigned; with `publish` it also creates the GitHub prerelease `desktop-v<version>` with them.

Updates: at start (at most once a day, off in Settings -> About) the window looks for a newer `desktop-v*` release on GitHub (`src/updates.ts`) and shows a toast whose Download opens its page (`open_url`, which opens only pages under the repository's releases). It does not install anything itself. jade updates itself: the jade/update plugin checks npm once a day and upgrades in the background, and its message shows as a toast. The Rust crates are pinned (`rust-version = "1.93"` with the MSRV-aware resolver) and the `@tauri-apps/*` npm packages follow them: the Tauri CLI refuses mismatched minor versions.

The window's icon (title bar, taskbar, installer) is drawn from `apps/jade/assets/logo.svg` into `src-tauri/icons`.

The Windows installer uses its own NSIS template (`src-tauri/installer.nsi`: Tauri's, copied at `tauri-cli-v2.12.6`, every change marked `jade:`) with its own pages (`installer-ui.nsh`: the mark, the name, where to install and one button; a progress bar; two checkboxes on the last page), in English or Simplified Chinese after Windows' display language (`installer-strings.nsh`). Its bitmaps are drawn from `logo.svg` by `scripts/installer-art.ts` into `src-tauri/installer/` (not in git) on every build (`beforeBuildCommand`). After a Tauri upgrade, copy the new upstream template and carry the `jade:` changes across. After changing those files run `cargo clean -p jade-desktop` in `src-tauri` before building: an incremental build keeps the old icon in the executable. Icons inside the window are Lucide (`lucide-solid`) through `src/ui/icons.tsx`; the window does not use emoji or symbol characters as icons.
