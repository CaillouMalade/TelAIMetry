use super::{Launch, Result};
use std::{sync::Mutex, time::Duration};
use tauri::{AppHandle, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};

const ERROR: &str = "Could not retrieve or verify the update.";
// The builder's `timeout` covers the check only. The plugin leaves the download
// without one, so a dead connection would never return. These limits apply to
// both requests and still allow a slow download that keeps making progress.
// Do not add a total download time limit.
const CONNECT: Duration = Duration::from_secs(20);
const STALL: Duration = Duration::from_secs(45);

// The verified package stays in memory until the user chooses to restart.
#[derive(Default)]
pub struct Pending(Mutex<Option<(Update, Option<Vec<u8>>)>>);

fn allowed(version: &str, url: &str) -> bool {
    let base = format!("https://github.com/CaillouMalade/TelAIMetry/releases/download/v{version}/");
    matches!(
        url.strip_prefix(&base),
        Some("Telaimetry-arm64.app.tar.gz" | "Telaimetry-x64-setup.exe")
    )
}

#[tauri::command]
pub async fn check_update(app: AppHandle) -> Result<Option<String>> {
    if app.state::<Launch>().smoke || app.config().plugins.0["updater"]["pubkey"] == "" {
        return Ok(None);
    }
    let updater = app
        .updater_builder()
        .timeout(Duration::from_secs(60))
        .configure_client(|client| client.connect_timeout(CONNECT).read_timeout(STALL))
        .build()
        .map_err(|_| ERROR)?;
    let Some(update) = updater.check().await.map_err(|_| ERROR)? else {
        return Ok(None);
    };
    let version = update.version.clone();
    if !allowed(&version, update.download_url.as_str()) {
        return Err(ERROR);
    }
    *app.state::<Pending>().0.lock().map_err(|_| ERROR)? = Some((update, None));
    Ok(Some(version))
}

#[tauri::command]
pub async fn download_update(app: AppHandle) -> Result<()> {
    let state = app.state::<Pending>();
    let pending = state.0.lock().map_err(|_| ERROR)?.take();
    let (update, _) = pending.ok_or(ERROR)?;
    let bytes = update.download(|_, _| {}, || {}).await.ok();
    let result = if bytes.is_some() { Ok(()) } else { Err(ERROR) };
    *state.0.lock().map_err(|_| ERROR)? = Some((update, bytes));
    result
}

// Exits or restarts the app. Call only when the user asks for it, never at the
// end of a download that may finish minutes after their click.
#[tauri::command]
pub async fn install_update(app: AppHandle) -> Result<()> {
    let state = app.state::<Pending>();
    let pending = state.0.lock().map_err(|_| ERROR)?.take();
    let (update, bytes) = pending.ok_or(ERROR)?;
    // Tauri verifies the installer signature and signed version before replacing the app.
    let installed = bytes.as_ref().is_some_and(|b| update.install(b).is_ok());
    if !installed {
        *state.0.lock().map_err(|_| ERROR)? = Some((update, bytes));
        return Err(ERROR);
    }
    app.restart()
}

#[test]
fn binds_download_to_release() {
    let url = "https://github.com/CaillouMalade/TelAIMetry/releases/download/v1.2.3/Telaimetry-x64-setup.exe";
    assert!(allowed("1.2.3", url));
    assert!(allowed(
        "1.2.3",
        &url.replace("x64-setup.exe", "arm64.app.tar.gz")
    ));
    assert!(!allowed("1.2.2", url));
    assert!(!allowed("1.2.3", &url.replace("github.com", "example.org")));
    assert!(!allowed("1.2.3", &url.replace("setup.exe", "other.exe")));
}
