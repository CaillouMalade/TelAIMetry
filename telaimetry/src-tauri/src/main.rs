#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod files;
mod library;
mod media;
mod updates;

use files::{Info, Registry};
use library::{Edits, Entry, Import, Library, Reference, Restored, Summary, View};
use std::{path::PathBuf, sync::Mutex};
use tauri::{
    AppHandle, DragDropEvent, Emitter, Manager, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent, webview::NewWindowResponse, window::Color,
};

type Result<T> = std::result::Result<T, &'static str>;

// Wry reports AppKit points on macOS and device pixels on Windows, and Tauri
// types both as physical. Tell the renderer which of the two it received.
const DROP_IN_POINTS: bool = cfg!(target_os = "macos");

struct Launch {
    paths: Mutex<Vec<PathBuf>>,
    smoke: bool,
}

// Runs before the page's own scripts and styles. The root element may not exist yet.
const DARK_START: &str = "(()=>{const set=()=>{const root=document.documentElement;\
    if(root)root.dataset.theme='dark';return !!root};\
    if(!set())new MutationObserver((_,o)=>{if(set())o.disconnect()})\
    .observe(document,{childList:true})})()";

// Release builds have no console, so an error before the window exists is
// otherwise invisible. Automated runs must still exit without a prompt.
fn launch_failed(quiet: bool, text: &str) -> ! {
    eprintln!("{text}");
    if !quiet {
        rfd::MessageDialog::new()
            .set_level(rfd::MessageLevel::Error)
            .set_title("Telaimetry could not start")
            .set_description(text)
            .show();
    }
    std::process::exit(1)
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|_| "Could not complete the local operation.")?
}

#[tauri::command]
async fn startup(app: AppHandle) -> Result<(bool, Vec<Info>)> {
    blocking(move || {
        let launch = app.state::<Launch>();
        let paths = std::mem::take(&mut *launch.paths.lock().map_err(|_| "Could not open files.")?);
        let registry = app.state::<Registry>();
        // The renderer calls this once per page load. A reloaded page has
        // forgotten its previous handles and can never release them.
        registry.reset();
        let files = if paths.is_empty() {
            vec![]
        } else {
            registry.open(&paths, None)?
        };
        Ok((launch.smoke, files))
    })
    .await
}

#[tauri::command]
fn smoke_complete(app: AppHandle, passed: bool) {
    if app.state::<Launch>().smoke {
        #[cfg(target_os = "macos")]
        if passed {
            eprintln!("TELAIMETRY_SMOKE_OK");
        }
        app.exit(if passed { 0 } else { 2 });
    }
}

#[tauri::command]
async fn choose_files(
    window: WebviewWindow,
    video: bool,
    catalog: bool,
    single: bool,
) -> Result<Vec<Info>> {
    let dialog = rfd::AsyncFileDialog::new().set_parent(&window);
    let paths = if video {
        dialog
            .add_filter("Onboard video", &["mov", "mp4", "m4v"])
            .pick_file()
            .await
            .into_iter()
            .map(|p| p.path().to_owned())
            .collect::<Vec<_>>()
    } else if single {
        dialog
            .add_filter("AiM telemetry", &["xrk", "xrz", "csv"])
            .pick_file()
            .await
            .into_iter()
            .map(|p| p.path().to_owned())
            .collect()
    } else {
        dialog
            .add_filter("AiM telemetry", &["xrk", "xrz", "csv"])
            .pick_files()
            .await
            .unwrap_or_default()
            .into_iter()
            .map(|p| p.path().to_owned())
            .collect()
    };
    files::validate_choice(&paths, video)?;
    if paths.is_empty() {
        return Ok(vec![]);
    }
    blocking(move || {
        let registry = window.state::<Registry>();
        if catalog {
            registry.import(&paths)
        } else {
            registry.open(&paths, None)
        }
    })
    .await
}

#[tauri::command]
async fn read_recording(app: AppHandle, id: String) -> Result<tauri::ipc::Response> {
    blocking(move || {
        app.state::<Registry>()
            .get(&id)?
            .telemetry()
            .map(tauri::ipc::Response::new)
    })
    .await
}

