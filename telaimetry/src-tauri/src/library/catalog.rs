use super::{BAD_VIEW, DB_ERROR, Identity, Info, Library, Registry, Result, Saved};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};

const MISSING: &str = "The original file is missing or has changed. Locate the matching original.";
const NEWER: &str =
    "These session details cannot be read by this version. They were left untouched.";
const WRONG: &str =
    "This file does not match the original. Choose the unchanged recording or movie.";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Course {
    length: Option<u32>,
    cells: Option<Vec<u32>>,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct Details {
    course: Option<Course>,
    layout: Option<String>,
    date: Option<String>,
    time: Option<String>,
    track: Option<String>,
    driver: Option<String>,
    car: Option<String>,
    number: Option<String>,
    kind: Option<String>,
    championship: Option<String>,
    tags: Option<String>,
    best: f64,
    laps: u32,
    valid: u32,
}
impl Details {
    fn valid(&self) -> bool {
        self.best.is_finite()
            && self.best > 0.
            && self.valid > 0
            && self.valid <= self.laps
            && self.laps <= 100_000
            && self.course.as_ref().is_none_or(|c| {
                c.length.is_none_or(|l| l <= 10_000_000)
                    && c.cells
                        .as_ref()
                        .is_none_or(|a| a.len() <= 192 && a.windows(2).all(|w| w[0] < w[1]))
            })
            && [
                &self.date,
                &self.time,
                &self.layout,
                &self.track,
                &self.driver,
                &self.car,
                &self.number,
                &self.kind,
                &self.championship,
                &self.tags,
            ]
            .into_iter()
            .flatten()
            .all(|s| s.len() <= 512 && !s.chars().any(char::is_control))
    }
}

// Overrides belong to the recording, independently of its current path,
// imported header or any particular comparison. None inherits the header.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Edits {
    title: Option<String>,
    number: Option<String>,
    driver: Option<String>,
    track: Option<String>,
    car: Option<String>,
    kind: Option<String>,
    tags: Option<String>,
}
impl Edits {
    fn valid(&self) -> bool {
        [
            (&self.title, 120),
            (&self.number, 24),
            (&self.driver, 120),
            (&self.track, 120),
            (&self.car, 120),
            (&self.kind, 120),
            (&self.tags, 512),
        ]
        .into_iter()
        .all(|(field, max)| {
            field.as_ref().is_none_or(|s| {
                s.chars().count() <= max && s.trim() == s && !s.chars().any(char::is_control)
            })
        })
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Import {
    id: String,
    details: Details,
}

#[derive(Serialize)]
pub struct Entry {
    folder: Option<i64>,
    id: i64,
    name: String,
    details: Details,
    edits: Option<Edits>,
    color: Option<String>,
    missing: bool,
    unreadable: bool,
}

#[derive(Serialize)]
pub struct Reference {
    pub name: String,
    pub movie: bool,
    pub missing: bool,
}

impl Saved {
    // Alpha 0.1.0 mirrored the first file in both panels. Upgrade only
    // in memory. A subsequent explicit save writes the new assignment.
    pub(super) fn upgrade(&mut self) -> Result<()> {
        let count = self.files.iter().take_while(|f| !f.movie()).count();
        if !(1..=2).contains(&count)
            || self.files.len() > count + 1
            || self.view.baseline >= self.view.picks.len()
            || self.view.panels.iter().flatten().any(|i| *i >= count)
        {
            return Err(BAD_VIEW);
        }
        if count == 2 && self.files[0].same_payload(&self.files[1]) {
            self.files.remove(1);
            let view = &mut self.view;
            view.panels = [Some(0), None];
            let baseline = view.picks[view.baseline].lap;
            let mut keep = std::collections::BTreeSet::new();
            // Prefer the baseline colour when the exact lap appeared twice.
            let base_color = view.picks[view.baseline].color.clone();
            view.picks.retain_mut(|p| {
                p.source = 0;
                if p.lap == baseline {
                    p.color = base_color.clone()
                }
                keep.insert(p.lap)
            });
            view.baseline = view
                .picks
                .iter()
                .position(|p| p.lap == baseline)
                .ok_or(BAD_VIEW)?;
            view.video.source = 0;
            let mut seen = std::collections::BTreeSet::new();
            view.shifts.retain_mut(|s| {
                s.source = 0;
                seen.insert((s.lap, s.key.clone()))
            });
        } else if let [Some(a), Some(b)] = self.view.panels
            && a == b
        {
            self.view.panels = [Some(a), if count == 2 { Some(1 - a) } else { None }];
        }
        if !self
            .view
            .valid(self.files.iter().filter(|f| !f.movie()).count())
        {
            return Err(BAD_VIEW);
        }
        Ok(())
    }
}

fn identity(db: &Connection, id: i64) -> Result<Identity> {
    let json: String = db
        .query_row("SELECT identity FROM recordings WHERE id=?1", [id], |r| {
            r.get(0)
        })
        .map_err(|_| MISSING)?;
    serde_json::from_str(&json).map_err(|_| DB_ERROR)
}

// Folder membership is a catalogue relationship. No path or file is moved.
// Zero is the UI's Unfiled destination. Missing destination on plain reimport
// leaves the existing relationship intact.
fn file_in(db: &Connection, id: i64, folder: i64) -> Result<()> {
    if folder == 0 {
        db.execute("DELETE FROM recording_folders WHERE recording_id=?1", [id])
            .map_err(|_| DB_ERROR)?;
    } else {
        db.execute(
            "INSERT INTO recording_folders(recording_id,folder_id) VALUES (?1,?2)
                    ON CONFLICT(recording_id) DO UPDATE SET folder_id=excluded.folder_id",
            params![id, folder],
        )
        .map_err(|_| "Choose an existing session and folder.")?;
    }
    Ok(())
}

impl Library {
    pub fn folders(&self) -> Result<Vec<super::Summary>> {
        let db = self.0.lock().map_err(|_| DB_ERROR)?;
        let mut stmt = db
            .prepare("SELECT id,name FROM folders ORDER BY name")
            .map_err(|_| DB_ERROR)?;
        stmt.query_map([], |r| {
            Ok(super::Summary {
                id: r.get(0)?,
                name: r.get(1)?,
            })
        })
        .map_err(|_| DB_ERROR)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|_| DB_ERROR)
    }
    pub fn save_folder(&self, id: Option<i64>, name: String) -> Result<i64> {
        let name = name.trim();
        if name.is_empty()
            || name.chars().count() > 64
            || name.chars().any(char::is_control)
            || name.eq_ignore_ascii_case("Unfiled")
            || name.eq_ignore_ascii_case("All sessions")
        {
            return Err("Choose a distinct folder name of up to 64 characters.");
        }
        let db = self.0.lock().map_err(|_| DB_ERROR)?;
        match id {
            Some(id) => db.query_row(
                "UPDATE folders SET name=?1 WHERE id=?2 RETURNING id",
                params![name, id],
                |r| r.get(0),
            ),
            None => db.query_row(
                "INSERT INTO folders(name) VALUES (?1) RETURNING id",
                [name],
                |r| r.get(0),
            ),
        }
        .map_err(|_| "Could not save folder. Choose a unique name.")
    }
    pub fn file_recordings(&self, ids: Vec<i64>, folder: i64) -> Result<()> {
        if !(1..=8).contains(&ids.len()) {
            return Err(BAD_VIEW);
        }
        let mut db = self.0.lock().map_err(|_| DB_ERROR)?;
        let tx = db.transaction().map_err(|_| DB_ERROR)?;
        for id in ids {
            file_in(&tx, id, folder)?;
        }
        tx.commit().map_err(|_| DB_ERROR)
    }
    pub fn recordings(&self) -> Result<Vec<Entry>> {
        // Read the rows, then release the library before touching each file. A
        // sleeping disk or network volume must not block the main thread's commands.
        let mut entries = self.entries()?;
        for (file, entry) in &mut entries {
            entry.missing = !file.as_ref().is_some_and(Identity::available);
        }
        Ok(entries.into_iter().map(|(_, entry)| entry).collect())
    }
    fn entries(&self) -> Result<Vec<(Option<Identity>, Entry)>> {
        let db = self.0.lock().map_err(|_| DB_ERROR)?;
        let mut stmt = db
            .prepare(
                "SELECT r.id,r.identity,r.details,r.color,e.edits,f.folder_id
                      FROM recordings r LEFT JOIN recording_edits e ON e.recording_id=r.id
                      LEFT JOIN recording_folders f ON f.recording_id=r.id
                      ORDER BY r.id DESC",
            )
            .map_err(|_| DB_ERROR)?;
        let mut rows = stmt.query([]).map_err(|_| DB_ERROR)?;
        let mut entries = Vec::new();
        while let Some(r) = rows.next().map_err(|_| DB_ERROR)? {
            // One damaged row, or one written by a newer version, must not hide
            // the other sessions. Keep it listed, blank and marked unreadable.
            let id: i64 = r.get(0).map_err(|_| DB_ERROR)?;
            let json = |column| r.get::<_, Option<String>>(column).ok().flatten();
            let file: Option<Identity> = json(1).and_then(|s| serde_json::from_str(&s).ok());
            let details: Option<Details> = json(2).and_then(|s| serde_json::from_str(&s).ok());
            let edits: rusqlite::Result<Option<String>> = r.get(4);
            let edits = match edits {
                Ok(None) => Ok(None),
                Ok(Some(s)) => serde_json::from_str(&s).map(Some).map_err(|_| ()),
                Err(_) => Err(()),
            };
            let name = file.as_ref().and_then(|f| f.name().ok());
            let entry = Entry {
                folder: r.get(5).unwrap_or_default(),
                id,
                name: name.map_or_else(|| format!("Recording {id}"), str::to_owned),
                unreadable: name.is_none() || details.is_none() || edits.is_err(),
                details: details.unwrap_or_default(),
                edits: edits.unwrap_or_default(),
                color: r.get(3).unwrap_or_default(),
                missing: false,
            };
            entries.push((file, entry));
        }
        Ok(entries)
    }

    // Look up known identities before a proposed comparison can write a
    // new path or refresh imported metadata. No filesystem paths cross IPC.
    pub fn known(&self, registry: &Registry, tokens: Vec<String>) -> Result<Vec<Option<i64>>> {
        if !(1..=2).contains(&tokens.len()) {
            return Err(BAD_VIEW);
        }
        let db = self.0.lock().map_err(|_| DB_ERROR)?;
        tokens
            .iter()
            .map(|token| {
                let file = registry.get(token)?;
                db.query_row(
                    "SELECT id FROM recordings WHERE digest=?1",
                    [file.identity.key()],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|_| DB_ERROR)
            })
            .collect()
    }

    // Decode the entire batch first, then commit only whitelisted metadata.
    // Importing another copy of identical content retains its colour and ID.
    pub fn index(
        &self,
        registry: &Registry,
        items: Vec<Import>,
        pair: bool,
        reserved: Option<i64>,
        folder: Option<i64>,
    ) -> Result<Vec<i64>> {
        if !(1..=8).contains(&items.len()) || (pair && items.len() > 2) {
            return Err(BAD_VIEW);
        }
        let mut db = self.0.lock().map_err(|_| DB_ERROR)?;
        let tx = db.transaction().map_err(|_| DB_ERROR)?;
        let mut ids = Vec::new();
        for item in items {
            let s = registry.get(&item.id)?;
            if s.info.movie || !item.details.valid() {
                return Err(BAD_VIEW);
            }
            let file = serde_json::to_string(&s.identity).map_err(|_| DB_ERROR)?;
            let meta = serde_json::to_string(&item.details).map_err(|_| DB_ERROR)?;
            let id: i64 = tx.query_row(
                "INSERT INTO recordings(digest,identity,details) VALUES (?1,?2,?3)
                ON CONFLICT(digest) DO UPDATE SET identity=excluded.identity, details=excluded.details
                RETURNING id",
                params![s.identity.key(), file, meta],
                |r| r.get(0),
            ).map_err(|_| DB_ERROR)?;
            if pair && (ids.contains(&id) || reserved == Some(id)) {
                return Err(
                    "Choose a different recording. To compare laps from the same session, tick them in its lap list.",
                );
            }
            if let Some(folder) = folder {
                if pair {
                    return Err(BAD_VIEW);
                }
                file_in(&tx, id, folder)?;
            }
            ids.push(id);
        }
        tx.commit().map_err(|_| DB_ERROR)?;
        Ok(ids)
    }

    pub fn edit(&self, id: i64, edits: Edits) -> Result<()> {
        if !edits.valid() {
            return Err("Check the length and characters in your session details.");
        }
        let json = serde_json::to_string(&edits).map_err(|_| DB_ERROR)?;
        let db = self.0.lock().map_err(|_| DB_ERROR)?;
        // The user typed these. Never replace a version this build cannot show.
        let prior: Option<String> = db
            .query_row(
                "SELECT edits FROM recording_edits WHERE recording_id=?1",
                [id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|_| NEWER)?;
        if prior.is_some_and(|json| serde_json::from_str::<Edits>(&json).is_err()) {
            return Err(NEWER);
        }
        let count = db
            .execute(
                "INSERT INTO recording_edits (recording_id,edits)
             SELECT id,?2 FROM recordings WHERE id=?1
             ON CONFLICT(recording_id) DO UPDATE SET edits=excluded.edits",
                params![id, json],
            )
            .map_err(|_| DB_ERROR)?;
        if count != 1 {
            return Err(MISSING);
        }
        Ok(())
    }

    pub fn color(&self, id: i64, color: String) -> Result<()> {
        if color.len() != 7
            || !color.starts_with('#')
            || !color.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
        {
            return Err("Invalid session colour.");
        }
        let db = self.0.lock().map_err(|_| DB_ERROR)?;
        if db
            .execute(
                "UPDATE recordings SET color=?1 WHERE id=?2",
                params![color, id],
            )
            .map_err(|_| DB_ERROR)?
            != 1
        {
            return Err(MISSING);
        }
        Ok(())
    }

    pub fn select(&self, registry: &Registry, ids: Vec<i64>) -> Result<Vec<Info>> {
        if !(1..=2).contains(&ids.len()) || (ids.len() == 2 && ids[0] == ids[1]) {
            return Err(BAD_VIEW);
        }
        let keys = {
            let db = self.0.lock().map_err(|_| DB_ERROR)?;
            ids.iter()
                .map(|id| identity(&db, *id))
                .collect::<Result<Vec<_>>>()?
        };
        registry.restore(&keys).map_err(|_| MISSING)
    }

    pub(super) fn resolve_locations(&self, files: &mut [Identity]) -> Result<()> {
        for f in files {
            if f.movie() || f.unchanged() {
                continue;
            }
            let json: Option<String> = self
                .0
                .lock()
                .map_err(|_| DB_ERROR)?
                .query_row(
                    "SELECT identity FROM recordings WHERE digest=?1",
                    [f.key()],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|_| DB_ERROR)?;
            if let Some(json) = json {
                let next: Identity = serde_json::from_str(&json).map_err(|_| DB_ERROR)?;
                if f.same_payload(&next) && (next.available() || !f.available()) {
                    *f = next
                }
            }
        }
        Ok(())
    }

    pub fn references(&self, id: i64) -> Result<Vec<Reference>> {
        let (_, mut saved) = self.saved(id)?;
        self.resolve_locations(&mut saved.files)?;
        saved
            .files
            .iter()
            .map(|f| {
                Ok(Reference {
                    name: f.name()?.to_owned(),
                    movie: f.movie(),
                    missing: !f.available(),
                })
            })
            .collect()
    }

    // The candidate is a fresh capability from the native picker. No
    // renderer path is accepted, and a mismatch leaves both tables untouched.
    pub fn relink(
        &self,
        registry: &Registry,
        id: i64,
        slot: Option<usize>,
        token: String,
    ) -> Result<()> {
        let source = registry.get(&token)?;
        let next = &source.identity;
        let replacement = serde_json::to_string(next).map_err(|_| DB_ERROR)?;
        let comparison = if let Some(index) = slot {
            let (_, mut saved) = self.saved(id)?;
            let original = saved.files.get_mut(index).ok_or(BAD_VIEW)?;
            if !original.same_payload(next) {
                return Err(WRONG);
            }
            *original = next.clone();
            Some(serde_json::to_string(&saved).map_err(|_| DB_ERROR)?)
        } else {
            None
        };
        let mut db = self.0.lock().map_err(|_| DB_ERROR)?;
        let tx = db.transaction().map_err(|_| DB_ERROR)?;
        if let Some(json) = comparison {
            if tx
                .execute(
                    "UPDATE sessions SET state=?1 WHERE id=?2",
                    params![json, id],
                )
                .map_err(|_| DB_ERROR)?
                != 1
            {
                return Err(BAD_VIEW);
            }
        } else if !identity(&tx, id)?.same_payload(next) {
            return Err(WRONG);
        }
        if !source.info.movie {
            tx.execute(
                "UPDATE recordings SET identity=?1 WHERE digest=?2",
                params![replacement, next.key()],
            )
            .map_err(|_| DB_ERROR)?;
        }
        tx.commit().map_err(|_| DB_ERROR)?;
        Ok(())
    }
}
