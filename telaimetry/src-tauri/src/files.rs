use crate::{Result, media};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::UNIX_EPOCH,
};
use uuid::Uuid;

const LIMIT: u64 = 96 * 1024 * 1024;
const CHANGED: &str = "Recording missing or changed. Reopen the original local file.";
const UNSUPPORTED: &str = "Select a local XRK, XRZ, CSV, MOV, M4V or MP4 file.";

// Only the host sees filesystem paths. Capabilities are regenerated every
// time the user opens a file or restores a saved session.
#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Identity {
    path: PathBuf,
    len: u64,
    modified: u128,
    digest: [u8; 32],
}

impl Identity {
    pub fn key(&self) -> &[u8] {
        &self.digest
    }

    pub fn movie(&self) -> bool {
        extension(&self.path).is_ok_and(|ext| matches!(ext.as_str(), "mov" | "m4v" | "mp4"))
    }

    pub fn name(&self) -> Result<&str> {
        self.path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or(CHANGED)
    }

    // A cheap hint for the list. Opening a session still verifies the digest.
    pub fn available(&self) -> bool {
        local(&self.path)
            && self.path.metadata().is_ok_and(|m| {
                m.is_file()
                    && m.len() == self.len
                    && m.modified()
                        .ok()
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .is_some_and(|d| d.as_millis() == self.modified)
            })
    }

    pub fn same_payload(&self, other: &Self) -> bool {
        self.digest == other.digest
            && self.len == other.len
            && extension(&self.path).ok() == extension(&other.path).ok()
    }
}

#[derive(Clone, Serialize)]
pub struct Info {
    pub id: String,
    name: String,
    format: String,
    pub movie: bool,
    probe: Option<media::Probe>,
}

pub struct Source {
    pub identity: Identity,
    pub info: Info,
    file: Mutex<File>,
}

pub type Handle = Arc<Source>;

fn local(path: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        matches!(path.components().next(), Some(Component::Prefix(p)) if
            matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
    }
    #[cfg(not(windows))]
    true
}

// Only user-selected local raster data. Read the size before asking the
// WebView to decode it, and never give the renderer a filesystem capability.
fn image_size(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR") {
        return Some((
            u32::from_be_bytes(bytes.get(16..20)?.try_into().ok()?),
            u32::from_be_bytes(bytes.get(20..24)?.try_into().ok()?),
        ));
    }
    let mut data = bytes.strip_prefix(&[0xff, 0xd8])?;
    while data.first() == Some(&0xff) {
        data = &data[1..];
        if data.first() == Some(&0xff) {
            continue;
        }
        let kind = *data.first()?;
        let size = u16::from_be_bytes(data.get(1..3)?.try_into().ok()?) as usize;
        if size < 2 || kind == 0xda || kind == 0xd9 {
            return None;
        }
        let segment = data.get(1..=size)?;
        if matches!(kind, 0xc0..=0xc3) {
            let h = u16::from_be_bytes(segment.get(3..5)?.try_into().ok()?);
            let w = u16::from_be_bytes(segment.get(5..7)?.try_into().ok()?);
            return Some((w.into(), h.into()));
        }
        data = &data[1 + size..];
    }
    None
}
pub fn map_image(path: &Path) -> Result<Vec<u8>> {
    const INVALID: &str = "Choose a local PNG or JPEG up to 24 MiB and 24 megapixels.";
    const MAX: u64 = 24 * 1024 * 1024;
    let supported = |p: &Path| {
        local(p)
            && p.extension()
                .and_then(|s| s.to_str())
                .is_some_and(|s| matches!(s.to_ascii_lowercase().as_str(), "png" | "jpg" | "jpeg"))
    };
    if !supported(path) {
        return Err(INVALID);
    }
    let path = path.canonicalize().map_err(|_| INVALID)?;
    if !supported(&path) {
        return Err(INVALID);
    }
    let file = File::open(&path).map_err(|_| INVALID)?;
    let meta = file.metadata().map_err(|_| INVALID)?;
    if !meta.is_file() || meta.len() > MAX {
        return Err(INVALID);
    }
    let mut bytes = Vec::new();
    file.take(MAX + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| INVALID)?;
    let (w, h) = image_size(&bytes).ok_or(INVALID)?;
    if bytes.len() as u64 > MAX
        || w == 0
        || h == 0
        || w > 16384
        || h > 16384
        || u64::from(w) * u64::from(h) > 24_000_000
    {
        return Err(INVALID);
    }
    Ok(bytes)
}

fn extension(path: &Path) -> Result<String> {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .ok_or(UNSUPPORTED)?
        .to_ascii_lowercase();
    match ext.as_str() {
        "csv" | "xrk" | "xrz" | "mov" | "mp4" | "m4v" => Ok(ext),
        _ => Err(UNSUPPORTED),
    }
}

