//! 导入过程留证的保留策略：按天清理 .llm-wiki/ingest-logs 与 ingest-diagnostics。
//!
//! 这两处只用于事后导出和人工排查，不参与写入、合并、审阅或检索判定，
//! 因此可以安全按时间淘汰。清理永不触碰 wiki 页面、运行记录和审阅状态。
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};
use walkdir::WalkDir;

/// 默认只留一天：留证只服务“刚刚出问题”的排查，过期即清。
const DEFAULT_RETENTION_DAYS: u32 = 1;
const MAX_RETENTION_DAYS: u32 = 365;
const PRUNE_INTERVAL_SECS: u64 = 24 * 60 * 60;
const LOGS_DIR: &str = "ingest-logs";
const DIAGNOSTICS_DIR: &str = "ingest-diagnostics";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct IngestRetentionSettings {
    pub enabled: bool,
    pub retention_days: u32,
    /// 上次真正执行清理的时间（epoch ms）。节流状态跟着配置一起持久化，
    /// 重启应用不会绕过一天的间隔。
    pub last_pruned_at: i64,
}

impl Default for IngestRetentionSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            retention_days: DEFAULT_RETENTION_DAYS,
            last_pruned_at: 0,
        }
    }
}

impl IngestRetentionSettings {
    fn normalized(mut self) -> Self {
        self.retention_days = self.retention_days.clamp(1, MAX_RETENTION_DAYS);
        self
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IngestArtifactStats {
    pub log_files: usize,
    pub log_bytes: u64,
    pub diagnostic_runs: usize,
    pub diagnostic_bytes: u64,
    /// 超过当前保留期的部分，供设置页展示“可释放”。
    pub expired_files: usize,
    pub expired_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PruneResult {
    pub skipped: bool,
    pub removed_files: usize,
    pub removed_directories: usize,
    pub freed_bytes: u64,
}

/// 参数始终是项目的 `.llm-wiki` 目录本身；配置文件直接放在它下面。
fn settings_path(metadata_dir: &Path) -> PathBuf {
    metadata_dir.join("artifact-retention.json")
}

fn validate_optional_regular_file(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => {
            Err(format!("{} 不是普通文件", path.display()))
        }
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

fn read_settings(root: &Path) -> IngestRetentionSettings {
    let path = settings_path(root);
    if validate_optional_regular_file(&path).is_err() {
        return IngestRetentionSettings::default();
    }
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<IngestRetentionSettings>(&raw).ok())
        .unwrap_or_default()
        .normalized()
}

fn write_settings(root: &Path, settings: &IngestRetentionSettings) -> Result<(), String> {
    let path = settings_path(root);
    validate_optional_regular_file(&path)?;
    let raw = serde_json::to_string_pretty(settings).map_err(|error| error.to_string())?;
    fs::write(path, raw).map_err(|error| error.to_string())
}

/// 只接受真实存在、且不是符号链接的 .llm-wiki 目录，避免清理越界。
fn checked_metadata_dir(project_path: &str) -> Result<PathBuf, String> {
    let root = Path::new(project_path)
        .canonicalize()
        .map_err(|error| error.to_string())?;
    let metadata_dir = root.join(".llm-wiki");
    let metadata = fs::symlink_metadata(&metadata_dir).map_err(|error| error.to_string())?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err("项目缺少可用的 .llm-wiki 目录".to_string());
    }
    Ok(metadata_dir)
}

/// 启动清理不该因为项目还没建好元数据目录就报错；没有目录就没有留证可清。
fn optional_metadata_dir(project_path: &str) -> Option<PathBuf> {
    checked_metadata_dir(project_path).ok()
}

fn artifact_dir(metadata_dir: &Path, name: &str) -> Option<PathBuf> {
    // 与 canonical 后的父目录比较，避免 /var 与 /private/var 这类软链前缀造成误判。
    let canonical_metadata = metadata_dir.canonicalize().ok()?;
    let directory = canonical_metadata.join(name);
    let metadata = fs::symlink_metadata(&directory).ok()?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return None;
    }
    let canonical = directory.canonicalize().ok()?;
    // 目录本身必须是 .llm-wiki 的直接子目录，避免被软链引到别处。
    (canonical.parent() == Some(canonical_metadata.as_path())).then_some(canonical)
}

fn modified_at(path: &Path) -> SystemTime {
    fs::metadata(path)
        .and_then(|metadata| metadata.modified())
        .unwrap_or(SystemTime::UNIX_EPOCH)
}

/// 目录内最新的文件修改时间；有任何一个子文件仍新，整轮诊断都保留。
/// 只看文件：目录自身的 mtime 只反映增删条目，空目录按目录时间兜底。
fn newest_mtime(directory: &Path) -> SystemTime {
    let mut newest: Option<SystemTime> = None;
    for entry in WalkDir::new(directory).follow_links(false).into_iter().flatten() {
        let Ok(metadata) = entry.metadata() else { continue };
        if !metadata.is_file() {
            continue;
        }
        let modified = metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        newest = Some(newest.map_or(modified, |current| current.max(modified)));
    }
    newest.unwrap_or_else(|| modified_at(directory))
}

fn directory_bytes(directory: &Path) -> u64 {
    WalkDir::new(directory)
        .follow_links(false)
        .into_iter()
        .flatten()
        .filter_map(|entry| entry.metadata().ok())
        .filter(|metadata| metadata.is_file())
        .map(|metadata| metadata.len())
        .sum()
}

struct Scan {
    log_files: Vec<(PathBuf, u64, SystemTime)>,
    diagnostic_runs: Vec<(PathBuf, u64, SystemTime)>,
}

fn scan(metadata_dir: &Path) -> Scan {
    let mut log_files = Vec::new();
    if let Some(directory) = artifact_dir(metadata_dir, LOGS_DIR) {
        for entry in fs::read_dir(&directory).into_iter().flatten().flatten() {
            let Ok(file_type) = entry.file_type() else { continue };
            if !file_type.is_file() || file_type.is_symlink() {
                continue;
            }
            if entry.path().extension().and_then(|value| value.to_str()) != Some("jsonl") {
                continue;
            }
            let Ok(metadata) = entry.metadata() else { continue };
            log_files.push((entry.path(), metadata.len(), modified_at(&entry.path())));
        }
    }

    let mut diagnostic_runs = Vec::new();
    if let Some(directory) = artifact_dir(metadata_dir, DIAGNOSTICS_DIR) {
        for entry in fs::read_dir(&directory).into_iter().flatten().flatten() {
            let Ok(file_type) = entry.file_type() else { continue };
            if !file_type.is_dir() || file_type.is_symlink() {
                continue;
            }
            let path = entry.path();
            let newest = newest_mtime(&path);
            diagnostic_runs.push((path.clone(), directory_bytes(&path), newest));
        }
    }
    Scan { log_files, diagnostic_runs }
}

fn cutoff(retention_days: u32) -> SystemTime {
    SystemTime::now()
        .checked_sub(Duration::from_secs(u64::from(retention_days) * 86_400))
        .unwrap_or(SystemTime::UNIX_EPOCH)
}

fn stats_from(scan: &Scan, retention_days: u32) -> IngestArtifactStats {
    let limit = cutoff(retention_days);
    let expired_logs = scan
        .log_files
        .iter()
        .filter(|(_, _, modified)| *modified < limit)
        .count();
    let expired_log_bytes = scan
        .log_files
        .iter()
        .filter(|(_, _, modified)| *modified < limit)
        .map(|(_, bytes, _)| *bytes)
        .sum::<u64>();
    let expired_runs = scan
        .diagnostic_runs
        .iter()
        .filter(|(_, _, modified)| *modified < limit)
        .collect::<Vec<_>>();
    IngestArtifactStats {
        log_files: scan.log_files.len(),
        log_bytes: scan.log_files.iter().map(|(_, bytes, _)| *bytes).sum(),
        diagnostic_runs: scan.diagnostic_runs.len(),
        diagnostic_bytes: scan.diagnostic_runs.iter().map(|(_, bytes, _)| *bytes).sum(),
        expired_files: expired_logs + expired_runs.len(),
        expired_bytes: expired_log_bytes + expired_runs.iter().map(|(_, bytes, _)| *bytes).sum::<u64>(),
    }
}

fn prune_inner(project_path: &str, force: bool) -> Result<PruneResult, String> {
    // 项目尚未建立 .llm-wiki 时没有留证可清；自动清理不该因此报错刷日志。
    let Some(metadata_dir) = optional_metadata_dir(project_path) else {
        return Ok(PruneResult {
            skipped: true,
            removed_files: 0,
            removed_directories: 0,
            freed_bytes: 0,
        });
    };
    let mut settings = read_settings(&metadata_dir);
    let now_millis = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or(0);
    // 一天最多真正扫一次；UI 的“立即清理”显式跳过这层节流。
    let due = force
        || settings.last_pruned_at == 0
        || now_millis - settings.last_pruned_at >= (PRUNE_INTERVAL_SECS as i64) * 1000;
    if !settings.enabled || !due {
        return Ok(PruneResult {
            skipped: true,
            removed_files: 0,
            removed_directories: 0,
            freed_bytes: 0,
        });
    }

    let scan = scan(&metadata_dir);
    let limit = cutoff(settings.retention_days);
    let mut removed_files = 0;
    let mut removed_directories = 0;
    let mut freed_bytes = 0;
    for (path, bytes, modified) in &scan.log_files {
        if *modified < limit && fs::remove_file(path).is_ok() {
            removed_files += 1;
            freed_bytes += bytes;
        }
    }
    for (path, bytes, modified) in &scan.diagnostic_runs {
        if *modified < limit && fs::remove_dir_all(path).is_ok() {
            removed_directories += 1;
            freed_bytes += bytes;
        }
    }

    // 无记录可删也刷新时间戳，避免每分钟重复全量扫描。
    settings.last_pruned_at = now_millis;
    write_settings(&metadata_dir, &settings)?;
    Ok(PruneResult {
        skipped: false,
        removed_files,
        removed_directories,
        freed_bytes,
    })
}

#[tauri::command]
pub async fn get_ingest_retention_settings(
    project_path: String,
) -> Result<IngestRetentionSettings, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let metadata_dir = checked_metadata_dir(&project_path)?;
        Ok(read_settings(&metadata_dir))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn set_ingest_retention_settings(
    project_path: String,
    settings: IngestRetentionSettings,
) -> Result<IngestRetentionSettings, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let metadata_dir = checked_metadata_dir(&project_path)?;
        let mut settings = settings.normalized();
        // 保留上次清理时间，保存配置不应该重置一天的节流。
        settings.last_pruned_at = read_settings(&metadata_dir).last_pruned_at;
        write_settings(&metadata_dir, &settings)?;
        Ok(settings)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn ingest_retention_stats(project_path: String) -> Result<IngestArtifactStats, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let metadata_dir = checked_metadata_dir(&project_path)?;
        let settings = read_settings(&metadata_dir);
        Ok(stats_from(&scan(&metadata_dir), settings.retention_days))
    })
    .await
    .map_err(|error| error.to_string())?
}

