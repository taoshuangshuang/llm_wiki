//! 冲突源码取证：仅查询项目已经绑定的仓库，固定当前提交与文件版本。
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeEvidence {
    pub path: String,
    pub revision: String,
    pub start_line: usize,
    pub end_line: usize,
    pub text: String,
    pub via: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeEvidenceResult {
    pub repository: String,
    pub commit: String,
    pub branch: String,
    pub dirty: bool,
    pub config_revision: String,
    pub evidence: Vec<CodeEvidence>,
    pub notes: Vec<String>,
}

#[derive(Clone)]
struct Candidate {
    path: PathBuf,
    line: usize,
    end: usize,
    via: String,
    name: String,
}

/// 模型可选的定向读取请求；只读绑定仓库内的仓库相对路径。
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeReadRequest {
    pub path: String,
    pub offset: usize,
    pub limit: usize,
}

/// 按需追调用链，避免只对前三个种子自动展开。
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeTraceRequest {
    pub symbol: String,
    /// callers 或 callees。
    pub direction: String,
}

/// 取证能力开关与预算；缺省时保持原行为，便于旧调用方继续工作。
#[derive(Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CodeEvidenceOptions {
    /// 自然语言主张，交给 `codegraph context` 一次取得相关符号与调用关系。
    pub explore: Vec<String>,
    /// 文本检索模式；regex 为真时使用扩展正则。
    pub grep_patterns: Vec<String>,
    pub grep_regex: bool,
    /// 每轮每模式的最大命中行数。
    pub grep_limit: Option<usize>,
    /// 显式行区间续读，用于长符号截断后继续取证。
    pub reads: Vec<CodeReadRequest>,
    /// 按需展开调用链；direction 仅接受 callers/callees。
    pub traces: Vec<CodeTraceRequest>,
    pub max_snippets: Option<usize>,
    pub max_chars: Option<usize>,
    pub max_snippet_lines: Option<usize>,
    /// `codegraph context` 返回的符号数量上限。
    pub context_nodes: Option<usize>,
}

#[derive(Clone, Copy)]
struct Budget {
    snippets: usize,
    chars: usize,
    lines: usize,
}

impl Budget {
    fn from_options(options: &CodeEvidenceOptions) -> Self {
        Budget {
            snippets: options.max_snippets.unwrap_or(12).clamp(1, 64),
            chars: options.max_chars.unwrap_or(60_000).clamp(4_000, 400_000),
            lines: options.max_snippet_lines.unwrap_or(180).clamp(40, 1_200),
        }
    }
}

fn revision(bytes: &[u8]) -> String { format!("sha256:{:x}", Sha256::digest(bytes)) }

fn config_and_repository(project: &str, repository: &str) -> Result<(PathBuf, String), String> {
    let bytes = std::fs::read(Path::new(project).join("code-sources.json")).map_err(|e| e.to_string())?;
    let config: Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    let repository = std::fs::canonicalize(repository).map_err(|e| e.to_string())?;
    let bindings = config["moduleBindings"].as_object().ok_or("源码绑定配置无效")?;
    let authorized = bindings.values().filter_map(|binding| binding["repository"].as_str())
        .filter_map(|path| std::fs::canonicalize(path).ok()).any(|path| path == repository);
    if !authorized { return Err("仓库未包含在当前项目保存的源码绑定中".into()); }
    Ok((repository, revision(&bytes)))
}

/// 供 Agent 工具判断仓库是否仍在项目保存的源码绑定中；不读取源码。
pub fn repository_authorized(project: &str, repository: &str) -> bool {
    config_and_repository(project, repository).is_ok()
}

fn contained_path(repository: &Path, relative: &str) -> Result<PathBuf, String> {
    let path = Path::new(relative);
    if path.is_absolute() || relative.contains(['\\', '\0', ':'])
        || path.components().any(|part| !matches!(part, Component::Normal(_))) {
        return Err("源码路径无效".into());
    }
    let canonical = std::fs::canonicalize(repository.join(path)).map_err(|e| e.to_string())?;
    if !canonical.starts_with(repository) { return Err("源码路径超出绑定仓库".into()); }
    Ok(canonical)
}

