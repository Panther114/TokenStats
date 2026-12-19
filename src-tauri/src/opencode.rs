//! OpenCode: `$OPENCODE_DATA_DIR` or `$XDG_DATA_HOME/opencode` or `~/.local/share/opencode`.
//!
//! The desktop app runs the bundled `opencode-cli` as a sidecar, so desktop and CLI share
//! one SQLite database (`opencode.db`, or `opencode-<channel>.db`). Schema v2 stores
//! messages in `session_message` (JSON `data`, `type` = assistant/user/...), v1 in `message`;
//! legacy installs keep `storage/message/<session>/<id>.json`. The database is opened
//! read-only. Forked sessions copy the parent's rows up to `fork_boundary`; those are skipped.
//!
//! Not every model call leaves an assistant row. Compaction summaries are stored as `compaction`
//! rows with their own usage, and title generation, failed steps and responses later removed by a
//! revert only add to the session's running totals (`tokens_*`, `cost` in `session_v2`). The part
//! of those totals not covered by counted rows is emitted as one residual entry per session.
//! Sessions deleted from the live database are read from backup copies beside it
//! (`opencode.db.bak*`), when such copies exist.
//!
//! The same store format is used by Evernight (`evernight.db`), so the reader is shared.
use crate::model::{project_name, Entry, HarnessData, Prompt, Usage};
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

pub fn data_dirs() -> Vec<PathBuf> {
    if let Ok(v) = std::env::var("OPENCODE_DATA_DIR") {
        return v.split(',').map(str::trim).filter(|s| !s.is_empty()).map(PathBuf::from).filter(|p| p.is_dir()).collect();
    }
    let base = std::env::var("XDG_DATA_HOME")
        .ok()
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or_else(|| crate::model::home_dir().join(".local").join("share"));
    let d = base.join("opencode");
    if d.is_dir() { vec![d] } else { vec![] }
}

pub fn db_path(dir: &Path) -> Option<PathBuf> {
    let main = dir.join("opencode.db");
    if main.is_file() {
        return Some(main);
    }
    let mut chans: Vec<PathBuf> = std::fs::read_dir(dir)
        .ok()?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| {
            let n = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            n.starts_with("opencode-") && n.ends_with(".db")
        })
        .collect();
    chans.sort();
    chans.into_iter().next()
}

/// Signature used to detect database changes (main file plus WAL).
pub fn db_signature(db: &Path) -> (u64, i64) {
    let mut size = 0u64;
    let mut mtime = 0i64;
    for p in [db.to_path_buf(), PathBuf::from(format!("{}-wal", db.display()))] {
        if let Ok(m) = std::fs::metadata(&p) {
            size = size.wrapping_add(m.len());
            mtime = mtime.max(crate::scan::mtime_ns(&m));
        }
    }
    (size, mtime)
}

/// One assistant response with its token counts.
pub struct Msg {
    pub id: String,
    pub session: String,
    pub ts: i64,
    pub model: String,
    pub provider: String,
    pub usage: Usage,
    pub cost: f64,
}

/// Responses, prompts and session directories read from one OpenCode-format store.
#[derive(Default)]
pub struct Collected {
    pub msgs: Vec<Msg>,
    /// (message id, epoch ms, session id) for each user prompt.
    pub prompts: Vec<(String, i64, String)>,
    /// Session id to project label.
    pub session_dir: HashMap<String, String>,
    /// Every session id present in the store's session tables.
    pub sessions: HashSet<String>,
}