/// 应用启动与定时调用都会走这里：一天内重复调用只返回 skipped，
/// 不会真的遍历目录。`force` 只由设置页的“立即清理”传入。
#[tauri::command]
pub async fn prune_ingest_artifacts(
    project_path: String,
    force: Option<bool>,
) -> Result<PruneResult, String> {
    tauri::async_runtime::spawn_blocking(move || prune_inner(&project_path, force.unwrap_or(false)))
        .await
        .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    fn temp(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("llm-wiki-retention-{name}-{}", Uuid::new_v4()))
    }

    fn aged_file(path: &Path, days: u64) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, "x".repeat(100)).unwrap();
        let stamp = SystemTime::now() - Duration::from_secs(days * 86_400);
        fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(stamp)
            .unwrap();
    }

    /// 过期项被删除，保留期内和刚写入的现场不动。
    /// 保留期显式写成 7 天，避免跟默认值（1 天）耦合。
    #[test]
    fn prunes_only_entries_older_than_retention() {
        let root = temp("scope");
        fs::create_dir_all(root.join(".llm-wiki")).unwrap();
        write_settings(
            &root.join(".llm-wiki"),
            &IngestRetentionSettings { enabled: true, retention_days: 7, last_pruned_at: 0 },
        )
        .unwrap();
        aged_file(&root.join(".llm-wiki/ingest-logs/old.jsonl"), 10);
        aged_file(&root.join(".llm-wiki/ingest-logs/fresh.jsonl"), 1);
        aged_file(&root.join(".llm-wiki/ingest-diagnostics/old/manifest.json"), 10);
        aged_file(&root.join(".llm-wiki/ingest-diagnostics/fresh/manifest.json"), 1);

        let result = prune_inner(root.to_string_lossy().as_ref(), true).unwrap();
        assert!(!result.skipped);
        assert_eq!(result.removed_files, 1);
        assert_eq!(result.removed_directories, 1);
        assert!(result.freed_bytes > 0);
        assert!(!root.join(".llm-wiki/ingest-logs/old.jsonl").exists());
        assert!(root.join(".llm-wiki/ingest-logs/fresh.jsonl").exists());
        assert!(!root.join(".llm-wiki/ingest-diagnostics/old").exists());
        assert!(root.join(".llm-wiki/ingest-diagnostics/fresh").exists());
        let _ = fs::remove_dir_all(root);
    }

    /// 诊断目录里只要还有一个新文件，整轮保留，避免删掉正在写入的现场。
    #[test]
    fn keeps_diagnostic_run_touched_recently() {
        let root = temp("partial");
        fs::create_dir_all(root.join(".llm-wiki")).unwrap();
        aged_file(&root.join(".llm-wiki/ingest-diagnostics/run/manifest.json"), 10);
        aged_file(&root.join(".llm-wiki/ingest-diagnostics/run/call-0002.json"), 0);

        let result = prune_inner(root.to_string_lossy().as_ref(), true).unwrap();
        assert_eq!(result.removed_directories, 0);
        assert!(root.join(".llm-wiki/ingest-diagnostics/run/manifest.json").exists());
        let _ = fs::remove_dir_all(root);
    }

    /// 一天内重复调用直接跳过；关闭开关后即使 force 也不删除。
    #[test]
    fn throttles_daily_and_respects_disable() {
        let root = temp("throttle");
        fs::create_dir_all(root.join(".llm-wiki")).unwrap();
        aged_file(&root.join(".llm-wiki/ingest-logs/old.jsonl"), 10);

        let first = prune_inner(root.to_string_lossy().as_ref(), false).unwrap();
        assert!(!first.skipped);
        assert_eq!(first.removed_files, 1);

        aged_file(&root.join(".llm-wiki/ingest-logs/again.jsonl"), 10);
        let second = prune_inner(root.to_string_lossy().as_ref(), false).unwrap();
        assert!(second.skipped);
        assert!(root.join(".llm-wiki/ingest-logs/again.jsonl").exists());

        let metadata_dir = root.join(".llm-wiki");
        let mut settings = read_settings(&metadata_dir);
        settings.enabled = false;
        write_settings(&metadata_dir, &settings).unwrap();
        let third = prune_inner(root.to_string_lossy().as_ref(), true).unwrap();
        assert!(third.skipped);
        assert!(root.join(".llm-wiki/ingest-logs/again.jsonl").exists());
        let _ = fs::remove_dir_all(root);
    }

    /// 统计只数这两处留证，不把 wiki 页面算进去。
    #[test]
    fn stats_count_only_artifacts() {
        let root = temp("stats");
        fs::create_dir_all(root.join(".llm-wiki")).unwrap();
        aged_file(&root.join(".llm-wiki/ingest-logs/old.jsonl"), 10);
        aged_file(&root.join(".llm-wiki/ingest-diagnostics/run/call.json"), 2);
        fs::create_dir_all(root.join("wiki")).unwrap();
        fs::write(root.join("wiki/page.md"), "content").unwrap();

        let metadata_dir = root.join(".llm-wiki");
        // 明确用 7 天统计口径：10 天前的日志算过期，2 天前的诊断仍在保留期内。
        let stats = stats_from(&scan(&metadata_dir), 7);
        assert_eq!(stats.log_files, 1);
        assert_eq!(stats.diagnostic_runs, 1);
        assert_eq!(stats.expired_files, 1);
        assert!(stats.expired_bytes > 0);
        let _ = fs::remove_dir_all(root);
    }

    /// 拒绝被软链替换的目录，清理不得越出项目。
    #[test]
    fn refuses_symlinked_artifact_directory() {
        let root = temp("symlink");
        let outside = temp("symlink-outside");
        fs::create_dir_all(root.join(".llm-wiki")).unwrap();
        fs::create_dir_all(&outside).unwrap();
        aged_file(&outside.join("old.jsonl"), 10);
        std::os::unix::fs::symlink(&outside, root.join(".llm-wiki/ingest-logs")).unwrap();

        let result = prune_inner(root.to_string_lossy().as_ref(), true).unwrap();
        assert_eq!(result.removed_files, 0);
        assert!(outside.join("old.jsonl").exists());
        let _ = fs::remove_dir_all(root);
        let _ = fs::remove_dir_all(outside);
    }
}