/// 有界读取输出，超时或超量时由 kill_on_drop 终止子进程。
async fn output(command: &mut Command) -> Result<(i32, String), String> {
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
    if let Some(path) = super::cli_resolver::child_path_env().await { command.env("PATH", path); }
    let mut child = command.spawn().map_err(|e| e.to_string())?;
    let stdout = child.stdout.take().ok_or("无法读取取证命令输出")?;
    let mut bytes = Vec::new();
    tokio::time::timeout(Duration::from_secs(180), stdout.take(2_000_001).read_to_end(&mut bytes))
        .await.map_err(|_| "源码检索超时")?.map_err(|e| e.to_string())?;
    if bytes.len() > 2_000_000 { return Err("源码检索输出超出限制".into()); }
    let status = tokio::time::timeout(Duration::from_secs(5), child.wait())
        .await.map_err(|_| "源码检索结束超时")?.map_err(|e| e.to_string())?;
    Ok((status.code().unwrap_or(-1), String::from_utf8_lossy(&bytes).into_owned()))
}

async fn git(repository: &Path, args: &[&str]) -> Result<(i32, String), String> {
    let executable = super::cli_resolver::find_cli_command("git", &["git.exe"]).await?;
    output(Command::new(executable).current_dir(repository)
        .args(["--no-pager", "-c", "core.fsmonitor=false", "-c", "core.quotepath=false"]).args(args)).await
}

fn index_root(repository: &Path) -> Option<PathBuf> {
    repository.ancestors().find(|path| path.join(".codegraph/codegraph.db").is_file()).map(Path::to_path_buf)
}

fn source_file(repository: &Path, path: &Path) -> bool {
    !path.strip_prefix(repository).unwrap_or(path).components().filter_map(|part| part.as_os_str().to_str()).any(|part|
        part.starts_with('.') || matches!(part, "target" | "node_modules" | "dist" | "build"))
        && matches!(path.extension().and_then(|part| part.to_str()), Some("java" | "kt" | "ts" | "tsx" | "js" | "jsx" | "py" | "go" | "rs" | "xml" | "sql" | "yaml" | "yml" | "properties"))
}

fn graph_candidates(value: &Value, index: &Path, repository: &Path, via: &str) -> Vec<Candidate> {
    let nodes: Vec<&Value> = if let Some(items) = value.as_array() {
        items.iter().map(|item| &item["node"]).collect()
    } else {
        value["definitions"].as_array().into_iter().flatten()
            .flat_map(|definition| definition[via].as_array().into_iter().flatten()).collect()
    };
    nodes.into_iter().filter_map(|node| {
        let relative = node["filePath"].as_str()?;
        let file = std::fs::canonicalize(index.join(relative)).ok()?;
        if !file.starts_with(repository) || !file.is_file() || !source_file(repository, &file) { return None; }
        let kind = node["kind"].as_str().unwrap_or("");
        if !matches!(kind, "class" | "interface" | "method" | "function" | "file") { return None; }
        let line = node["startLine"].as_u64().unwrap_or(1) as usize;
        Some(Candidate { path: file, line, end: node["endLine"].as_u64().unwrap_or((line + 70) as u64) as usize,
            via: via.into(), name: node["name"].as_str().unwrap_or("").into() })
    }).collect()
}

async fn graph_json(executable: &Path, index: &Path, verb: &str, query: &str, file: Option<&str>) -> Result<Value, String> {
    let mut command = Command::new(executable);
    command.current_dir(index).arg(verb).arg(query).args(["--path"]).arg(index).args(["--json", "--limit", "24"]);
    if let Some(file) = file { command.args(["--file", file]); }
    let (success, text) = output(&mut command).await?;
    if success != 0 { return Err("CodeGraph 查询失败".into()); }
    serde_json::from_str(&text).map_err(|_| "CodeGraph 返回了无法解析的结果".into())
}

