use super::{Launch, Result};
use std::sync::Mutex;
use tauri::{AppHandle, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};

const ERROR: &str = "Could not retrieve or verify the update.";

#[derive(Default)]
pub struct Pending(Mutex<Option<Update>>);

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
        .timeout(std::time::Duration::from_secs(60))
        .build()
        .map_err(|_| ERROR)?;
    let Some(update) = updater.check().await.map_err(|_| ERROR)? else {
        return Ok(None);
    };
    let version = update.version.clone();
    if !allowed(&version, update.download_url.as_str()) {
        return Err(ERROR);
    }
    *app.state::<Pending>().0.lock().map_err(|_| ERROR)? = Some(update);
    Ok(Some(version))
}

#[tauri::command]
pub async fn install_update(app: AppHandle) -> Result<()> {
    let state = app.state::<Pending>();
    let update = state.0.lock().map_err(|_| ERROR)?.take().ok_or(ERROR)?;
    // Tauri verifies the installer signature and signed version before replacing the app.
    if update.download_and_install(|_, _| {}, || {}).await.is_err() {
        *state.0.lock().map_err(|_| ERROR)? = Some(update);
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
