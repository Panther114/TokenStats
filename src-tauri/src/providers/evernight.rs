use crate::model::{parse_ts, Entry, HarnessData, Usage};
use serde::Deserialize;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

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

pub fn default_roots() -> Vec<PathBuf> {
    if let Some(root) = std::env::var_os("EVERNIGHT_USAGE_DIR") {
        return vec![root.into()];
    }
    std::env::var_os("LOCALAPPDATA")
        .map(|root| PathBuf::from(root).join("Evernight").join("usage-exports"))
        .into_iter()
        .collect()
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

pub fn scan(roots: &[PathBuf], data: &mut HarnessData) {
    let mut scan_file = |path: &Path| {
        if path.extension().and_then(|ext| ext.to_str()) != Some("jsonl") {
            return;
        }
        data.files += 1;
        let result = File::open(path)
            .map_err(|err| err.to_string())
            .and_then(|file| read_export(BufReader::new(file), data));
        if let Err(err) = result {
            data.errors.push(format!("{}: {err}", path.display()));
        }
    };
    for root in roots {
        if root.is_file() {
            scan_file(root);
        } else {
            crate::scan::walk(root, &mut scan_file);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