/// 自然语言主张一次取回相关符号、调用关系和源码块，替代逐个猜符号名。
async fn graph_context(executable: &Path, index: &Path, query: &str, nodes: usize) -> Result<Value, String> {
    let mut command = Command::new(executable);
    command.current_dir(index).arg("context").arg(query)
        .args(["--path"]).arg(index).args(["--format", "json", "--max-nodes", &nodes.to_string()]);
    let (success, text) = output(&mut command).await?;
    if success != 0 { return Err("CodeGraph 上下文查询失败".into()); }
    serde_json::from_str(&text).map_err(|_| "CodeGraph 返回了无法解析的上下文".into())
}

/// `context` 的 nodes 与 codeBlocks 共同定位行区间；codeBlocks 的源码由本机按行号重读校验。
fn context_candidates(value: &Value, index: &Path, repository: &Path) -> Vec<Candidate> {
    let mut candidates: Vec<Candidate> = value["nodes"].as_array().into_iter().flatten().filter_map(|node| {
        let relative = node["filePath"].as_str()?;
        let file = std::fs::canonicalize(index.join(relative)).ok()?;
        if !file.starts_with(repository) || !file.is_file() || !source_file(repository, &file) { return None; }
        let start = node["startLine"].as_u64().unwrap_or(1) as usize;
        let end = node["endLine"].as_u64().unwrap_or((start + 70) as u64) as usize;
        Some(Candidate { path: file, line: start, end, via: "context".into(), name: node["name"].as_str().unwrap_or("").into() })
    }).collect();
    // codeBlocks 可能覆盖 nodes 未列出的实现块，一并作为候选。
    for block in value["codeBlocks"].as_array().into_iter().flatten() {
        let Some(relative) = block["filePath"].as_str() else { continue };
        let Some(file) = std::fs::canonicalize(index.join(relative)).ok() else { continue };
        if !file.starts_with(repository) || !file.is_file() || !source_file(repository, &file) { continue; }
        let start = block["startLine"].as_u64().unwrap_or(1) as usize;
        let end = block["endLine"].as_u64().unwrap_or((start + 70) as u64) as usize;
        candidates.push(Candidate { path: file, line: start, end, via: "context".into(), name: String::new() });
    }
    candidates
}

fn read_slices(reads: &[CodeReadRequest], repository: &Path, budget: Budget, evidence: &mut Vec<CodeEvidence>, notes: &mut Vec<String>, chars: &mut usize) {
    for read in reads.iter().take(64) {
        if evidence.len() >= budget.snippets || *chars >= budget.chars {
            notes.push("已达到本次源码证据预算".into());
            break;
        }
        let path = match contained_path(repository, &read.path) {
            Ok(path) => path,
            Err(_) => { notes.push("续读路径无效，已跳过".into()); continue }
        };
        // 任意授权仓库内的源码文件都可按行区间读，避免模型知道路径却读不了；仍只读源码、受限大小。
        if !source_file(repository, &path) { notes.push("续读目标不是源码文件，已跳过".into()); continue }
        if std::fs::metadata(&path).map(|meta| meta.len() > 1_000_000).unwrap_or(true) {
            notes.push("部分候选文件不可读或超过 1 MB".into()); continue;
        }
        let Ok(bytes) = std::fs::read(&path) else { notes.push("部分候选文件不可读".into()); continue };
        let Ok(text) = std::str::from_utf8(&bytes) else { continue };
        let lines: Vec<&str> = text.lines().collect();
        if lines.is_empty() { continue }
        let start = read.offset.saturating_sub(1).min(lines.len() - 1);
        let limit = read.limit.clamp(1, budget.lines);
        let end = (start + limit).min(lines.len());
        let slice = lines[start..end].join("\n");
        let size = slice.chars().count();
        if size > 20_000 || *chars + size > budget.chars {
            notes.push("部分源码片段超出字符预算".into()); continue;
        }
        *chars += size;
        evidence.push(CodeEvidence { path: read.path.clone(), revision: revision(&bytes),
            start_line: start + 1, end_line: end, text: slice, via: "read".into() });
    }
}