fn parse_message(id: &str, session: &str, row_ts: i64, d: &Value) -> Option<Msg> {
    let t = d.get("tokens")?;
    let n = |v: Option<&Value>| v.and_then(|x| x.as_u64().or_else(|| x.as_f64().map(|f| f.max(0.0) as u64))).unwrap_or(0);
    let input = n(t.get("input"));
    let mut output = n(t.get("output"));
    let reasoning = n(t.get("reasoning"));
    let cache_read = n(t.pointer("/cache/read"));
    let cache_write = n(t.pointer("/cache/write"));
    let mut extra = reasoning;
    let total = n(t.get("total"));
    let known = input + output + cache_read + cache_write + extra;
    if total > known {
        if output == 0 { output = total - known } else { extra += total - known }
    }
    if input + output + cache_read + cache_write + extra == 0 {
        return None;
    }
    let m = d.get("model");
    let s = |v: Option<&Value>| v.and_then(Value::as_str).filter(|s| !s.is_empty()).map(String::from);
    let model = s(m.and_then(|m| m.get("id")))
        .or_else(|| s(m.and_then(|m| m.get("modelID"))))
        .or_else(|| s(d.get("modelID")))
        .or_else(|| s(m))?;
    let provider = s(m.and_then(|m| m.get("providerID"))).or_else(|| s(d.get("providerID"))).unwrap_or_default();
    let ts = d.pointer("/time/created").and_then(Value::as_i64).filter(|&x| x > 0).unwrap_or(row_ts);
    Some(Msg {
        id: id.to_string(),
        session: s(d.get("sessionID")).unwrap_or_else(|| session.to_string()),
        ts,
        model,
        provider,
        usage: Usage { input, output: output + extra, cache_read, cache_write, cache_write_1h: 0, reasoning },
        cost: d.get("cost").and_then(Value::as_f64).unwrap_or(0.0),
    })
}

fn table_exists(c: &Connection, name: &str) -> bool {
    c.query_row("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1", [name], |_| Ok(())).is_ok()
}

fn columns(c: &Connection, table: &str) -> HashSet<String> {
    let mut out = HashSet::new();
    if let Ok(mut st) = c.prepare(&format!("PRAGMA table_info({table})")) {
        if let Ok(rows) = st.query_map([], |r| r.get::<_, String>(1)) {
            out.extend(rows.flatten());
        }
    }
    out
}

