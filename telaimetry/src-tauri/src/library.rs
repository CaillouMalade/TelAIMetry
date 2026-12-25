use crate::{
    Result,
    files::{Identity, Info, Registry},
};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, path::Path, sync::Mutex};
mod catalog;
pub use catalog::{Edits, Entry, Import, Reference};

const DB_ERROR: &str = "Could not access the local session library.";
const BAD_VIEW: &str = "This saved view is incomplete. Reopen the original recordings.";

// Only explicit settings and bounded summaries cross the persistence boundary.
macro_rules! fields {
    ($name:ident, $($field:ident : $ty:ty),+ $(,)?)=>{
        #[derive(Serialize,Deserialize)]
        #[serde(deny_unknown_fields)]
        pub struct $name { $($field:$ty),+ }
    }
}
fields!(Pick,source:usize,lap:u32,color:String);
fields!(Group,keys:Vec<String>,size:f64);
fields!(Shift,source:usize,lap:u32,key:String,value:f64,unit:String);
fields!(Map,x:f64,y:f64,zoom:f64,follow:Option<bool>);
fields!(Sizes,sidebar:f64,track:f64,mine:f64,reference:f64,video:f64);
fields!(Sync,source:usize,offset:f64,fps:f64,linked:bool,open:bool);
fields!(View,
    panels:[Option<usize>;2],picks:Vec<Pick>,baseline:usize,groups:Vec<Group>,units:BTreeMap<String,String>,
    shifts:Vec<Shift>,axis:String,pin:f64,span:[f64;2],map:Map,sizes:Sizes,folds:[bool;3],
    tips:bool,video:Sync
);
fields!(Saved,files:Vec<Identity>,view:View);

impl View {
    fn valid(&self, count: usize) -> bool {
        (1..=2).contains(&count)
            && self.panels.iter().flatten().count() == count
            && (0..count).all(|i| self.panels.contains(&Some(i)))
            && (1..=6).contains(&self.picks.len())
            && self.baseline < self.picks.len()
            && self.picks.iter().enumerate().all(|(i, p)| {
                !self.picks[..i]
                    .iter()
                    .any(|q| q.source == p.source && q.lap == p.lap)
            })
            && self.picks.iter().all(|p| {
                p.source < count
                    && p.color.len() == 7
                    && p.color.starts_with('#')
                    && p.color.as_bytes()[1..]
                        .iter()
                        .all(|v| v.is_ascii_hexdigit())
            })
            && self.groups.len() <= 64
            && self.groups.iter().all(|g| {
                (1..=8).contains(&g.keys.len())
                    && g.keys.iter().all(|k| k.len() <= 256)
                    && g.size > 0.0
            })
            && self.units.len() <= 256
            && self
                .units
                .iter()
                .all(|(k, v)| k.len() <= 256 && v.len() <= 32)
            && self.shifts.len() <= 512
            && self.shifts.iter().all(|s| {
                s.source < count
                    && s.key.len() <= 256
                    && matches!(s.unit.as_str(), "m" | "ms")
                    && s.value.abs() <= 1e7
            })
            && matches!(self.axis.as_str(), "m" | "s")
            && (0.0..=1.0).contains(&self.pin)
            && self.span[0] >= 0.0
            && self.span[1] <= 1.0
            && self.span[1] > self.span[0]
            && (1.0..=256.0).contains(&self.map.zoom)
            && self.video.source < count
            && self.video.offset.abs() <= 1e7
            && (1.0..=240.0).contains(&self.video.fps)
    }
}

#[derive(Serialize)]
pub struct Summary {
    id: i64,
    name: String,
}
#[derive(Serialize)]
pub struct Restored {
    name: String,
    files: Vec<Info>,
    view: View,
}