fn snippets(candidates: Vec<Candidate>, repository: &Path, budget: Budget) -> (Vec<CodeEvidence>, Vec<String>) {
    let mut evidence = Vec::new();
    let mut notes = Vec::new();
    let mut consumed = BTreeSet::new();
    let mut chars = 0;
    for candidate in candidates {
        if evidence.len() >= budget.snippets || chars >= budget.chars { notes.push("已达到本次源码证据预算".into()); break; }
        if std::fs::metadata(&candidate.path).map(|meta| meta.len() > 1_000_000).unwrap_or(true) {
            notes.push("部分候选文件不可读或超过 1 MB".into()); continue;
        }
        let Ok(bytes) = std::fs::read(&candidate.path) else { notes.push("部分候选文件不可读".into()); continue };
        let Ok(text) = std::str::from_utf8(&bytes) else { continue };
        let lines: Vec<&str> = text.lines().collect();
        // 起点带上文，长度按预算；-9 保留定义前的注解和注释。
        let start = candidate.line.saturating_sub(9);
        let end = candidate.end.max(candidate.line + 35).min(start + budget.lines).min(lines.len());
        if start >= end { notes.push("索引行号与当前文件不一致".into()); continue; }
        if candidate.end > end { notes.push("较长符号仅提供部分行，结论需以展示片段为限".into()); }
        let slice = lines[start..end].join("\n");
        if !candidate.name.is_empty() && !slice.contains(&candidate.name) {
            notes.push("部分索引位置未在当前文件核实，已跳过".into()); continue;
        }
        let size = slice.chars().count();
        if size > 20_000 || chars + size > budget.chars { notes.push("部分源码片段超出字符预算".into()); continue; }
        let relative = candidate.path.strip_prefix(repository).unwrap().to_string_lossy().replace('\\', "/");
        if !consumed.insert((relative.clone(), start, end)) { continue; }
        chars += size;
        evidence.push(CodeEvidence { path: relative, revision: revision(&bytes), start_line: start + 1, end_line: end, text: slice, via: candidate.via });
    }
    notes.sort(); notes.dedup();
    (evidence, notes)
}

/// 取证只运行结构化参数的 CodeGraph/Git 读命令，不执行模型给出的命令。
#[tauri::command]
pub async fn collect_code_evidence(project_path: String, repository: String, queries: Vec<String>, paths: Vec<String>,
    timeout_ms: Option<u64>, options: Option<CodeEvidenceOptions>) -> Result<CodeEvidenceResult, String> {
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(180_000).clamp(1, 180_000));
    tokio::time::timeout(timeout, collect_inner(project_path, repository, queries, paths, options.unwrap_or_default()))
        .await.map_err(|_| "源码取证超时".to_string())?
}