/// Reads an OpenCode-format database (schema v2 `session_message`, or v1 `message`) read-only.
pub fn read_db(db: &Path, col: &mut Collected) -> Result<(), String> {
    let Collected { msgs, prompts, session_dir, sessions } = col;
    let start = msgs.len();
    let uri = format!("file:{}?mode=ro", db.to_string_lossy().replace('\\', "/"));
    let c = Connection::open_with_flags(&uri, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI | OpenFlags::SQLITE_OPEN_NO_MUTEX)
        .map_err(|e| format!("{}: {e}", db.display()))?;
    let _ = c.busy_timeout(std::time::Duration::from_millis(1500));

    for t in ["session_v2", "session"] {
        if !table_exists(&c, t) {
            continue;
        }
        if let Ok(mut st) = c.prepare(&format!("SELECT id FROM {t}")) {
            if let Ok(rows) = st.query_map([], |r| r.get::<_, String>(0)) {
                sessions.extend(rows.flatten());
            }
        }
        if columns(&c, t).contains("directory") {
            if let Ok(mut st) = c.prepare(&format!("SELECT id, directory FROM {t}")) {
                let rows = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)));
                if let Ok(rows) = rows {
                    for (id, d) in rows.flatten() {
                        if let Some(d) = d {
                            session_dir.entry(id).or_insert_with(|| project_name(&d));
                        }
                    }
                }
            }
        }
    }

    if table_exists(&c, "message") {
        let mut st = c.prepare("SELECT id, session_id, time_created, data FROM message").map_err(|e| e.to_string())?;
        let rows = st
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<i64>>(2)?.unwrap_or(0), r.get::<_, String>(3)?)))
            .map_err(|e| e.to_string())?;
        for (id, sid, ts, data) in rows.flatten() {
            let Ok(d) = serde_json::from_str::<Value>(&data) else { continue };
            if d.get("role").and_then(Value::as_str) == Some("user") {
                let t = d.pointer("/time/created").and_then(Value::as_i64).unwrap_or(ts);
                prompts.push((id, t, sid));
            } else if let Some(m) = parse_message(&id, &sid, ts, &d) {
                msgs.push(m);
            }
        }
    }

    if table_exists(&c, "session_message") {
        // Fork cutoffs: rows of a fork with seq <= cutoff are copied parent history.
        let mut cutoff: HashMap<String, i64> = HashMap::new();
        let cols = columns(&c, "session_v2");
        if cols.contains("fork_session_id") && cols.contains("fork_boundary") {
            if let Ok(mut st) = c.prepare("SELECT id, fork_session_id, fork_boundary FROM session_v2 WHERE fork_session_id IS NOT NULL AND fork_boundary IS NOT NULL") {
                let rows: Vec<(String, String, String)> = st
                    .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                    .map(|r| r.flatten().collect())
                    .unwrap_or_default();
                for (id, parent, boundary) in rows {
                    let Ok(b) = serde_json::from_str::<Value>(&boundary) else { continue };
                    let Some(mid) = b.get("messageID").and_then(Value::as_str) else { continue };
                    let seq: Option<i64> = c
                        .query_row("SELECT seq FROM session_message WHERE session_id=?1 AND id=?2", [&parent, mid], |r| r.get(0))
                        .ok();
                    let Some(seq) = seq else { continue };
                    let cut = if b.get("type").and_then(Value::as_str) == Some("before") {
                        c.query_row("SELECT MAX(seq) FROM session_message WHERE session_id=?1 AND seq < ?2", rusqlite::params![parent, seq], |r| r.get::<_, Option<i64>>(0))
                            .ok()
                            .flatten()
                            .unwrap_or(-1)
                    } else {
                        seq
                    };
                    cutoff.insert(id, cut);
                }
            }
        }
        let has_seq = columns(&c, "session_message").contains("seq");
        let sql = if has_seq {
            "SELECT id, session_id, type, data, time_created, seq FROM session_message WHERE type IN ('assistant','user','compaction')"
        } else {
            "SELECT id, session_id, type, data, time_created, 0 FROM session_message WHERE type IN ('assistant','user','compaction')"
        };
        let mut st = c.prepare(sql).map_err(|e| e.to_string())?;
        let rows = st
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, Option<i64>>(4)?.unwrap_or(0),
                    r.get::<_, Option<i64>>(5)?.unwrap_or(0),
                ))
            })
            .map_err(|e| e.to_string())?;
        for (id, sid, ty, data, ts, seq) in rows.flatten() {
            if cutoff.get(&sid).is_some_and(|&cut| seq <= cut) {
                continue;
            }
            if ty == "user" {
                prompts.push((id, ts, sid));
                continue;
            }
            let Ok(d) = serde_json::from_str::<Value>(&data) else { continue };
            if let Some(mut m) = parse_message(&id, &sid, ts, &d) {
                m.session = sid;
                msgs.push(m);
            }
        }
    }
    add_residuals(&c, msgs, start);
    Ok(())
}