#[tauri::command]
fn release(files: State<Registry>, ids: Vec<String>) {
    files.release(ids);
}
#[tauri::command]
fn sessions(library: State<Library>) -> Result<Vec<Summary>> {
    library.list()
}
#[tauri::command]
async fn recordings(app: AppHandle) -> Result<Vec<Entry>> {
    blocking(move || app.state::<Library>().recordings()).await
}
#[tauri::command]
fn known_recordings(
    library: State<Library>,
    registry: State<Registry>,
    tokens: Vec<String>,
) -> Result<Vec<Option<i64>>> {
    library.known(&registry, tokens)
}
#[tauri::command]
fn appearance(library: State<Library>, dark: Option<bool>) -> Result<bool> {
    library.appearance(dark)
}
#[tauri::command]
fn folders(library: State<Library>) -> Result<Vec<Summary>> {
    library.folders()
}
#[tauri::command]
fn save_folder(library: State<Library>, id: Option<i64>, name: String) -> Result<i64> {
    library.save_folder(id, name)
}
#[tauri::command]
fn file_recordings(library: State<Library>, ids: Vec<i64>, folder: i64) -> Result<()> {
    library.file_recordings(ids, folder)
}
#[tauri::command]
async fn index_recordings(
    app: AppHandle,
    items: Vec<Import>,
    pair: bool,
    reserved: Option<i64>,
    folder: Option<i64>,
) -> Result<Vec<i64>> {
    blocking(move || {
        app.state::<Library>()
            .index(&app.state::<Registry>(), items, pair, reserved, folder)
    })
    .await
}
#[tauri::command]
fn edit_recording(library: State<Library>, id: i64, edits: Edits) -> Result<()> {
    library.edit(id, edits)
}
#[tauri::command]
fn set_recording_color(library: State<Library>, id: i64, color: String) -> Result<()> {
    library.color(id, color)
}
#[tauri::command]
async fn open_recordings(app: AppHandle, ids: Vec<i64>) -> Result<Vec<Info>> {
    blocking(move || app.state::<Library>().select(&app.state::<Registry>(), ids)).await
}
#[tauri::command]
async fn comparison_files(app: AppHandle, id: i64) -> Result<Vec<Reference>> {
    blocking(move || app.state::<Library>().references(id)).await
}
#[tauri::command]
fn relink(
    library: State<Library>,
    files: State<Registry>,
    id: i64,
    slot: Option<usize>,
    token: String,
) -> Result<()> {
    library.relink(&files, id, slot, token)
}
#[tauri::command]
fn save_session(
    library: State<Library>,
    files: State<Registry>,
    name: String,
    id: Option<i64>,
    ids: Vec<String>,
    view: View,
) -> Result<i64> {
    library.save(&files, &name, id, ids, view)
}
#[tauri::command]
async fn restore_session(app: AppHandle, id: i64) -> Result<Restored> {
    blocking(move || app.state::<Library>().restore(&app.state::<Registry>(), id)).await
}