pub struct Library(Mutex<Connection>);
impl Library {
    pub fn open(dir: &Path) -> Result<Self> {
        let db = Connection::open(dir.join("sessions.sqlite3")).map_err(|_| DB_ERROR)?;
        db.execute_batch(
            "PRAGMA trusted_schema=OFF;
            PRAGMA foreign_keys=ON;
            CREATE TABLE IF NOT EXISTS sessions (
              id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, state TEXT NOT NULL,
              updated INTEGER DEFAULT (unixepoch()) NOT NULL
            );
            CREATE TABLE IF NOT EXISTS recordings (
              id INTEGER PRIMARY KEY, digest BLOB UNIQUE NOT NULL,
              identity TEXT NOT NULL, details TEXT NOT NULL, color TEXT
            );
            CREATE TABLE IF NOT EXISTS recording_edits (
              recording_id INTEGER PRIMARY KEY REFERENCES recordings(id),
              edits TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS appearance (
              id INTEGER PRIMARY KEY CHECK(id=1), dark INTEGER NOT NULL DEFAULT 0
            );
            INSERT OR IGNORE INTO appearance(id) VALUES (1);
            CREATE TABLE IF NOT EXISTS folders (
              id INTEGER PRIMARY KEY, name TEXT COLLATE NOCASE UNIQUE NOT NULL
            );
            CREATE TABLE IF NOT EXISTS recording_folders (
              recording_id INTEGER PRIMARY KEY REFERENCES recordings(id),
              folder_id INTEGER NOT NULL REFERENCES folders(id)
            );",
        )
        .map_err(|_| DB_ERROR)?;
        Ok(Self(Mutex::new(db)))
    }

    pub fn appearance(&self, dark: Option<bool>) -> Result<bool> {
        let db = self.0.lock().map_err(|_| DB_ERROR)?;
        if let Some(value) = dark {
            db.execute("UPDATE appearance SET dark=?1 WHERE id=1", [value])
                .map_err(|_| DB_ERROR)?;
        }
        db.query_row("SELECT dark FROM appearance WHERE id=1", [], |r| r.get(0))
            .map_err(|_| DB_ERROR)
    }

    pub fn list(&self) -> Result<Vec<Summary>> {
        let db = self.0.lock().map_err(|_| DB_ERROR)?;
        let mut stmt = db
            .prepare("SELECT id,name FROM sessions ORDER BY updated DESC,id DESC")
            .map_err(|_| DB_ERROR)?;
        stmt.query_map([], |r| {
            Ok(Summary {
                id: r.get(0)?,
                name: r.get(1)?,
            })
        })
        .map_err(|_| DB_ERROR)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|_| DB_ERROR)
    }

    pub fn save(
        &self,
        registry: &Registry,
        name: &str,
        id: Option<i64>,
        ids: Vec<String>,
        view: View,
    ) -> Result<i64> {
        let name = name.trim();
        if name.is_empty() || name.chars().count() > 64 {
            return Err("Give this session a name of up to 64 characters.");
        }
        if ids.len() > 3 {
            return Err(BAD_VIEW);
        }
        let sources = ids
            .iter()
            .map(|i| registry.get(i))
            .collect::<Result<Vec<_>>>()?;
        let count = sources.iter().take_while(|s| !s.info.movie).count();
        if !view.valid(count)
            || sources.len() > count + 1
            || (view.video.linked && count == sources.len())
            || (count == 2 && sources[0].identity.same_payload(&sources[1].identity))
        {
            return Err(BAD_VIEW);
        }
        let files = sources.iter().map(|s| s.identity.clone()).collect();
        let state = serde_json::to_string(&Saved { files, view }).map_err(|_| BAD_VIEW)?;
        if state.len() > 131072 {
            return Err(BAD_VIEW);
        }
        let db = self.0.lock().map_err(|_| DB_ERROR)?;
        let save_error = |e: rusqlite::Error| {
            if e.sqlite_error_code() == Some(rusqlite::ErrorCode::ConstraintViolation) {
                "This name is in use. Choose another session name."
            } else {
                DB_ERROR
            }
        };
        if let Some(id) = id {
            if db
                .execute(
                    "UPDATE sessions SET name=?1,state=?2,updated=unixepoch() WHERE id=?3",
                    params![name, state, id],
                )
                .map_err(save_error)?
                != 1
            {
                return Err(BAD_VIEW);
            }
            Ok(id)
        } else {
            db.execute(
                "INSERT INTO sessions(name,state) VALUES (?1,?2)",
                params![name, state],
            )
            .map_err(save_error)?;
            Ok(db.last_insert_rowid())
        }
    }