/// Per-session usage recorded in the session totals but in no counted row (title generation,
/// failed steps, reverted responses), emitted as one entry per session with the session's model.
fn add_residuals(c: &Connection, msgs: &mut Vec<Msg>, start: usize) {
    const TOKENS: [&str; 5] = ["tokens_input", "tokens_output", "tokens_reasoning", "tokens_cache_read", "tokens_cache_write"];
    // Session id -> (input, raw output, reasoning, cache read, cache write, cost, last ts, model, provider).
    #[derive(Default)]
    struct Acc {
        tok: [u64; 5],
        cost: f64,
        ts: i64,
        model: String,
        provider: String,
    }
    let mut acc: HashMap<String, Acc> = HashMap::new();
    for m in &msgs[start..] {
        let a = acc.entry(m.session.clone()).or_default();
        let u = &m.usage;
        for (k, v) in [u.input, u.output.saturating_sub(u.reasoning), u.reasoning, u.cache_read, u.cache_write].into_iter().enumerate() {
            a.tok[k] += v;
        }
        a.cost += m.cost;
        if m.ts >= a.ts {
            a.ts = m.ts;
            a.model = m.model.clone();
            a.provider = m.provider.clone();
        }
    }
    let mut done: HashSet<String> = HashSet::new();
    for t in ["session_v2", "session"] {
        if !table_exists(c, t) {
            continue;
        }
        let cols = columns(c, t);
        if !TOKENS.iter().all(|n| cols.contains(*n)) {
            continue;
        }
        let cost = if cols.contains("cost") { "cost" } else { "0.0" };
        let model = if cols.contains("model") { "model" } else { "NULL" };
        let updated = if cols.contains("time_updated") { "time_updated" } else { "0" };
        let sql = format!("SELECT id, {}, {cost}, {model}, {updated} FROM {t}", TOKENS.join(", "));
        let Ok(mut st) = c.prepare(&sql) else { continue };
        let rows = st.query_map([], |r| {
            let mut tok = [0u64; 5];
            for (k, v) in tok.iter_mut().enumerate() {
                *v = r.get::<_, Option<i64>>(k + 1)?.unwrap_or(0).max(0) as u64;
            }
            Ok((r.get::<_, String>(0)?, tok, r.get::<_, Option<f64>>(6)?.unwrap_or(0.0), r.get::<_, Option<String>>(7)?, r.get::<_, Option<i64>>(8)?.unwrap_or(0)))
        });
        let Ok(rows) = rows else { continue };
        for (sid, tok, total_cost, model_json, updated) in rows.flatten() {
            if !done.insert(sid.clone()) {
                continue;
            }
            let counted = acc.get(&sid);
            let base = counted.map(|a| a.tok).unwrap_or_default();
            let r: Vec<u64> = (0..5).map(|k| tok[k].saturating_sub(base[k])).collect();
            if r.iter().all(|&v| v == 0) {
                continue;
            }
            let (mut model, mut provider) = model_json
                .and_then(|j| serde_json::from_str::<Value>(&j).ok())
                .map(|v| {
                    let s = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or_default().to_string();
                    (s("id"), s("providerID"))
                })
                .unwrap_or_default();
            if model.is_empty() {
                if let Some(a) = counted {
                    (model, provider) = (a.model.clone(), a.provider.clone());
                }
            }
            if model.is_empty() {
                continue;
            }
            let ts = counted.map(|a| a.ts).filter(|&x| x > 0).unwrap_or(updated);
            let residual_cost = (total_cost - counted.map(|a| a.cost).unwrap_or(0.0)).max(0.0);
            msgs.push(Msg {
                id: format!("{sid}:session-residual"),
                session: sid,
                ts,
                model,
                provider,
                usage: Usage { input: r[0], output: r[1] + r[2], cache_read: r[3], cache_write: r[4], cache_write_1h: 0, reasoning: r[2] },
                cost: if residual_cost > 1e-9 { residual_cost } else { 0.0 },
            });
        }
    }
}

/// Backup copies of a database kept beside it (`opencode.db.bak`, `opencode.db.bak-<tag>`), newest first.
pub fn backup_paths(db: &Path) -> Vec<PathBuf> {
    let (Some(dir), Some(name)) = (db.parent(), db.file_name().map(|n| n.to_string_lossy().to_lowercase())) else { return vec![] };
    let Ok(entries) = std::fs::read_dir(dir) else { return vec![] };
    let mut found: Vec<(i64, PathBuf)> = entries
        .flatten()
        .filter_map(|e| {
            let n = e.file_name().to_string_lossy().to_lowercase();
            let rest = n.strip_prefix(&name)?.strip_prefix('.')?;
            let side = ["-wal", "-shm", "-journal"].iter().any(|s| n.ends_with(s));
            let meta = e.metadata().ok()?;
            (rest.starts_with("bak") && !side && meta.is_file()).then(|| (crate::scan::mtime_ns(&meta), e.path()))
        })
        .collect();
    found.sort_by(|a, b| b.0.cmp(&a.0));
    found.into_iter().map(|(_, p)| p).collect()
}