fn main() {
    let mut args = std::env::args_os().skip(1).peekable();
    let smoke = args.peek().is_some_and(|s| s == "--smoke");
    if smoke {
        args.next();
    }
    let paths = args
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .collect();
    let run = tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(updates::Pending::default())
        .manage(Registry::default())
        .manage(Launch {
            paths: Mutex::new(paths),
            smoke,
        })
        .invoke_handler(tauri::generate_handler![
            startup,
            updates::check_update,
            updates::download_update,
            updates::install_update,
            smoke_complete,
            choose_files,
            read_recording,
            release,
            sessions,
            recordings,
            index_recordings,
            known_recordings,
            appearance,
            folders,
            save_folder,
            file_recordings,
            edit_recording,
            set_recording_color,
            open_recordings,
            comparison_files,
            relink,
            save_session,
            restore_session
        ])
        .register_asynchronous_uri_scheme_protocol("onboard", |ctx, req, responder| {
            let url = req.uri();
            let id = url.path().strip_prefix('/').unwrap_or_default();
            if ctx.webview_label() != "main"
                || url.query().is_some()
                || id.len() != 32
                || !id.bytes().all(|c| c.is_ascii_hexdigit())
            {
                responder.respond(media::empty(404));
                return;
            }
            let source = ctx.app_handle().state::<Registry>().get(id);
            tauri::async_runtime::spawn_blocking(move || {
                responder.respond(source.map_or_else(|_| media::empty(404), |s| s.serve(&req)));
            });
        })
        .on_window_event(|window, event| {
            if let WindowEvent::DragDrop(DragDropEvent::Over { position }) = event {
                let point = (position.x, position.y, DROP_IN_POINTS);
                let _ = window.emit("drop-position", Some(point));
            }
            if let WindowEvent::DragDrop(DragDropEvent::Leave) = event {
                let _ = window.emit("drop-position", None::<(f64, f64, bool)>);
            }
            if let WindowEvent::DragDrop(DragDropEvent::Drop { paths, position }) = event {
                let point = (position.x, position.y, DROP_IN_POINTS);
                let paths = paths.clone();
                let window = window.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    let registry = window.state::<Registry>();
                    match registry.dropped(&paths) {
                        Ok(files) => {
                            let _ = window.emit("files-opened", (files, point));
                        }
                        Err(e) => {
                            let _ = window.emit("files-error", e);
                        }
                    }
                });
            }
        })
        .setup(move |app| {
            // Interactive native tests may reopen the same isolated profile.
            // Only a UUID is accepted, never a path supplied by the renderer.
            let profile = std::env::var("TELAIMETRY_TEST_PROFILE")
                .ok()
                .and_then(|s| uuid::Uuid::parse_str(&s).ok());
            let dir = if let Some(id) = profile {
                std::env::temp_dir().join(format!("telaimetry-{id}"))
            } else if smoke {
                std::env::temp_dir().join(format!("telaimetry-{}", uuid::Uuid::new_v4()))
            } else {
                app.path().app_local_data_dir()?
            };
            let library = std::fs::create_dir_all(&dir)
                .map_err(|_| "Could not create the library folder.")
                .and_then(|_| Library::open(&dir))
                .unwrap_or_else(|e| {
                    launch_failed(
                        smoke,
                        &format!(
                            "{e}\n\nClose any other Telaimetry window and check that this folder \
                             is writable:\n{}\n\nYour original recordings are not stored there.",
                            dir.display()
                        ),
                    )
                });
            let dark = library.appearance(None).unwrap_or(false);
            app.manage(library);
            let window =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()));
            // Match --surface in workspace.css so a dark workspace never flashes white.
            let window = if dark {
                window
                    .background_color(Color(24, 28, 33, 255))
                    .initialization_script(DARK_START)
            } else {
                window
            };
            // D3D11 can accept an AVC stream and stall forever before
            // presenting a frame. Keep compositing enabled and use the
            // system player's software video decoder on Windows.
            #[cfg(windows)]
            let window = window.additional_browser_args(concat!(
                "--disable-accelerated-video-decode --disable-background-networking ",
                "--disable-features=msWebOOUI,msPdfOOUI"
            ));
            window
                .user_agent(concat!("Telaimetry/", env!("CARGO_PKG_VERSION"), " (app.telaimetry.desktop)"))
                .title("Telaimetry")
                .inner_size(1420., 910.)
                .min_inner_size(920., 640.)
                .prevent_overflow()
                .center()
                .data_directory(dir.join("webview"))
                .incognito(true)
                // F5 and Ctrl+R would discard the open comparison on Windows.
                .browser_accelerator_keys(false)
                .on_navigation(|url| {
                    matches!(
                        (url.scheme(), url.host_str()),
                        ("tauri", Some("localhost")) | ("http", Some("tauri.localhost"))
                    )
                })
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .build()
                .unwrap_or_else(|e| {
                    launch_failed(
                        smoke,
                        &format!(
                            "Could not open the window.{}\n\n{e}",
                            if cfg!(windows) {
                                " Install or repair the Microsoft Edge WebView2 Runtime, then try again."
                            } else {
                                ""
                            }
                        ),
                    )
                });
            Ok(())
        })
        .run(tauri::generate_context!());
    if let Err(e) = run {
        launch_failed(
            smoke,
            &format!(
                "Could not start.{}\n\n{e}",
                if cfg!(windows) {
                    " Install or repair the Microsoft Edge WebView2 Runtime, then try again."
                } else {
                    ""
                }
            ),
        );
    }
}