pub fn validate_choice(paths: &[PathBuf], video: bool) -> Result<()> {
    for path in paths {
        match (video, extension(path).as_deref()) {
            (true, Ok("mov" | "mp4" | "m4v")) | (false, Ok("xrk" | "xrz" | "csv")) => (),
            (true, _) => return Err("Choose a local MOV, M4V or MP4 video."),
            (false, _) => return Err("Choose a local XRK, XRZ or CSV recording."),
        }
    }
    Ok(())
}

impl Source {
    fn open(path: &Path) -> Result<Handle> {
        if !local(path) {
            return Err(UNSUPPORTED);
        }
        let format = extension(path)?;
        let path = path.canonicalize().map_err(|_| CHANGED)?;
        if !local(&path) || extension(&path)? != format {
            return Err(UNSUPPORTED);
        }
        let name = path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or(UNSUPPORTED)?
            .to_owned();
        let movie = matches!(format.as_str(), "mov" | "mp4" | "m4v");
        let meta = path.metadata().map_err(|_| CHANGED)?;
        if !meta.is_file() || meta.len() == 0 {
            return Err("Choose a nonempty local file.");
        }
        let len = meta.len();
        if !movie && len > LIMIT {
            return Err("Recording exceeds 96 MiB. Export fewer laps or channels.");
        }
        let mut file = File::open(&path).map_err(|_| CHANGED)?;
        let modified = meta
            .modified()
            .and_then(|t| t.duration_since(UNIX_EPOCH).map_err(std::io::Error::other))
            .map_err(|_| CHANGED)?
            .as_millis();
        let mut hash = Sha256::new();
        if movie {
            // Avoid reading a multi-GiB clip into memory or hashing all of
            // it on each launch. Also require matching length and mtime.
            let mut buf = vec![0; len.min(65536) as usize];
            for start in [0, len.saturating_sub(65536)] {
                file.seek(SeekFrom::Start(start)).map_err(|_| CHANGED)?;
                file.read_exact(&mut buf).map_err(|_| CHANGED)?;
                hash.update(&buf);
            }
        } else {
            let mut buf = vec![0; 65536];
            let mut remaining = len;
            while remaining > 0 {
                let chunk = remaining.min(buf.len() as u64) as usize;
                file.read_exact(&mut buf[..chunk]).map_err(|_| CHANGED)?;
                hash.update(&buf[..chunk]);
                remaining -= chunk as u64;
            }
        }
        let probe = if movie { media::probe(&path) } else { None };
        let identity = Identity {
            path,
            len,
            modified,
            digest: hash.finalize().into(),
        };
        let info = Info {
            id: Uuid::new_v4().simple().to_string(),
            name,
            format,
            movie,
            probe,
        };
        Ok(Arc::new(Self {
            identity,
            info,
            file: Mutex::new(file),
        }))
    }

    pub fn telemetry(&self) -> Result<Vec<u8>> {
        if self.info.movie {
            return Err(UNSUPPORTED);
        }
        let mut f = self.file.lock().map_err(|_| CHANGED)?;
        f.rewind().map_err(|_| CHANGED)?;
        let mut bytes = vec![0; self.identity.len as usize];
        f.read_exact(&mut bytes).map_err(|_| CHANGED)?;
        if self.identity.digest != Sha256::digest(&bytes).as_slice() {
            return Err(CHANGED);
        }
        Ok(bytes)
    }

    pub fn serve(&self, request: &tauri::http::Request<Vec<u8>>) -> media::Reply {
        if !self.info.movie {
            return media::empty(404);
        }
        // WebView2 sniffs ISO BMFF movies through its MP4 demuxer.
        let mime = if cfg!(target_os = "macos") && self.info.format == "mov" {
            "video/quicktime"
        } else {
            "video/mp4"
        };
        media::serve(request, &self.file, self.identity.len, mime)
    }
}