/// Reads a live database and the sessions that exist only in its backup copies. Each session is
/// taken from one store: the live database, otherwise the newest backup that holds it.
pub fn read_store(db: &Path, col: &mut Collected) -> Result<(), String> {
    read_db(db, col)?;
    let mut claimed = col.sessions.clone();
    for bak in backup_paths(db) {
        let mut b = Collected::default();
        if read_db(&bak, &mut b).is_err() {
            continue;
        }
        col.msgs.extend(b.msgs.into_iter().filter(|m| !claimed.contains(&m.session)));
        col.prompts.extend(b.prompts.into_iter().filter(|p| !claimed.contains(&p.2)));
        for (k, v) in b.session_dir {
            col.session_dir.entry(k).or_insert(v);
        }
        claimed.extend(b.sessions.iter().cloned());
        col.sessions.extend(b.sessions);
    }
    Ok(())
}

/// Reads the legacy JSON storage (`storage/message/**/*.json`) beside the database, skipping known ids.
fn read_legacy(dir: &Path, col: &mut Collected) {
    let legacy = dir.join("storage").join("message");
    if !legacy.is_dir() {
        return;
    }
    let Collected { msgs, prompts, .. } = col;
    let mut files = Vec::new();
    crate::scan::walk(&legacy, &mut |p| {
        if p.extension().is_some_and(|e| e == "json") {
            files.push(p.to_path_buf());
        }
    });
    let known: HashSet<String> = msgs.iter().map(|m| m.id.clone()).collect();
    for f in files {
        let id = f.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
        if known.contains(&id) {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&f) else { continue };
        let Ok(d) = serde_json::from_str::<Value>(&text) else { continue };
        let sid = d.get("sessionID").and_then(Value::as_str).unwrap_or("unknown").to_string();
        if d.get("role").and_then(Value::as_str) == Some("user") {
            let t = d.pointer("/time/created").and_then(Value::as_i64).unwrap_or(0);
            prompts.push((id, t, sid));
        } else if let Some(m) = parse_message(&id, &sid, 0, &d) {
            msgs.push(m);
        }
    }
}

/// Adds collected responses that `keep` accepts, and every prompt not seen before, to `out`.
/// Responses without a session directory are labelled with `fallback_project`.
pub fn emit(col: Collected, out: &mut HarnessData, seen: &mut HashSet<String>, fallback_project: &str, keep: impl Fn(&Msg) -> bool) {
    let Collected { msgs, prompts, session_dir, .. } = col;
    for m in msgs {
        if !keep(&m) || !seen.insert(m.id.clone()) {
            continue;
        }
        let project = session_dir.get(&m.session).cloned().unwrap_or_else(|| fallback_project.into());
        out.entries.push(Entry {
            ts: m.ts,
            model: m.model,
            provider: (!m.provider.is_empty()).then_some(m.provider),
            session: m.session,
            project,
            usage: m.usage,
            stored_cost: (m.cost > 0.0).then_some(m.cost),
        });
    }
    for (id, ts, sid) in prompts {
        if seen.insert(format!("prompt:{id}")) {
            out.prompts.push(Prompt { ts, session: sid });
        }
    }
}