    fn saved(&self, id: i64) -> Result<(String, Saved)> {
        let (name, json): (String, String) = self
            .0
            .lock()
            .map_err(|_| DB_ERROR)?
            .query_row(
                "SELECT name,state FROM sessions WHERE id=?1 AND length(state)<=131072",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(|_| BAD_VIEW)?;
        let saved: Saved = serde_json::from_str(&json).map_err(|_| BAD_VIEW)?;
        Ok((name, saved))
    }

    pub fn restore(&self, registry: &Registry, id: i64) -> Result<Restored> {
        let (name, mut saved) = self.saved(id)?;
        saved.upgrade()?;
        self.resolve_locations(&mut saved.files)?;
        let files = registry.restore(&saved.files)?;
        if !saved.view.valid(files.iter().filter(|f| !f.movie).count()) {
            registry.release(files.into_iter().map(|f| f.id).collect());
            return Err(BAD_VIEW);
        }
        Ok(Restored {
            name,
            files,
            view: saved.view,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};
    use std::fs;

    fn state() -> Value {
        json!({
            "panels":[0,null], "picks":[{"source":0,"lap":1,"color":"#167c51"}], "baseline":0,
            "groups":[{"keys":["speed|km/h"],"size":1}], "units":{"speed|km/h":"mph"},
            "shifts":[], "axis":"m", "pin":0.375, "span":[0.1,0.6],
            "map":{"x":0.0,"y":0.0,"zoom":2.0},
            "sizes":{"sidebar":300,"track":130,"mine":140,"reference":140,"video":200},
            "folds":[false,false,false], "tips":true,
            "video":{"source":0,"offset":0,"fps":30,"linked":false,"open":false}
        })
    }

    #[test]
    fn sessions_reject_samples_and_impossible_settings() {
        let mut extra = state();
        extra["rows"] = json!([[1, 2, 3]]);
        assert!(serde_json::from_value::<View>(extra).is_err());
        let mut nested = state();
        nested["picks"][0]["samples"] = json!([1, 2, 3]);
        assert!(serde_json::from_value::<View>(nested).is_err());
        for (key, bad) in [
            ("baseline", json!(1)),
            ("panels", json!([0, 1])),
            ("pin", json!(-1)),
            ("span", json!([0.5, 0.4])),
        ] {
            let mut v = state();
            v[key] = bad;
            assert!(!serde_json::from_value::<View>(v).unwrap().valid(1));
        }
    }

    #[test]
    fn alpha_panels_upgrade_without_overwriting_saved_views() {
        let dir = std::env::temp_dir().join(format!("alpha-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let paths = [dir.join("one.csv"), dir.join("two.csv")];
        fs::write(&paths[0], b"one").unwrap();
        fs::write(&paths[1], b"two").unwrap();
        let registry = Registry::default();
        let infos = registry.open(&paths, None).unwrap();
        let a = registry.get(&infos[0].id).unwrap().identity.clone();
        let b = registry.get(&infos[1].id).unwrap().identity.clone();
        let lib = Library::open(&dir).unwrap();
        for (i, files, expected) in [
            (1, vec![a.clone()], [Some(0), None]),
            (2, vec![a.clone(), b], [Some(0), Some(1)]),
            (3, vec![a.clone(), a], [Some(0), None]),
        ] {
            let mut old = state();
            old["panels"] = json!([0, 0]);
            if files.len() == 2 {
                old["picks"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!({"source":1,"lap":1,"color":"#654321"}));
                old["baseline"] = json!(1);
            }
            let json = json!({"files":files,"view":old}).to_string();
            lib.0
                .lock()
                .unwrap()
                .execute(
                    "INSERT INTO sessions (id,name,state) VALUES (?1,?2,?3)",
                    params![i, format!("alpha {i}"), json],
                )
                .unwrap();
            let result = lib.restore(&registry, i).unwrap();
            assert_eq!(result.view.panels, expected);
            assert_eq!(result.view.pin, 0.375);
            assert_eq!(result.view.picks.len(), if i == 2 { 2 } else { 1 });
            if i > 1 {
                assert_eq!(result.view.picks[result.view.baseline].color, "#654321")
            }
            assert_eq!(lib.saved(i).unwrap().1.view.panels, [Some(0), Some(0)]);
            registry.release(result.files.into_iter().map(|f| f.id).collect());
        }
        drop(lib);
        drop(registry);
        for file in paths {
            fs::remove_file(file).unwrap()
        }
        fs::remove_file(dir.join("sessions.sqlite3")).unwrap();
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn one_unreadable_entry_hides_nothing_and_loses_nothing() {
        let dir = std::env::temp_dir().join(format!("partial-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let lib = Library::open(&dir).unwrap();
        let identity = json!({"path":"kept.csv","len":1,"modified":1,"digest":vec![0; 32]});
        let details = json!({"best":42.0,"laps":4,"valid":3});
        for (id, identity, details) in [
            (1, identity.to_string(), details.to_string()),
            (2, identity.to_string(), json!({"future":1}).to_string()),
            (3, "{}".to_string(), details.to_string()),
            (4, identity.to_string(), details.to_string()),
        ] {
            lib.0
                .lock()
                .unwrap()
                .execute(
                    "INSERT INTO recordings(id,digest,identity,details) VALUES (?1,?2,?3,?4)",
                    params![id, vec![id as u8], identity, details],
                )
                .unwrap();
        }
        let future = r#"{"title":"Kept","future":1}"#;
        let stored = |lib: &Library| -> String {
            lib.0
                .lock()
                .unwrap()
                .query_row(
                    "SELECT edits FROM recording_edits WHERE recording_id=4",
                    [],
                    |r| r.get(0),
                )
                .unwrap()
        };
        lib.0
            .lock()
            .unwrap()
            .execute("INSERT INTO recording_edits VALUES (4,?1)", [future])
            .unwrap();
        let rows = serde_json::to_value(lib.recordings().unwrap()).unwrap();
        let marks: Vec<bool> = (0..4)
            .map(|i| rows[i]["unreadable"].as_bool().unwrap())
            .collect();
        assert_eq!(marks, [true, true, true, false]);
        assert_eq!(rows[1]["name"], "Recording 3");
        assert_eq!(rows[1]["missing"], true);
        assert_eq!(rows[2]["name"], "kept.csv");
        assert_eq!(rows[2]["details"]["laps"], 0);
        assert_eq!(rows[3]["details"]["laps"], 4);
        let edits = || serde_json::from_value::<Edits>(json!({"title":"New"})).unwrap();
        assert!(lib.edit(4, edits()).is_err());
        assert_eq!(stored(&lib), future);
        lib.edit(1, edits()).unwrap();
        drop(lib);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn catalog_deduplicates_and_relinks_by_content_across_restarts() {
        let dir = std::env::temp_dir().join(format!("entries-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let source = dir.join("original.csv");
        let moved = dir.join("moved.csv");
        let wrong = dir.join("different.csv");
        fs::write(&source, b"fictional recording").unwrap();
        fs::write(&wrong, b"different recording").unwrap();
        let registry = Registry::default();
        let infos = registry.import(&[source.clone(), wrong.clone()]).unwrap();
        let item = |id: &str| {
            serde_json::from_value::<Import>(json!({"id":id,"details":{
            "track":"Synthetic","best":42.0,"laps":4,"valid":3}}))
            .unwrap()
        };
        assert!(
            serde_json::from_value::<Import>(json!({"id":"token","details":{
            "best":42.0,"laps":4,"valid":3,"rows":[1,2,3]}}))
            .is_err()
        );
        let lib = Library::open(&dir).unwrap();
        assert!(!lib.appearance(None).unwrap());
        assert!(lib.appearance(Some(true)).unwrap());
        let original = &infos[0].id;
        assert!(
            lib.index(
                &registry,
                vec![item(original), item(original)],
                true,
                None,
                None
            )
            .is_err()
        );
        assert!(
            lib.index(
                &registry,
                vec![item(original), item("bad")],
                false,
                None,
                None
            )
            .is_err()
        );
        assert!(lib.recordings().unwrap().is_empty());
        let id = lib
            .index(&registry, vec![item(original)], true, None, None)
            .unwrap()[0];
        assert!(
            lib.index(&registry, vec![item(original)], true, Some(id), None)
                .is_err()
        );
        assert!(lib.color(id, "#xx1234".into()).is_err());
        lib.color(id, "#a52742".into()).unwrap();
        let folder = lib.save_folder(None, "Qualifying".into()).unwrap();
        assert!(lib.save_folder(None, " qualifying ".into()).is_err());
        assert!(lib.save_folder(None, " ".into()).is_err());
        assert!(lib.save_folder(None, "Test\nentry".into()).is_err());
        lib.save_folder(Some(folder), "Saturday".into()).unwrap();
        assert_eq!(
            lib.known(&registry, vec![original.clone()]).unwrap(),
            vec![Some(id)]
        );
        assert!(
            lib.index(
                &registry,
                vec![item(original)],
                false,
                None,
                Some(folder + 10)
            )
            .is_err()
        );
        assert!(lib.file_recordings(vec![id, id + 100], folder).is_err());
        assert!(serde_json::to_value(lib.recordings().unwrap()).unwrap()[0]["folder"].is_null());
        lib.file_recordings(vec![id], folder).unwrap();
        lib.file_recordings(vec![id], 0).unwrap();
        assert!(serde_json::to_value(lib.recordings().unwrap()).unwrap()[0]["folder"].is_null());
        lib.index(&registry, vec![item(original)], false, None, Some(folder))
            .unwrap();
        assert_eq!(fs::read(&source).unwrap(), b"fictional recording");
        let edit = || {
            serde_json::from_value::<Edits>(json!({
                "number":"09","title":"Test run","driver":"Driver A","car":"GT",
                "track":"Another track","tags":"Dry, Final","kind":"Qualifying"
            }))
            .unwrap()
        };
        lib.edit(id, edit()).unwrap();
        assert!(lib.edit(id + 1, edit()).is_err());
        for malformed in [
            json!({"title":"bad\nname"}),
            json!({"number":"0".repeat(25)}),
            json!({"tags":"x".repeat(513)}),
        ] {
            assert!(
                lib.edit(id, serde_json::from_value(malformed).unwrap())
                    .is_err()
            );
        }
        for unsupported in [
            json!({"number":9}),
            json!({"rows":[[1]]}),
            json!({"path":"x"}),
        ] {
            assert!(serde_json::from_value::<Edits>(unsupported).is_err());
        }
        assert_eq!(
            lib.index(&registry, vec![item(original)], false, None, None)
                .unwrap(),
            vec![id]
        );
        let mut view: View = serde_json::from_value(state()).unwrap();
        view.panels = [None, Some(0)];
        let saved = lib
            .save(
                &registry,
                "Reference first",
                None,
                vec![original.clone()],
                view,
            )
            .unwrap();
        registry.release(vec![original.clone()]);
        drop(lib);
        fs::rename(&source, &moved).unwrap();
        let lib = Library::open(&dir).unwrap();
        let rows = serde_json::to_value(lib.recordings().unwrap()).unwrap();
        assert_eq!(rows.as_array().unwrap().len(), 1);
        assert_eq!(rows[0]["color"], "#a52742");
        assert!(lib.appearance(None).unwrap());
        assert_eq!(rows[0]["folder"], folder);
        assert_eq!(lib.folders().unwrap()[0].name, "Saturday");
        assert_eq!(rows[0]["edits"], serde_json::to_value(edit()).unwrap());
        assert_eq!(rows[0]["details"]["track"], "Synthetic");
        assert_eq!(rows[0]["missing"], true);
        assert!(
            !rows.to_string().contains("fictional recording")
                && !rows.to_string().contains("identity")
        );
        assert!(lib.select(&registry, vec![id]).is_err());
        assert!(lib.restore(&registry, saved).is_err());
        assert!(
            lib.relink(&registry, id, None, infos[1].id.clone())
                .is_err()
        );
        assert!(
            lib.relink(&registry, saved, Some(0), infos[1].id.clone())
                .is_err()
        );
        assert!(lib.references(saved).unwrap()[0].missing);
        let new = registry.open(std::slice::from_ref(&moved), None).unwrap();
        lib.relink(&registry, id, None, new[0].id.clone()).unwrap();
        assert_eq!(lib.select(&registry, vec![id]).unwrap().len(), 1);
        assert_eq!(
            lib.restore(&registry, saved).unwrap().view.panels,
            [None, Some(0)]
        );
        lib.relink(&registry, saved, Some(0), new[0].id.clone())
            .unwrap();
        assert_eq!(
            serde_json::to_value(lib.recordings().unwrap()).unwrap()[0]["edits"]["number"],
            "09"
        );
        lib.edit(id, serde_json::from_value(json!({})).unwrap())
            .unwrap();
        assert!(
            serde_json::to_value(lib.recordings().unwrap()).unwrap()[0]["edits"]["title"].is_null()
        );
        assert_eq!(
            lib.saved(saved).unwrap().1.files[0].name().unwrap(),
            "moved.csv"
        );
        assert_eq!(fs::read(&moved).unwrap(), b"fictional recording");
        drop(registry);
        drop(lib);
        for file in [moved, wrong, dir.join("sessions.sqlite3")] {
            fs::remove_file(file).unwrap()
        }
        fs::remove_dir(dir).unwrap();
    }

    // telaimetry/tests/contract.test.ts builds the same JSON from the real UI types.
    #[test]
    fn accepts_the_exact_wire_format_of_the_ui() {
        let wire: Value = serde_json::from_str(include_str!("../../tests/wire.json")).unwrap();
        let view: View = serde_json::from_value(wire["view"].clone()).unwrap();
        assert!(view.valid(2) && !view.valid(1));
        assert_eq!(view.video.offset, -12.345678);
        let mut import = json!({"id":"token","details":wire["details"]});
        assert!(serde_json::from_value::<Import>(import.clone()).is_ok());
        import["details"]["extra"] = json!(1);
        assert!(serde_json::from_value::<Import>(import).is_err());
    }

    #[test]
    fn linked_video_survives_restart_and_relinks_only_to_the_same_clip() {
        let dir = std::env::temp_dir().join(format!("video-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let [log, clip, moved, wrong] =
            ["lap.csv", "clip.mp4", "moved.mp4", "wrong.mp4"].map(|name| dir.join(name));
        fs::write(&log, b"synthetic log").unwrap();
        fs::write(&clip, b"synthetic clip A").unwrap();
        fs::write(&wrong, b"synthetic clip B").unwrap(); // same length, other content
        let registry = Registry::default();
        let ids: Vec<String> = registry
            .open(&[log.clone(), clip.clone()], None)
            .unwrap()
            .into_iter()
            .map(|f| f.id)
            .collect();
        let view = || {
            let mut view: View = serde_json::from_value(state()).unwrap();
            view.video.linked = true;
            view.video.open = true;
            view.video.offset = -12.345678;
            view.video.fps = 59.94;
            view
        };
        let library = Library::open(&dir).unwrap();
        let reversed = vec![ids[1].clone(), ids[0].clone()];
        assert!(
            library
                .save(&registry, "reversed", None, reversed, view())
                .is_err()
        );
        let id = library
            .save(&registry, "onboard", None, ids.clone(), view())
            .unwrap();
        registry.release(ids);
        drop(library);

        let library = Library::open(&dir).unwrap();
        let check = || {
            let restored = library.restore(&registry, id).unwrap();
            let movies: Vec<bool> = restored.files.iter().map(|f| f.movie).collect();
            assert_eq!(movies, [false, true]);
            let sync = restored.view.video;
            assert_eq!((sync.source, sync.offset, sync.fps), (0, -12.345678, 59.94));
            assert!(sync.linked && sync.open);
            registry.release(restored.files.into_iter().map(|f| f.id).collect());
        };
        check();

        fs::rename(&clip, &moved).unwrap();
        assert!(library.restore(&registry, id).is_err());
        let missing: Vec<bool> = library
            .references(id)
            .unwrap()
            .iter()
            .map(|f| f.missing)
            .collect();
        assert_eq!(missing, [false, true]);
        let token = |path: &Path| {
            registry
                .open(&[log.clone(), path.to_owned()], None)
                .unwrap()
                .remove(1)
                .id
        };
        assert!(
            library
                .relink(&registry, id, Some(1), token(&wrong))
                .is_err()
        );
        assert!(
            library
                .relink(&registry, id, Some(0), token(&moved))
                .is_err()
        );
        assert!(library.restore(&registry, id).is_err());
        library
            .relink(&registry, id, Some(1), token(&moved))
            .unwrap();
        check();

        drop(registry);
        drop(library);
        for file in [log, moved, wrong, dir.join("sessions.sqlite3")] {
            fs::remove_file(file).unwrap()
        }
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn an_edited_original_falls_back_to_the_relinked_copy() {
        let dir = std::env::temp_dir().join(format!("copy-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let (first, second) = (dir.join("first.csv"), dir.join("second.csv"));
        fs::write(&first, b"lap one").unwrap();
        fs::write(&second, b"lap one").unwrap();
        let registry = Registry::default();
        let lib = Library::open(&dir).unwrap();
        let import = |path: &std::path::PathBuf| {
            let id = registry.open(std::slice::from_ref(path), None).unwrap()[0]
                .id
                .clone();
            let item = json!({"id":id,"details":{"best":42.0,"laps":4,"valid":3}});
            let item = serde_json::from_value::<Import>(item).unwrap();
            lib.index(&registry, vec![item], false, None, None).unwrap();
            id
        };
        let id = import(&first);
        let view = serde_json::from_value(state()).unwrap();
        let saved = lib.save(&registry, "copy", None, vec![id], view).unwrap();
        import(&second);
        // Same length, so only the digest or timestamp can tell.
        std::thread::sleep(std::time::Duration::from_millis(20));
        fs::write(&first, b"lap two").unwrap();
        assert!(lib.restore(&registry, saved).is_ok());
        drop((lib, registry));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn session_reopens_by_fingerprint_without_copying_rows() {
        let dir = std::env::temp_dir().join(format!("library-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("sample.csv");
        let row = "synthetic-row,112,3";
        fs::write(&path, row).unwrap();
        let registry = Registry::default();
        let source = registry.open(std::slice::from_ref(&path), None).unwrap();
        let ids = vec![source[0].id.clone()];
        let view = || serde_json::from_value::<View>(state()).unwrap();
        let library = Library::open(&dir).unwrap();
        let id = library
            .save(&registry, "  example  ", None, ids.clone(), view())
            .unwrap();
        assert!(
            library
                .save(&registry, "example", None, ids.clone(), view())
                .is_err()
        );
        assert!(
            library
                .save(&registry, " ", None, ids.clone(), view())
                .is_err()
        );
        let mut linked = view();
        linked.video.linked = true;
        assert!(
            library
                .save(&registry, "video", None, ids.clone(), linked)
                .is_err()
        );
        assert_eq!(
            library
                .save(&registry, "updated", Some(id), ids.clone(), view())
                .unwrap(),
            id
        );
        registry.release(ids);
        drop(library);
        let library = Library::open(&dir).unwrap();
        let list = library.list().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "updated");
        let restored = library.restore(&registry, list[0].id).unwrap();
        assert_ne!(restored.files[0].id, source[0].id);
        assert_eq!(restored.view.pin, 0.375);
        assert_eq!(restored.view.units["speed|km/h"], "mph");
        let db = dir.join("sessions.sqlite3");
        assert!(
            !fs::read(&db)
                .unwrap()
                .windows(row.len())
                .any(|w| w == row.as_bytes())
        );
        registry.release(vec![restored.files[0].id.clone()]);
        fs::write(&path, "synthetic-row,113,3").unwrap();
        assert!(library.restore(&registry, id).is_err());
        fs::remove_file(&path).unwrap();
        assert!(library.restore(&registry, id).is_err());
        drop(library);
        fs::remove_file(&db).unwrap();
        fs::remove_dir(&dir).unwrap();
    }
}
