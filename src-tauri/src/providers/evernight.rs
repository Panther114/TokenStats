//! Evernight: two sources, one provider kind.
//!
//! - `evernight.db` in the Evernight data directory (`%LOCALAPPDATA%\Evernight`, or `EVERNIGHT_HOME`)
//!   records every local session in OpenCode's schema. Each assistant response carries its token counts,
//!   model and time. Responses billed by the Evernight plan use the provider `evernight`.
//! - Usage exports (JSON Lines, from the Usage page) list the settled plan ledger, including the credits
//!   each request consumed (Normal or Crimson pool). They are read from `EVERNIGHT_USAGE_DIR`, or from the
//!   `usage-exports` folder of the data directory.
//!
//! Plan responses inside the period covered by an export are taken from the export only, so a response
//! that exists in both sources is counted once. Responses outside that period are read from the database.
use crate::model::{parse_ts, Entry, HarnessData, Usage};
use crate::opencode;
use serde::Deserialize;
use std::collections::HashSet;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

const DB_FILE: &str = "evernight.db";
/// Provider recorded for responses billed by the Evernight plan.
const PLAN_PROVIDER: &str = "evernight";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportRow {
    version: u32,
    id: String,
    at: String,
    model: String,
    provider: String,
    pool: String,
    input: u64,
    cached_input: u64,
    output: u64,
    microcredits: u64,
}

/// The Evernight data directory: `EVERNIGHT_HOME`, or `%LOCALAPPDATA%\Evernight`.
pub fn home_dir() -> PathBuf {
    if let Some(root) = std::env::var_os("EVERNIGHT_HOME").filter(|v| !v.is_empty()) {
        return root.into();
    }
    let local = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| crate::model::home_dir().join("AppData").join("Local"));
    local.join("Evernight")
}

/// Folder of JSON Lines exports: `EVERNIGHT_USAGE_DIR`, or `usage-exports` in the data directory.
pub fn export_dir() -> PathBuf {
    match std::env::var_os("EVERNIGHT_USAGE_DIR").filter(|v| !v.is_empty()) {
        Some(dir) => dir.into(),
        None => home_dir().join("usage-exports"),
    }
}

pub fn default_roots() -> Vec<PathBuf> {
    vec![home_dir(), export_dir()]
}

fn read_export(reader: impl BufRead, data: &mut HarnessData) -> Result<(), String> {
    let mut rejected = 0;
    for line in reader.lines() {
        let line = line.map_err(|err| err.to_string())?;
        if line.trim().is_empty() {
            continue;
        }
        let Ok(row) = serde_json::from_str::<ExportRow>(&line) else {
            rejected += 1;
            continue;
        };
        let Some(ts) = parse_ts(&row.at) else {
            rejected += 1;
            continue;
        };
        if row.version != 1 || row.id.is_empty() || row.model.is_empty() || !matches!(row.pool.as_str(), "regular" | "crimson") {
            rejected += 1;
            continue;
        }
        if data.evernight_credits.contains_key(&row.id) {
            continue;
        }
        data.evernight_credits.insert(row.id.clone(), (row.pool, row.microcredits));
        data.entries.push(Entry {
            ts,
            model: row.model,
            provider: Some(row.provider),
            session: row.id,
            project: String::new(),
            usage: Usage {
                input: row.input,
                output: row.output,
                cache_read: row.cached_input,
                ..Usage::default()
            },
            stored_cost: None,
        });
    }
    if rejected > 0 {
        return Err(format!("{rejected} invalid Evernight usage records"));
    }
    Ok(())
}

/// Top-level `.jsonl` files of an export folder. Not recursive, so the data directory is never walked.
fn export_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut found: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_file() && path.extension().is_some_and(|ext| ext == "jsonl"))
        .collect();
    found.sort();
    out.extend(found);
}