async fn collect_inner(project_path: String, repository: String, queries: Vec<String>, paths: Vec<String>, options: CodeEvidenceOptions) -> Result<CodeEvidenceResult, String> {
    let (repository, config_revision) = config_and_repository(&project_path, &repository)?;
    let budget = Budget::from_options(&options);
    // 查询词可以是类名、方法名，也可以是配置键或注解；只挡控制字符和过长的词。
    if queries.len() > 6 || options.explore.len() > 4 || options.grep_patterns.len() > 6 || options.reads.len() > 64
        || options.traces.len() > 6
        || queries.iter().chain(options.grep_patterns.iter()).chain(options.explore.iter()).any(|query|
            query.trim().is_empty() || query.chars().count() > 200 || query.chars().any(|c| c.is_control())) {
        return Err("源码检索词需为有界的类名、方法名、配置键或自然语言主张".into());
    }
    if queries.is_empty() && options.explore.is_empty() && options.grep_patterns.is_empty() && options.reads.is_empty() && options.traces.is_empty() {
        return Err("源码检索词需为有界的类名、方法名、配置键或自然语言主张".into());
    }
    let preferred = paths.iter().map(|path| contained_path(&repository, path)).collect::<Result<Vec<_>, _>>()?;
    let (success, head) = git(&repository, &["rev-parse", "HEAD"]).await?;
    if success != 0 { return Err("无法读取仓库提交".into()); }
    let (_, branch) = git(&repository, &["symbolic-ref", "--short", "HEAD"]).await?;
    let mut candidates = Vec::new();
    let mut notes = Vec::new();
    if let Some(index) = index_root(&repository) {
        match super::cli_resolver::find_cli_command("codegraph", &["codegraph.cmd", "codegraph.exe"]).await {
            Ok(executable) => {
                // 自然语言主张优先进 `context`，一次返回相关符号、调用关系和源码块。
                for query in &options.explore {
                    match graph_context(&executable, &index, query, options.context_nodes.unwrap_or(8).clamp(1, 24)).await {
                        Ok(value) => candidates.extend(context_candidates(&value, &index, &repository)),
                        Err(error) => notes.push(error),
                    }
                }
                for query in &queries {
                    match graph_json(&executable, &index, "query", query, None).await {
                        Ok(value) => candidates.extend(graph_candidates(&value, &index, &repository, "codegraph")),
                        Err(error) => notes.push(error),
                    }
                }
                candidates.sort_by_key(|item| (
                    !preferred.is_empty() && !preferred.iter().any(|path| item.path.starts_with(path)),
                    !queries.iter().any(|query| query == &item.name),
                ));
                let mut seeds = BTreeSet::new();
                for definition in candidates.clone().into_iter().filter(|item| seeds.insert((item.path.clone(), item.name.clone()))).take(3) {
                    let file = definition.path.strip_prefix(&index).unwrap().to_string_lossy().replace('\\', "/");
                    for direction in ["callers", "callees"] {
                        match graph_json(&executable, &index, direction, &definition.name, Some(&file)).await {
                            Ok(value) => candidates.extend(graph_candidates(&value, &index, &repository, direction)),
                            Err(error) => notes.push(error),
                        }
                    }
                }
                // 模型显式请求的调用链优先于自动种子，允许追到更深层。
                for trace in &options.traces {
                    let direction = if trace.direction == "callers" { "callers" } else { "callees" };
                    let symbol = trace.symbol.trim();
                    if symbol.is_empty() { continue }
                    match graph_json(&executable, &index, direction, symbol, None).await {
                        Ok(value) => candidates.extend(graph_candidates(&value, &index, &repository, direction)),
                        Err(error) => notes.push(error),
                    }
                }
            }
            Err(_) => notes.push("CodeGraph 命令不可用，使用 Git 文本检索补查".into()),
        }
    } else { notes.push("仓库及父目录没有 CodeGraph 索引，使用 Git 文本检索".into()); }
    // 文本检索：显式模式优先，其次符号名；支持扩展正则和更多命中，覆盖配置键与注解。
    let patterns: Vec<String> = if options.grep_patterns.is_empty() { queries.clone() } else { options.grep_patterns.clone() };
    let hit_limit = options.grep_limit.unwrap_or(2).clamp(1, 8).to_string();
    let mut args = vec!["grep", "--untracked", "-n", "-I"];
    if !options.grep_regex { args.push("-F"); }
    args.extend(["-m", hit_limit.as_str()]);
    // 纯符号名用 -o 只留匹配词；显式模式需要整行上下文才能读条件分支。
    if options.grep_patterns.is_empty() { args.push("-o"); }
    for pattern in &patterns { args.extend(["-e", pattern.as_str()]); }
    args.push("--");
    let extensions = ["java", "kt", "ts", "tsx", "js", "jsx", "py", "go", "rs", "xml", "sql", "yaml", "yml", "properties"];
    let scopes: Vec<String> = preferred.iter().filter_map(|path| {
        path.strip_prefix(&repository).ok().map(|path| path.to_string_lossy().replace('\\', "/"))
    }).filter(|path| !path.is_empty()).collect();
    let mut fallback = Vec::new();
    for scoped in if scopes.is_empty() { vec![false] } else { vec![true, false] } {
        let pathspecs: Vec<String> = if scoped {
            scopes.iter().map(|path| format!(":(top,literal){path}")).collect()
        } else {
            extensions.iter().map(|ext| format!(":(top,glob)**/*.{ext}")).collect()
        };
        let mut search_args = args.clone();
        search_args.extend(pathspecs.iter().map(String::as_str));
        search_args.extend([":(exclude,glob)**/target/**", ":(exclude,glob)**/node_modules/**",
            ":(exclude,glob)**/dist/**", ":(exclude,glob)**/build/**"]);
        let matches = match git(&repository, &search_args).await {
            Ok((0 | 1, matches)) => matches,
            Ok(_) => { notes.push("Git 文本补查失败".into()); break; }
            Err(error) => { notes.push(format!("Git 文本补查：{error}")); break; }
        };
        for line in matches.lines() {
            let mut parts = line.splitn(3, ':');
            let (Some(path), Some(line)) = (parts.next(), parts.next().and_then(|part| part.parse::<usize>().ok())) else { continue };
            if let Ok(path) = contained_path(&repository, path).and_then(|path| if source_file(&repository, &path) { Ok(path) } else { Err("非源码文件".into()) }) {
                fallback.push(Candidate { path, line, end: line + 35, via: "git-grep".into(), name: String::new() });
                if fallback.len() >= 96 { break; }
            }
        }
        if !fallback.is_empty() || !candidates.is_empty() { break; }
    }
    fallback.sort_by_key(|item| (!preferred.is_empty() && !preferred.iter().any(|path| item.path.starts_with(path))) as u8);
    candidates.extend(fallback);
    candidates.sort_by_key(|item| !preferred.is_empty() && !preferred.iter().any(|path| item.path.starts_with(path)));
    let (mut evidence, snippet_notes) = snippets(candidates, &repository, budget);
    notes.extend(snippet_notes);
    // 模型显式请求的行区间在快照内续读，用于长符号截断或精确定位。
    let mut used = evidence.iter().map(|item| item.text.chars().count()).sum::<usize>();
    read_slices(&options.reads, &repository, budget, &mut evidence, &mut notes, &mut used);
    if evidence.len() > budget.snippets { evidence.truncate(budget.snippets); }
    let (success, after_head) = git(&repository, &["rev-parse", "HEAD"]).await?;
    if success != 0 || head != after_head { return Err("取证期间仓库提交已变化".into()); }
    let (success, after_status) = git(&repository, &["status", "--porcelain=v1", "--untracked-files=normal"]).await?;
    if success != 0 { return Err("取证后工作区状态无法核实".into()); }
    if !after_status.trim().is_empty() { notes.push("包含本机未提交内容，文件哈希固定本次实际实现".into()); }
    if config_and_repository(&project_path, repository.to_str().ok_or("仓库路径无效")?)?.1 != config_revision {
        return Err("取证期间源码绑定已变化".into());
    }
    notes.sort(); notes.dedup();
    Ok(CodeEvidenceResult { repository: repository.to_string_lossy().into_owned(), commit: head.trim().into(),
        branch: branch.trim().into(), dirty: !after_status.trim().is_empty(), config_revision, evidence, notes })
}