#[derive(Default)]
pub struct Registry(Mutex<HashMap<String, Handle>>);
impl Registry {
    pub fn open(&self, paths: &[PathBuf], check: Option<&[Identity]>) -> Result<Vec<Info>> {
        self.open_paths(paths, check, false)
    }
    pub fn dropped(&self, paths: &[PathBuf]) -> Result<Vec<Info>> {
        if paths.len() > 2 && validate_choice(paths, false).is_ok() {
            self.import(paths)
        } else {
            self.open(paths, None)
        }
    }
    pub fn import(&self, paths: &[PathBuf]) -> Result<Vec<Info>> {
        self.open_paths(paths, None, true)
    }
    fn open_paths(
        &self,
        paths: &[PathBuf],
        check: Option<&[Identity]>,
        catalog: bool,
    ) -> Result<Vec<Info>> {
        if catalog && !(1..=8).contains(&paths.len()) {
            return Err("Import up to eight recordings at a time.");
        }
        if !catalog && (paths.is_empty() || paths.len() > 3) {
            return Err("Choose up to two recordings and one video.");
        }
        let files = paths
            .iter()
            .map(|p| Source::open(p))
            .collect::<Result<Vec<_>>>()?;
        if let Some(keys) = check
            && files.iter().map(|s| &s.identity).ne(keys.iter())
        {
            return Err(CHANGED);
        }
        let movies = files.iter().filter(|s| s.info.movie).count();
        if catalog && movies != 0 {
            return Err("Import XRK, XRZ or CSV recordings here. Open video in Analysis.");
        }
        if !catalog && (movies > 1 || files.len() - movies > 2) {
            return Err("Choose up to two recordings and one video.");
        }
        let mut entries = self.0.lock().map_err(|_| CHANGED)?;
        if entries.len() + files.len() > 12 {
            return Err("Finish the previous import first.");
        }
        Ok(files
            .into_iter()
            .map(|file| {
                let info = file.info.clone();
                entries.insert(info.id.clone(), file);
                info
            })
            .collect())
    }
    pub fn restore(&self, keys: &[Identity]) -> Result<Vec<Info>> {
        self.open(
            &keys.iter().map(|k| k.path.clone()).collect::<Vec<_>>(),
            Some(keys),
        )
    }
    pub fn get(&self, id: &str) -> Result<Handle> {
        self.0
            .lock()
            .map_err(|_| CHANGED)?
            .get(id)
            .cloned()
            .ok_or(CHANGED)
    }
    pub fn release(&self, ids: Vec<String>) {
        if let Ok(mut files) = self.0.lock() {
            for id in ids {
                files.remove(&id);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn local_image_limits_and_headers() {
        assert_eq!(
            image_size(&[
                0xff, 0xd8, 0xff, 0xe0, 0, 3, 0, 0xff, 0xc2, 0, 8, 8, 0, 48, 0, 64, 3
            ]),
            Some((64, 48))
        );
        assert_eq!(image_size(&[0xff, 0xd8, 0xff, 0xc1, 0xff, 0xff]), None);
        let path = std::env::temp_dir().join(format!("{}.png", uuid::Uuid::new_v4()));
        let mut header = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR".to_vec();
        header.extend_from_slice(&[0, 0, 0, 64, 0, 0, 0, 48]);
        assert_eq!(image_size(&header), Some((64, 48)));
        header[17] = 1;
        std::fs::write(&path, header).unwrap();
        assert!(map_image(&path).is_err());
        std::fs::remove_file(path).unwrap();
        assert!(map_image(Path::new("https://invalid.invalid/tile.png")).is_err());
    }
    #[test]
    fn drops_accept_telemetry_batches_but_never_unknown_files() {
        let dir = std::env::temp_dir().join(format!("drop-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let paths = ["one.csv", "two.XRK", "three.xrz", "four.txt"].map(|name| dir.join(name));
        for path in &paths {
            std::fs::write(path, b"synthetic").unwrap();
        }
        let registry = Registry::default();
        assert!(registry.dropped(&paths).is_err());
        assert!(registry.dropped(&vec![paths[0].clone(); 9]).is_err());
        let opened = registry.dropped(&paths[..3]).unwrap();
        assert_eq!(opened.len(), 3);
        registry.release(opened.into_iter().map(|f| f.id).collect());
        for path in &paths {
            std::fs::remove_file(path).unwrap();
        }
        std::fs::remove_dir(dir).unwrap();
    }
    #[test]
    fn validate_dialog_types_after_selection() {
        let choice = |name: &str, video| validate_choice(&[PathBuf::from(name)], video).is_ok();
        for n in ["One.XRK", "Two.xrz", "Three.CsV"] {
            assert!(choice(n, false));
            assert!(!choice(n, true));
        }
        assert!(choice("Clip.MOV", true));
        for n in ["Clip.MOV", "Log.xrk.js", "No extension", "image.jpg"] {
            assert!(!choice(n, false));
        }
    }
    #[test]
    fn paths_are_not_tokens_and_restore_checks_content() {
        let path = std::env::temp_dir().join(format!("{}.csv", Uuid::new_v4()));
        std::fs::write(&path, b"test").unwrap();
        let registry = Registry::default();
        let infos = registry.open(std::slice::from_ref(&path), None).unwrap();
        assert!(registry.get(path.to_str().unwrap()).is_err());
        let source = registry.get(&infos[0].id).unwrap();
        assert_eq!(source.telemetry().unwrap(), b"test");
        let request = tauri::http::Request::new(vec![]);
        assert_eq!(source.serve(&request).status(), 404);
        let again = registry
            .restore(std::slice::from_ref(&source.identity))
            .unwrap();
        assert_ne!(infos[0].id, again[0].id);
        registry.release(vec![infos[0].id.clone()]);
        assert!(registry.get(&infos[0].id).is_err());
        std::fs::write(&path, b"edit").unwrap();
        assert!(source.telemetry().is_err());
        assert!(
            registry
                .restore(std::slice::from_ref(&source.identity))
                .is_err()
        );
        drop(registry);
        drop(source);
        std::fs::remove_file(&path).unwrap();
    }
}