pub fn scan(roots: &[PathBuf], data: &mut HarnessData) {
    let mut exports = Vec::new();
    let mut databases = Vec::new();
    for root in roots {
        if root.is_file() {
            if root.extension().is_some_and(|ext| ext == "jsonl") {
                exports.push(root.clone());
            } else if root.file_name().and_then(|n| n.to_str()) == Some(DB_FILE) {
                databases.push(root.clone());
            }
        } else if root.join(DB_FILE).is_file() {
            databases.push(root.join(DB_FILE));
        } else {
            export_files(root, &mut exports);
        }
    }

    // Exports come first: the period they cover decides which database responses they replace.
    let mut window: Option<(i64, i64)> = None;
    for path in &exports {
        data.files += 1;
        let before = data.entries.len();
        let result = File::open(path)
            .map_err(|err| err.to_string())
            .and_then(|file| read_export(BufReader::new(file), data));
        if let Err(err) = result {
            data.errors.push(format!("{}: {err}", path.display()));
        }
        for e in &data.entries[before..] {
            window = Some(window.map_or((e.ts, e.ts), |(lo, hi)| (lo.min(e.ts), hi.max(e.ts))));
        }
    }
    let covered_by_export = |ts: i64, provider: &str| provider == PLAN_PROVIDER && window.is_some_and(|(lo, hi)| (lo..=hi).contains(&ts));

    let mut seen = HashSet::new();
    for db in &databases {
        data.roots.extend(opencode::backup_paths(db).iter().map(|p| p.display().to_string()));
        data.files += 1;
        let mut col = opencode::Collected::default();
        match opencode::read_store(db, &mut col) {
            Ok(()) => opencode::emit(col, data, &mut seen, "Evernight", |m| !covered_by_export(m.ts, &m.provider)),
            Err(err) => data.errors.push(err),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("tokenstats-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn deduplicates_overlapping_exports_and_preserves_credit_units() {
        let row = br#"{"version":1,"id":"stable","at":"2026-11-28T06:00:00Z","model":"go/test","provider":"opencode-go","pool":"crimson","input":4,"cachedInput":12,"output":9,"microcredits":12345}"#;
        let mut data = HarnessData::default();
        read_export(&row[..], &mut data).unwrap();
        read_export(&row[..], &mut data).unwrap();
        assert_eq!(data.entries.len(), 1);
        assert_eq!(data.entries[0].usage.total(), 25);
        assert_eq!(data.entries[0].stored_cost, None);
        assert_eq!(data.evernight_credits["stable"], ("crimson".into(), 12345));
    }

    #[test]
    fn plan_responses_inside_the_export_period_are_counted_once() {
        let dir = temp_dir("evernight-window");
        let db = dir.join(DB_FILE);
        {
            let conn = rusqlite::Connection::open(&db).unwrap();
            conn.execute_batch(
                "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT NOT NULL);
                 CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL,
                   seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
                 INSERT INTO session_v2 VALUES ('s1', 'D:/devs/Evernight');",
            )
            .unwrap();
            let response = |created: &str, provider: &str| {
                format!(
                    r#"{{"time":{{"created":{}}},"model":{{"id":"go/test","providerID":"{provider}"}},"tokens":{{"input":10,"output":2,"cache":{{"read":5,"write":0}}}}}}"#,
                    parse_ts(created).unwrap()
                )
            };
            let rows = [
                ("m1", response("2026-11-27T06:00:00Z", "evernight")),
                ("m2", response("2026-11-28T06:00:00Z", "evernight")),
                ("m3", response("2026-11-28T12:00:00Z", "evernight")),
                ("m4", response("2026-11-28T07:00:00Z", "deepseek")),
            ];
            for (seq, (id, data)) in rows.iter().enumerate() {
                conn.execute(
                    "INSERT INTO session_message VALUES (?1, 's1', 'assistant', ?2, 0, 0, ?3)",
                    rusqlite::params![id, seq as i64, data],
                )
                .unwrap();
            }
        }
        let export = dir.join("usage-exports");
        std::fs::create_dir_all(&export).unwrap();
        std::fs::write(
            export.join("evernight-usage.jsonl"),
            concat!(
                r#"{"version":1,"id":"e1","at":"2026-11-28T06:00:00Z","model":"go/test","provider":"opencode-go","pool":"regular","input":4,"cachedInput":12,"output":9,"microcredits":100}"#,
                "\n",
                r#"{"version":1,"id":"e2","at":"2026-11-28T09:00:00Z","model":"go/test","provider":"opencode-go","pool":"regular","input":4,"cachedInput":12,"output":9,"microcredits":200}"#,
                "\n",
            ),
        )
        .unwrap();

        let mut data = HarnessData::default();
        scan(&[dir.clone(), export], &mut data);
        let local: Vec<&Entry> = data.entries.iter().filter(|e| e.session == "s1").collect();
        let exported: Vec<&Entry> = data.entries.iter().filter(|e| e.session != "s1").collect();
        assert!(data.errors.is_empty(), "{:?}", data.errors);
        assert_eq!(exported.len(), 2);
        // m1 precedes the export and m3 follows it; m2 is covered by the export; m4 is not a plan response.
        let stamps: Vec<i64> = local.iter().map(|e| e.ts).collect();
        assert_eq!(local.len(), 3, "{stamps:?}");
        assert!(!stamps.contains(&parse_ts("2026-11-28T06:00:00Z").unwrap()));
        assert!(stamps.contains(&parse_ts("2026-11-28T07:00:00Z").unwrap()));
        assert_eq!(data.evernight_credits.len(), 2);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