/// 模型核验完成后再次核对提交和实际消费的文件版本。
#[tauri::command]
pub async fn verify_code_evidence(project_path: String, repository: String, commit: String, config_revision: String, evidence: Vec<CodeEvidence>) -> Result<bool, String> {
    let (repository, current_config) = config_and_repository(&project_path, &repository)?;
    if config_revision != current_config || evidence.len() > 64 { return Ok(false); }
    let (success, head) = git(&repository, &["rev-parse", "HEAD"]).await?;
    if success != 0 || head.trim() != commit { return Ok(false); }
    for item in evidence {
        let path = contained_path(&repository, &item.path)?;
        if std::fs::metadata(&path).map(|meta| meta.len() > 1_000_000).unwrap_or(true) { return Ok(false); }
        if revision(&std::fs::read(path).map_err(|e| e.to_string())?) != item.revision { return Ok(false); }
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn fixture() -> (PathBuf, PathBuf) {
        let root = std::env::temp_dir().join(format!("code-evidence-{}", uuid::Uuid::new_v4()));
        let repository = root.join("repo");
        std::fs::create_dir_all(repository.join("src")).unwrap();
        std::fs::write(repository.join("src/Engine.java"), "class Engine {\n  boolean enabled() { return true; }\n}\n").unwrap();
        std::fs::write(root.join("code-sources.json"), json!({"version":1,"moduleBindings":{"query":{"repository":repository}}}).to_string()).unwrap();
        (root, repository)
    }

    #[tokio::test]
    async fn collection_reads_bound_repo_and_detects_changed_source() {
        let (root, repo) = fixture();
        assert_eq!(git(&repo, &["init", "-q"]).await.unwrap().0, 0);
        assert_eq!(git(&repo, &["add", "."]).await.unwrap().0, 0);
        assert_eq!(git(&repo, &["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture"]).await.unwrap().0, 0);
        let result = collect_code_evidence(root.to_string_lossy().into_owned(), repo.to_string_lossy().into_owned(),
            vec!["Engine".into()], vec!["src".into()], None, None).await.unwrap();
        assert!(!result.evidence.is_empty());
        assert_eq!(result.evidence[0].path, "src/Engine.java");
        assert!(result.evidence[0].text.contains("return true"));
        assert!(verify_code_evidence(root.to_string_lossy().into_owned(), repo.to_string_lossy().into_owned(),
            result.commit.clone(), result.config_revision.clone(), result.evidence.clone()).await.unwrap());
        std::fs::write(repo.join("src/Engine.java"), "class Engine {}").unwrap();
        assert!(!verify_code_evidence(root.to_string_lossy().into_owned(), repo.to_string_lossy().into_owned(),
            result.commit, result.config_revision, result.evidence).await.unwrap());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn long_symbols_keep_real_line_bounds_and_report_partial_evidence() {
        let (root, repo) = fixture();
        let file = repo.join("src/Engine.java");
        std::fs::write(&file, format!("class Engine {{\n{}\n}}", "  // 更多实现\n".repeat(250))).unwrap();
        let (evidence, notes) = snippets(vec![Candidate { path: file, line: 1, end: 253,
            via: "codegraph".into(), name: "Engine".into() }], &repo, Budget { snippets: 12, chars: 60_000, lines: 180 });
        assert_eq!(evidence.len(), 1);
        assert_eq!((evidence[0].start_line, evidence[0].end_line), (1, 180));
        assert_eq!(evidence[0].text.lines().count(), 180);
        assert!(notes.iter().any(|note| note.contains("部分行")));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn graph_candidates_exclude_other_repos_and_hidden_source_files() {
        let (root, repo) = fixture();
        let other = root.join("other");
        std::fs::create_dir_all(&other).unwrap();
        std::fs::write(other.join("Secret.java"), "class Secret {}").unwrap();
        std::fs::create_dir_all(repo.join(".hidden")).unwrap();
        std::fs::write(repo.join(".hidden/Secret.java"), "class Secret {}").unwrap();
        let result = graph_candidates(&json!([
            {"node":{"filePath":"repo/src/Engine.java","name":"Engine","kind":"class","startLine":1}},
            {"node":{"filePath":"other/Secret.java","name":"Secret","kind":"class","startLine":1}},
            {"node":{"filePath":"repo/.hidden/Secret.java","name":"Secret","kind":"class","startLine":1}}
        ]), &root, &std::fs::canonicalize(&repo).unwrap(), "codegraph");
        assert_eq!(result.len(), 1);
        assert!(contained_path(&repo, "../other/Secret.java").is_err());
        assert!(config_and_repository(root.to_str().unwrap(), other.to_str().unwrap()).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn read_slices_resume_long_symbols_without_repeating_content() {
        let (root, repo) = fixture();
        // 取证入口会先 canonicalize 仓库；单元测试同样用真实路径校验包含关系。
        let repo = std::fs::canonicalize(&repo).unwrap();
        let file = repo.join("src/Engine.java");
        std::fs::write(&file, format!("class Engine {{\n{}\n}}", "  // 更多实现\n".repeat(250))).unwrap();
        let mut evidence = Vec::new();
        let mut notes = Vec::new();
        let mut chars = 0;
        read_slices(&[
            CodeReadRequest { path: "src/Engine.java".into(), offset: 181, limit: 40 },
            CodeReadRequest { path: "src/Engine.java".into(), offset: 1, limit: 5 },
            CodeReadRequest { path: "../escape.java".into(), offset: 1, limit: 5 },
        ], &repo, Budget { snippets: 12, chars: 60_000, lines: 180 }, &mut evidence, &mut notes, &mut chars);
        // 越界路径被拒绝，其余按请求行区间读取。
        assert_eq!(evidence.len(), 2);
        assert_eq!((evidence[0].start_line, evidence[0].end_line), (181, 220));
        assert_eq!((evidence[1].start_line, evidence[1].end_line), (1, 5));
        assert!(evidence[0].text.contains("// 更多实现"));
        assert!(notes.iter().any(|note| note.contains("续读路径无效")));
        assert!(evidence.iter().all(|item| item.via == "read"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn options_allow_symbols_patterns_and_bounded_budgets() {
        let options = CodeEvidenceOptions {
            explore: vec!["子实体同名属性标签".into()],
            grep_patterns: vec!["tag.merge-mode".into(), "@Transactional".into()],
            grep_regex: true,
            grep_limit: Some(5),
            max_snippets: Some(999),
            max_chars: Some(1),
            max_snippet_lines: Some(5),
            ..Default::default()
        };
        // 预算参数被夹到安全范围，避免异常输入撑爆单次取证。
        assert_eq!(Budget::from_options(&options).snippets, 64);
        assert_eq!(Budget::from_options(&options).chars, 4_000);
        assert_eq!(Budget::from_options(&options).lines, 40);
        // 配置键、注解和自然语言主张都不再被字符集拒绝。
        for value in &options.grep_patterns { assert!(!value.chars().any(char::is_control)); }
    }

    #[tokio::test]
    async fn collection_accepts_traces_without_symbol_queries() {
        let (root, repo) = fixture();
        assert_eq!(git(&repo, &["init", "-q"]).await.unwrap().0, 0);
        assert_eq!(git(&repo, &["add", "."]).await.unwrap().0, 0);
        assert_eq!(git(&repo, &["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture"]).await.unwrap().0, 0);
        // 只有 traces 时也应允许取证；没有 CodeGraph 索引时退化为 Git 检索并记录备注。
        let result = collect_code_evidence(root.to_string_lossy().into_owned(), repo.to_string_lossy().into_owned(),
            Vec::new(), Vec::new(), None, Some(CodeEvidenceOptions {
                traces: vec![CodeTraceRequest { symbol: "Engine".into(), direction: "callers".into() }],
                ..Default::default()
            })).await.unwrap();
        assert!(result.notes.iter().any(|note| note.contains("CodeGraph")));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn collection_accepts_explore_patterns_and_reads() {
        let (root, repo) = fixture();
        assert_eq!(git(&repo, &["init", "-q"]).await.unwrap().0, 0);
        assert_eq!(git(&repo, &["add", "."]).await.unwrap().0, 0);
        assert_eq!(git(&repo, &["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture"]).await.unwrap().0, 0);
        let result = collect_code_evidence(root.to_string_lossy().into_owned(), repo.to_string_lossy().into_owned(),
            Vec::new(), Vec::new(), None, Some(CodeEvidenceOptions {
                explore: vec!["Engine 启用开关".into()],
                grep_patterns: vec!["return true".into()],
                grep_limit: Some(1),
                reads: vec![CodeReadRequest { path: "src/Engine.java".into(), offset: 2, limit: 1 }],
                ..Default::default()
            })).await.unwrap();
        // 无 CodeGraph 索引时退回 Git 文本检索；显式续读仍按行区间返回。
        assert!(result.evidence.iter().any(|item| item.via == "read" && item.start_line == 2));
        assert!(result.evidence.iter().any(|item| item.via == "git-grep"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    #[ignore = "显式设置本机仓库环境变量后执行只读 CodeGraph 验证"]
    async fn local_codegraph_smoke() {
        let project = std::env::var("LLM_WIKI_SOURCE_SMOKE_PROJECT").unwrap();
        let repository = std::env::var("LLM_WIKI_SOURCE_SMOKE_REPOSITORY").unwrap();
        let symbol = std::env::var("LLM_WIKI_SOURCE_SMOKE_SYMBOL").unwrap();
        let result = collect_code_evidence(project.clone(), repository.clone(), vec![symbol], vec![], None, None).await.unwrap();
        assert!(result.evidence.iter().any(|evidence| evidence.via == "codegraph"));
        assert!(verify_code_evidence(project, repository, result.commit.clone(), result.config_revision, result.evidence.clone()).await.unwrap());
        println!("CodeGraph 实仓取证通过，{} 个片段，commit {}", result.evidence.len(), result.commit);
    }
}