pub fn scan_dir(dir: &Path, out: &mut HarnessData, seen: &mut HashSet<String>) -> Result<(), String> {
    let mut col = Collected::default();
    if let Some(db) = db_path(dir) {
        read_store(&db, &mut col)?;
    }
    read_legacy(dir, &mut col);
    emit(col, out, seen, "OpenCode", |_| true);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store(path: &Path, sessions: &[(&str, [i64; 5], f64)], rows: &[(&str, &str, &str, &str)]) {
        let _ = std::fs::remove_file(path);
        let c = Connection::open(path).unwrap();
        c.execute_batch(
            "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT NOT NULL, model TEXT, cost REAL NOT NULL DEFAULT 0,
               tokens_input INTEGER NOT NULL DEFAULT 0, tokens_output INTEGER NOT NULL DEFAULT 0, tokens_reasoning INTEGER NOT NULL DEFAULT 0,
               tokens_cache_read INTEGER NOT NULL DEFAULT 0, tokens_cache_write INTEGER NOT NULL DEFAULT 0, time_updated INTEGER NOT NULL DEFAULT 0);
             CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL,
               seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);",
        )
        .unwrap();
        for (id, t, cost) in sessions {
            c.execute(
                "INSERT INTO session_v2 VALUES (?1, 'D:/p', '{\"id\":\"m-title\",\"providerID\":\"prov\"}', ?2, ?3, ?4, ?5, ?6, ?7, 99)",
                rusqlite::params![id, cost, t[0], t[1], t[2], t[3], t[4]],
            )
            .unwrap();
        }
        for (seq, (id, sid, ty, data)) in rows.iter().enumerate() {
            c.execute("INSERT INTO session_message VALUES (?1, ?2, ?3, ?4, 0, 0, ?5)", rusqlite::params![id, sid, ty, seq as i64, data]).unwrap();
        }
    }

    const STEP: &str = r#"{"time":{"created":10},"model":{"id":"m","providerID":"prov"},"tokens":{"input":100,"output":10,"reasoning":5,"cache":{"read":1000,"write":0}},"cost":0.5}"#;
    const COMPACT: &str = r#"{"time":{"created":20},"model":{"id":"m","providerID":"prov"},"tokens":{"input":7,"output":3,"reasoning":0,"cache":{"read":50,"write":0}},"cost":0}"#;

    #[test]
    fn counts_compaction_rows_session_residuals_and_backup_only_sessions() {
        let dir = std::env::temp_dir().join(format!("tokenstats-opencode-residual-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let live = dir.join("opencode.db");
        // s1 totals: one step + one compaction + 20 input / 4 output / 1 reasoning of title usage.
        store(&live, &[("s1", [127, 17, 6, 1050, 0], 0.75), ("s2", [100, 10, 5, 1000, 0], 0.5)], &[
            ("a1", "s1", "assistant", STEP),
            ("c1", "s1", "compaction", COMPACT),
            ("a2", "s2", "assistant", STEP),
        ]);
        // The backup still holds s1 (older) and s3, which was deleted from the live database.
        store(&dir.join("opencode.db.bak-x"), &[("s1", [100, 10, 5, 1000, 0], 0.5), ("s3", [100, 10, 5, 1000, 0], 0.5)], &[
            ("a1", "s1", "assistant", STEP),
            ("old", "s1", "assistant", STEP),
            ("a3", "s3", "assistant", STEP),
        ]);
        let mut col = Collected::default();
        read_store(&live, &mut col).unwrap();
        let ids: HashSet<&str> = col.msgs.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, HashSet::from(["a1", "c1", "a2", "a3", "s1:session-residual"]));
        let r = col.msgs.iter().find(|m| m.id == "s1:session-residual").unwrap();
        assert_eq!((r.usage.input, r.usage.output, r.usage.reasoning, r.usage.cache_read), (20, 5, 1, 0));
        assert_eq!((r.model.as_str(), r.provider.as_str(), r.ts), ("m-title", "prov", 20));
        assert!((r.cost - 0.25).abs() < 1e-9);
        let total: u64 = col.msgs.iter().map(|m| m.usage.total()).sum();
        assert_eq!(total, 127 + 17 + 6 + 1050 + 2 * (100 + 15 + 1000));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
