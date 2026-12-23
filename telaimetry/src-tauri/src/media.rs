use serde::Serialize;
use std::{
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::http::{Request, Response, header::*};

const CHUNK: u64 = 2 * 1024 * 1024;
pub type Reply = Response<Vec<u8>>;

pub fn empty(code: u16) -> Reply {
    Response::builder().status(code).body(vec![]).unwrap()
}

fn number(s: &str) -> Option<u64> {
    if s.is_empty() || !s.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    s.parse().ok()
}

// Single ranges only. Never allocate in proportion to a caller's range
// or read a whole movie. The webview requests the next window as needed.
fn range(value: &str, size: u64) -> Option<(u64, u64)> {
    let (a, b) = value.strip_prefix("bytes=")?.split_once('-')?;
    let last = size.checked_sub(1)?;
    let (start, end) = if a.is_empty() {
        let n = number(b)?;
        if n == 0 {
            return None;
        }
        (size.saturating_sub(n), last)
    } else {
        (
            number(a)?,
            if b.is_empty() {
                last
            } else {
                number(b)?.min(last)
            },
        )
    };
    (start <= end).then(|| (start, end.min(start.saturating_add(CHUNK - 1))))
}

pub fn serve(req: &Request<Vec<u8>>, file: &Mutex<File>, size: u64, mime: &str) -> Reply {
    if size == 0 {
        return empty(404);
    }
    let head = req.method() == "HEAD";
    if !head && req.method() != "GET" {
        return empty(405);
    }
    if let Some(origin) = req.headers().get(ORIGIN)
        && origin != "http://tauri.localhost"
        && origin != "tauri://localhost"
    {
        return empty(403);
    }
    let mut response = Response::builder()
        .header(ACCEPT_RANGES, "bytes")
        .header(CONTENT_TYPE, mime)
        .header(CACHE_CONTROL, "no-store")
        .header(X_CONTENT_TYPE_OPTIONS, "nosniff");
    let spec = req.headers().get(RANGE);
    let (start, end) = match spec {
        Some(v) => match v.to_str().ok().and_then(|s| range(s, size)) {
            Some(v) if req.headers().get_all(RANGE).iter().count() == 1 => v,
            _ => {
                return response
                    .status(416)
                    .header(CONTENT_RANGE, format!("bytes */{size}"))
                    .body(vec![])
                    .unwrap();
            }
        },
        None if head => {
            return response
                .status(200)
                .header(CONTENT_LENGTH, size)
                .body(vec![])
                .unwrap();
        }
        None => (0, size.min(CHUNK) - 1),
    };
    if spec.is_some() || end + 1 < size {
        response = response
            .status(206)
            .header(CONTENT_RANGE, format!("bytes {start}-{end}/{size}"));
    }
    let len = end - start + 1;
    let mut body = vec![];
    if !head {
        let Ok(mut reader) = file.lock() else {
            return empty(500);
        };
        if reader.metadata().map_or(true, |m| m.len() != size) {
            return empty(409);
        }
        body.resize(len as usize, 0);
        if reader
            .seek(SeekFrom::Start(start))
            .and_then(|_| reader.read_exact(&mut body))
            .is_err()
        {
            return empty(409);
        }
    }
    response.header(CONTENT_LENGTH, len).body(body).unwrap()
}

#[derive(Clone, Serialize, Default)]
pub struct Probe {
    codec: Option<String>,
    fps: Option<f64>,
}

// Only known install directories. Don't search the recording directory,
// inherit a shell, invoke a URL, follow playlists, or ship codec binaries.
fn probe_path() -> Option<PathBuf> {
    #[cfg(windows)]
    let dirs = ["LOCALAPPDATA", "ProgramFiles"]
        .into_iter()
        .filter_map(std::env::var_os)
        .flat_map(|p| {
            [
                PathBuf::from(&p).join("Microsoft/WinGet/Links"),
                PathBuf::from(p).join("ffmpeg/bin"),
            ]
        });
    #[cfg(not(windows))]
    let dirs = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"]
        .map(PathBuf::from)
        .into_iter();
    dirs.map(|p| {
        p.join(if cfg!(windows) {
            "ffprobe.exe"
        } else {
            "ffprobe"
        })
    })
    .find(|p| p.is_file())
}

pub fn probe(path: &Path) -> Option<Probe> {
    let mut cmd = Command::new(probe_path()?);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let mut child = cmd
        .args([
            "-v",
            "quiet",
            "-protocol_whitelist",
            "file",
            "-f",
            "mov",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=codec_name,avg_frame_rate",
            "-of",
            "json",
            "-i",
        ])
        .arg(path)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()
        .ok()?;
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(None) if start.elapsed() < Duration::from_secs(5) => {
                std::thread::sleep(Duration::from_millis(25))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let result: serde_json::Value =
        serde_json::from_reader(child.stdout.take()?.take(4096)).ok()?;
    let stream = &result["streams"][0];
    let codec = stream["codec_name"]
        .as_str()
        .filter(|s| s.len() < 32)
        .map(String::from);
    let fps = stream["avg_frame_rate"]
        .as_str()
        .and_then(|s| s.split_once('/'))
        .and_then(|(a, b)| Some(a.parse::<f64>().ok()? / b.parse::<f64>().ok()?))
        .filter(|f| (1.0..=240.0).contains(f));
    Some(Probe { codec, fps })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn byte_ranges_are_bounded_and_64_bit() {
        let n = 6_000_000_000;
        assert_eq!(range("bytes=0-1", n), Some((0, 1)));
        assert_eq!(
            range("bytes=4500000000-", n),
            Some((4_500_000_000, 4_500_000_000 + CHUNK - 1))
        );
        assert_eq!(range("bytes=-8", n), Some((n - 8, n - 1)));
        assert_eq!(range("bytes=7-100", 10), Some((7, 9)));
        for bad in [
            "bytes=-0",
            "bytes=-",
            "bytes=10-",
            "bytes=4-1",
            "items=2-3",
            "bytes=+1-2",
            "bytes=0-1,2-3",
            "bytes=0-18446744073709551616",
        ] {
            assert!(range(bad, 10).is_none());
        }
    }
    #[test]
    fn head_seek_and_rejection() {
        let f = Mutex::new(File::open("Cargo.toml").unwrap());
        let n = f.lock().unwrap().metadata().unwrap().len();
        let run = |m: &str, r: &str, o: &str| {
            let req = Request::builder()
                .method(m)
                .header(RANGE, r)
                .header(ORIGIN, o)
                .body(vec![])
                .unwrap();
            serve(&req, &f, n, "video/mp4")
        };
        let app = "tauri://localhost";
        let a = run("GET", "bytes=1-7", app);
        assert_eq!(a.status(), 206);
        assert_eq!(a.body(), b"package");
        assert_eq!(a.headers()[CONTENT_RANGE], format!("bytes 1-7/{n}"));
        assert!(run("HEAD", "bytes=1-7", app).body().is_empty());
        assert_eq!(run("GET", "bytes=2-1", app).status(), 416);
        let head = Request::builder().method("HEAD").body(vec![]).unwrap();
        assert_eq!(
            serve(&head, &f, n, "video/mp4").headers()[CONTENT_LENGTH],
            n.to_string()
        );
        let multiple = Request::builder()
            .header(RANGE, "bytes=0-1")
            .header(RANGE, "bytes=2-3")
            .body(vec![])
            .unwrap();
        let error = serve(&multiple, &f, n, "video/mp4");
        assert_eq!(error.status(), 416);
        assert_eq!(error.headers()[CONTENT_RANGE], format!("bytes */{n}"));
        assert_eq!(
            serve(&Request::new(vec![]), &f, n + 1, "video/mp4").status(),
            409
        );
        assert_eq!(
            serve(&Request::new(vec![]), &f, 0, "video/mp4").status(),
            404
        );
        assert_eq!(run("POST", "bytes=1-7", app).status(), 405);
        assert_eq!(
            run("GET", "bytes=1-7", "https://example.invalid").status(),
            403
        );
    }
}
