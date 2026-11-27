use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use walkdir::WalkDir;

use super::search::{
    fetch_embedding_batch, fetch_embedding_with_retry, supports_embedding_batch,
    SearchEmbeddingConfig,
};
use super::vectorstore::{self, ChunkUpsertInput};

const DEFAULT_CHUNK_CHARS: usize = 1_000;
const DEFAULT_OVERLAP_CHARS: usize = 200;
const MIN_CHUNK_CHARS: usize = 64;
const MAX_CHUNK_CHARS: usize = 5_000;
// 桶达到目标后停止加入新小节；只有超过 5,000 字符才按结构进一步拆分。
const WIKI_BUCKET_MAX_CHARS: usize = 5_000;
const CHUNKER_VERSION: u32 = 5;
const MAX_PAGE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_PAGE_CHUNKS: usize = 512;
const EMBEDDING_BATCH_SIZE: usize = 64;
const PROVIDER_PHASE_TIMEOUT: Duration = Duration::from_secs(300);
const REVISION_DIR: &str = ".llm-wiki/embedding-revisions";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageEmbeddingResult {
    pub path: String,
    pub page_id: String,
    pub revision: String,
    pub chunks: usize,
    pub vectors_written: usize,
    pub status: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PageEmbeddingErrorKind {
    InvalidRequest,
    NotFound,
    Provider,
    Storage,
    Timeout,
}

#[derive(Debug, Clone)]
pub struct PageEmbeddingError {
    pub kind: PageEmbeddingErrorKind,
    pub message: String,
}

impl PageEmbeddingError {
    fn new(kind: PageEmbeddingErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct MarkdownChunk {
    text: String,
    heading_path: String,
}

pub async fn embed_wiki_page(
    project_path: &str,
    relative_path: &str,
    config: SearchEmbeddingConfig,
    force: bool,
) -> Result<PageEmbeddingResult, PageEmbeddingError> {
    if !config.enabled || config.model.trim().is_empty() {
        return Err(PageEmbeddingError::new(
            PageEmbeddingErrorKind::InvalidRequest,
            "Embedding is not enabled or no embedding model is configured",
        ));
    }

    let (page_path, normalized_path) = resolve_wiki_markdown_path(project_path, relative_path)?;
    let metadata = fs::metadata(&page_path).map_err(|err| {
        PageEmbeddingError::new(
            PageEmbeddingErrorKind::NotFound,
            format!("Failed to inspect wiki page: {err}"),
        )
    })?;
    if metadata.len() > MAX_PAGE_BYTES {
        return Err(PageEmbeddingError::new(
            PageEmbeddingErrorKind::InvalidRequest,
            format!(
                "Wiki page exceeds the {} MiB indexing limit",
                MAX_PAGE_BYTES / 1024 / 1024
            ),
        ));
    }
    let content = fs::read_to_string(&page_path).map_err(|err| {
        let kind = if err.kind() == std::io::ErrorKind::NotFound {
            PageEmbeddingErrorKind::NotFound
        } else {
            PageEmbeddingErrorKind::InvalidRequest
        };
        PageEmbeddingError::new(
            kind,
            format!("Failed to read wiki page as UTF-8 text: {err}"),
        )
    })?;

    let page_id = vector_page_id(&normalized_path).ok_or_else(|| {
        PageEmbeddingError::new(
            PageEmbeddingErrorKind::InvalidRequest,
            "Invalid wiki page name",
        )
    })?;
    vectorstore::validate_page_id_for_v2(&page_id)
        .map_err(|err| PageEmbeddingError::new(PageEmbeddingErrorKind::InvalidRequest, err))?;
    if !is_wiki_vector_page_id(&page_id) {
        return Err(PageEmbeddingError::new(
            PageEmbeddingErrorKind::InvalidRequest,
            "Wiki configuration, index, log, prompt, and media files are not vector-indexed",
        ));
    }
    let revision = format!("sha256:{:x}", Sha256::digest(content.as_bytes()));
    let fingerprint = embedding_fingerprint(&revision, &config);
    if !force {
        let existing_chunks =
            vectorstore::vector_page_revision_match(project_path, &page_id, &fingerprint)
                .await
                .map_err(|err| PageEmbeddingError::new(PageEmbeddingErrorKind::Storage, err))?;
        if let Some(existing_chunks) = existing_chunks {
            return Ok(PageEmbeddingResult {
                path: normalized_path,
                page_id,
                revision,
                chunks: existing_chunks,
                vectors_written: 0,
                status: "unchanged".to_string(),
            });
        }
    }

    let title = extract_title(&content, &page_id);
    let chunk_chars = config
        .max_chunk_chars
        .unwrap_or(DEFAULT_CHUNK_CHARS)
        .clamp(MIN_CHUNK_CHARS, MAX_CHUNK_CHARS);
    let overlap_chars = config
        .overlap_chunk_chars
        .unwrap_or(DEFAULT_OVERLAP_CHARS)
        .min(chunk_chars / 2);
    let chunks = chunk_markdown(&content, chunk_chars, overlap_chars);
    if chunks.is_empty() {
        return Err(PageEmbeddingError::new(
            PageEmbeddingErrorKind::InvalidRequest,
            "Wiki page has no indexable content",
        ));
    }
    if chunks.len() > MAX_PAGE_CHUNKS {
        return Err(PageEmbeddingError::new(
            PageEmbeddingErrorKind::InvalidRequest,
            format!(
                "Wiki page produces {} chunks, exceeding the {} chunk limit; increase maxChunkChars or split the page",
                chunks.len(), MAX_PAGE_CHUNKS
            ),
        ));
    }

    // Only provider work is cancellable. Once storage replacement starts, let
    // it complete so a timeout cannot remove the previous page index midway.
    let rows = tokio::time::timeout(
        PROVIDER_PHASE_TIMEOUT,
        prepare_embedding_rows(&title, &chunks, &content, &config),
    )
    .await
    .map_err(|_| {
        PageEmbeddingError::new(
            PageEmbeddingErrorKind::Timeout,
            format!(
                "Embedding provider timed out after {} seconds",
                PROVIDER_PHASE_TIMEOUT.as_secs()
            ),
        )
    })??;
    validate_embedding_rows(&rows)?;

    vectorstore::vector_upsert_chunks_with_revision(project_path, &page_id, rows, &fingerprint, &content)
        .await
        .map_err(|err| PageEmbeddingError::new(PageEmbeddingErrorKind::Storage, err))?;
    remove_legacy_vector_id_if_safe(project_path, &page_id).await;
    Ok(PageEmbeddingResult {
        path: normalized_path,
        page_id,
        revision,
        chunks: chunks.len(),
        vectors_written: chunks.len(),
        status: "indexed".to_string(),
    })
}

fn validate_embedding_rows(rows: &[ChunkUpsertInput]) -> Result<(), PageEmbeddingError> {
    let Some(expected) = rows.first().map(|row| row.embedding.len()) else {
        return Err(PageEmbeddingError::new(
            PageEmbeddingErrorKind::Provider,
            "Embedding provider returned no vectors",
        ));
    };
    if expected == 0 || rows.iter().any(|row| row.embedding.len() != expected) {
        return Err(PageEmbeddingError::new(
            PageEmbeddingErrorKind::Provider,
            "Embedding provider returned empty or inconsistent vector dimensions",
        ));
    }
    Ok(())
}

async fn prepare_embedding_rows(
    title: &str,
    chunks: &[MarkdownChunk],
    content: &str,
    config: &SearchEmbeddingConfig,
) -> Result<Vec<ChunkUpsertInput>, PageEmbeddingError> {
    // Build every vector before replacing the page in LanceDB. A provider
    // failure therefore leaves the previous, known-good page index intact.
    let mut rows = Vec::with_capacity(chunks.len());
    if supports_embedding_batch(&config) {
        for batch in chunks.chunks(EMBEDDING_BATCH_SIZE) {
            let texts = batch
                .iter()
                .map(|chunk| enrich_chunk(&title, chunk, content))
                .collect::<Vec<_>>();
            let embeddings = fetch_embedding_batch(&texts, &config)
                .await
                .map_err(|err| PageEmbeddingError::new(PageEmbeddingErrorKind::Provider, err))?;
            if embeddings.len() != batch.len() {
                return Err(PageEmbeddingError::new(
                    PageEmbeddingErrorKind::Provider,
                    "Embedding provider returned an incomplete batch",
                ));
            }
            for (chunk, embedding) in batch.iter().zip(embeddings) {
                rows.push(chunk_row(rows.len(), chunk, embedding));
            }
        }
    } else {
        for (index, chunk) in chunks.iter().enumerate() {
            let embedding_text = enrich_chunk(&title, chunk, content);
            let embedding = fetch_embedding_with_retry(&embedding_text, &config, 3)
                .await
                .map_err(|err| PageEmbeddingError::new(PageEmbeddingErrorKind::Provider, err))?;
            rows.push(chunk_row(index, chunk, embedding));
        }
    }
    Ok(rows)
}

fn chunk_row(index: usize, chunk: &MarkdownChunk, embedding: Vec<f32>) -> ChunkUpsertInput {
    ChunkUpsertInput {
        chunk_index: index as u32,
        chunk_text: chunk.text.clone(),
        heading_path: chunk.heading_path.clone(),
        embedding,
    }
}

fn embedding_fingerprint(revision: &str, config: &SearchEmbeddingConfig) -> String {
    let signature = serde_json::json!({
        "revision": revision,
        "chunkerVersion": CHUNKER_VERSION,
        "endpoint": config.endpoint.trim(),
        "model": config.model.trim(),
        "outputDimensionality": config.output_dimensionality,
        "extraHeaders": config.extra_headers,
        "maxChunkChars": config.max_chunk_chars.unwrap_or(DEFAULT_CHUNK_CHARS),
    });
    format!(
        "sha256:{:x}",
        Sha256::digest(signature.to_string().as_bytes())
    )
}

/// 设置页可以复用 HTTP/MCP 已提交的完整向量，避免两个入口交替重复计算。
pub(crate) fn matching_current_backend_revision(
    project_path: &str,
    page_id: &str,
    config: &SearchEmbeddingConfig,
    fingerprint: &str,
) -> Option<String> {
    let Ok((path, _)) = resolve_wiki_markdown_path(project_path, &format!("wiki/{page_id}.md")) else {
        return None;
    };
    let Ok(content) = fs::read_to_string(path) else { return None; };
    let revision = format!("sha256:{:x}", Sha256::digest(content.as_bytes()));
    (embedding_fingerprint(&revision, config) == fingerprint).then_some(revision)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WikiVectorPolicy {
    excluded_page_names: Vec<String>,
    excluded_directories: Vec<String>,
}

/// 与前端读取同一份保留名称清单，排除配置和结构文件，保留讲解配置的知识页。
pub(crate) fn is_wiki_vector_page_id(page_id: &str) -> bool {
    static POLICY: std::sync::OnceLock<WikiVectorPolicy> = std::sync::OnceLock::new();
    let policy = POLICY.get_or_init(|| {
        serde_json::from_str(include_str!("../../../src/lib/wiki-vector-policy.json"))
            .expect("Invalid bundled wiki vector policy")
    });
    let normalized = page_id.replace('\\', "/").to_lowercase();
    let parts: Vec<_> = normalized.split('/').collect();
    if parts.iter().any(|part| part.is_empty() || part.starts_with('.')) {
        return false;
    }
    let name = parts[parts.len() - 1];
    !policy.excluded_page_names.iter().any(|item| item == name)
        && !parts[..parts.len() - 1].iter()
            .any(|part| policy.excluded_directories.iter().any(|item| item == part))
}

fn vector_page_id(normalized_path: &str) -> Option<String> {
    let normalized = normalized_path.replace('\\', "/");
    let relative = normalized.strip_prefix("wiki/")?;
    if relative.len() < 3 || !relative[relative.len() - 3..].eq_ignore_ascii_case(".md") {
        return None;
    }
    let relative = relative[..relative.len() - 3].trim_matches('/').to_string();
    (!relative.is_empty()).then_some(relative)
}

async fn remove_legacy_vector_id_if_safe(project_path: &str, page_id: &str) {
    let Some(legacy_id) = page_id.rsplit('/').next().filter(|_| page_id.contains('/')) else {
        return;
    };
    let wiki_root = Path::new(project_path).join("wiki");
    let owners = WalkDir::new(&wiki_root)
        .follow_links(false)
        .into_iter()
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_file())
        .filter(|entry| {
            entry
                .path()
                .extension()
                .and_then(|value| value.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
                && entry
                    .path()
                    .file_stem()
                    .and_then(|value| value.to_str())
                    .is_some_and(|stem| stem.eq_ignore_ascii_case(legacy_id))
        })
        .take(2)
        .count();
    if owners != 1 {
        return;
    }
    if let Err(error) =
        vectorstore::vector_delete_page(project_path.to_string(), legacy_id.to_string()).await
    {
        eprintln!("[Embedding] failed to remove legacy vector id '{legacy_id}': {error}");
    }
}

fn revision_path(project_path: &str, page_id: &str) -> PathBuf {
    let key = format!("{:x}", Sha256::digest(page_id.as_bytes()));
    Path::new(project_path)
        .join(REVISION_DIR)
        .join(format!("{key}.revision"))
}

pub(crate) fn load_revision(project_path: &str, page_id: &str) -> Option<String> {
    fs::read_to_string(revision_path(project_path, page_id))
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

pub(crate) fn save_revision(
    project_path: &str,
    page_id: &str,
    revision: &str,
) -> Result<(), String> {
    let path = revision_path(project_path, page_id);
    let parent = path
        .parent()
        .ok_or_else(|| "Invalid embedding revision path".to_string())?;
    fs::create_dir_all(parent)
        .map_err(|err| format!("Failed to create revision directory: {err}"))?;
    let temp = path.with_extension(format!("tmp-{}", uuid::Uuid::new_v4()));
    fs::write(&temp, revision)
        .map_err(|err| format!("Failed to write embedding revision temp file: {err}"))?;
    if let Err(err) = fs::rename(&temp, &path) {
        // Windows does not replace an existing destination. The metadata is
        // only an optimization; restore the old valid file if replacement fails.
        if path.exists() {
            let previous = fs::read(&path).ok();
            fs::remove_file(&path).map_err(|remove_err| {
                format!("Failed to replace embedding revisions: {remove_err}")
            })?;
            if let Err(rename_err) = fs::rename(&temp, &path) {
                if let Some(previous) = previous {
                    let _ = fs::write(&path, previous);
                }
                return Err(format!(
                    "Failed to replace embedding revisions: {rename_err}"
                ));
            }
        } else {
            let _ = fs::remove_file(&temp);
            return Err(format!("Failed to save embedding revisions: {err}"));
        }
    }
    Ok(())
}

pub(crate) fn invalidate_page_revision(project_path: &str, page_id: &str) -> Result<(), String> {
    match fs::remove_file(revision_path(project_path, page_id)) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(format!("Failed to invalidate embedding revision: {err}")),
    }
}

fn resolve_wiki_markdown_path(
    project_path: &str,
    relative_path: &str,
) -> Result<(PathBuf, String), PageEmbeddingError> {
    let raw = relative_path.trim().replace('\\', "/");
    if raw.is_empty() {
        return Err(PageEmbeddingError::new(
            PageEmbeddingErrorKind::InvalidRequest,
            "path is required",
        ));
    }
    let relative = Path::new(&raw);
    if relative.is_absolute()
        || relative.components().any(|component| {
            matches!(
                component,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        })
        || relative.components().next() != Some(Component::Normal("wiki".as_ref()))
        || relative
            .extension()
            .and_then(|value| value.to_str())
            .map(str::to_ascii_lowercase)
            .as_deref()
            != Some("md")
    {
        return Err(PageEmbeddingError::new(
            PageEmbeddingErrorKind::InvalidRequest,
            "path must be a project-relative Markdown file under wiki/",
        ));
    }

    let project = fs::canonicalize(project_path).map_err(|err| {
        PageEmbeddingError::new(
            PageEmbeddingErrorKind::NotFound,
            format!("Failed to resolve project path: {err}"),
        )
    })?;
    let wiki = fs::canonicalize(project.join("wiki")).map_err(|err| {
        PageEmbeddingError::new(
            PageEmbeddingErrorKind::NotFound,
            format!("Failed to resolve project wiki directory: {err}"),
        )
    })?;
    let page = fs::canonicalize(project.join(relative)).map_err(|err| {
        PageEmbeddingError::new(
            PageEmbeddingErrorKind::NotFound,
            format!("Wiki page not found: {err}"),
        )
    })?;
    if !page.starts_with(&wiki)
        || !page.is_file()
        || !page
            .extension()
            .and_then(|value| value.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
    {
        return Err(PageEmbeddingError::new(
            PageEmbeddingErrorKind::InvalidRequest,
            "path must resolve to a file inside the project wiki directory",
        ));
    }
    let normalized = page
        .strip_prefix(&project)
        .map_err(|_| {
            PageEmbeddingError::new(PageEmbeddingErrorKind::InvalidRequest, "Invalid page path")
        })?
        .to_string_lossy()
        .replace('\\', "/");
    Ok((page, normalized))
}

fn extract_title(content: &str, fallback: &str) -> String {
    let normalized = content.replace("\r\n", "\n");
    if let Some(frontmatter) = leading_frontmatter(&normalized) {
        for line in frontmatter.lines() {
            if let Some(value) = line.trim().strip_prefix("title:") {
                let title = value.trim().trim_matches(['\"', '\'']);
                if !title.is_empty() {
                    return title.to_string();
                }
            }
        }
    }
    normalized
        .lines()
        .find_map(|line| line.trim().strip_prefix("# ").map(str::trim))
        .filter(|title| !title.is_empty())
        .unwrap_or(fallback)
        .to_string()
}

fn leading_frontmatter(content: &str) -> Option<&str> {
    let rest = content.strip_prefix("---\n")?;
    let (end, _) = find_frontmatter_close(rest)?;
    Some(&rest[..end])
}

fn strip_frontmatter(content: &str) -> &str {
    let Some(rest) = content
        .strip_prefix("---\n")
        .or_else(|| content.strip_prefix("---\r\n"))
    else {
        return content;
    };
    let Some((end, close_len)) = find_frontmatter_close(rest) else {
        return content;
    };
    let after_fence = &rest[end + close_len..];
    after_fence.strip_prefix('\n').unwrap_or(after_fence)
}

fn find_frontmatter_close(rest: &str) -> Option<(usize, usize)> {
    let mut offset = 0usize;
    for line in rest.split_inclusive('\n') {
        if line.trim_end_matches(['\r', '\n']).trim() == "---" {
            return Some((offset, line.len()));
        }
        offset += line.len();
    }
    (rest.trim() == "---").then_some((0, rest.len()))
}

// The regular ingest pipeline uses src/lib/text-chunker.ts. Keep heading,
// frontmatter, fenced-block, table, overlap, and Unicode behavior aligned when
// changing either implementation.
fn chunk_markdown(content: &str, target_chars: usize, _overlap_chars: usize) -> Vec<MarkdownChunk> {
    let body = strip_frontmatter(content);
    let target = target_chars.clamp(1, WIKI_BUCKET_MAX_CHARS);
    let mut buckets: Vec<MarkdownChunk> = Vec::new();
    let mut search_from = 0;
    let mut bucket_start = 0;
    for section in chunk_sections(body) {
        let start = search_from + body[search_from..].find(&section.text)
            .expect("Wiki section must be a continuous source span");
        let end = start + section.text.len();
        if let Some(previous) = buckets.last_mut().filter(|chunk| chunk.text.chars().count() < target) {
            previous.text = body[bucket_start..end].to_string();
            previous.heading_path = common_heading_path(&previous.heading_path, &section.heading_path);
        } else {
            bucket_start = start;
            buckets.push(section);
        }
        search_from = end;
    }
    buckets.into_iter().flat_map(|bucket| {
        if bucket.text.chars().count() <= WIKI_BUCKET_MAX_CHARS { return vec![bucket]; }
        split_large_wiki_bucket(&bucket.text).into_iter().map(|(start, end)| MarkdownChunk {
            text: bucket.text[start..end].to_string(), heading_path: bucket.heading_path.clone(),
        }).collect()
    }).collect()
}

fn common_heading_path(left: &str, right: &str) -> String {
    left.split(" > ").zip(right.split(" > "))
        .take_while(|(left, right)| left == right)
        .map(|(part, _)| part).collect::<Vec<_>>().join(" > ")
}

fn chunk_sections(body: &str) -> Vec<MarkdownChunk> {
    let mut chunks = Vec::new();
    let mut heading_stack: Vec<(usize, String)> = Vec::new();
    let mut heading_path = String::new();
    let mut section = String::new();

    let flush = |section: &mut String, heading_path: &str, chunks: &mut Vec<MarkdownChunk>| {
        let text = section.trim();
        if !text.is_empty() {
            chunks.push(MarkdownChunk { text: text.to_string(), heading_path: heading_path.to_string() });
        }
        section.clear();
    };

    let mut open_fence: Option<(char, usize)> = None;
    for raw_line in body.split_inclusive('\n') {
        let line = raw_line.trim_end_matches(['\r', '\n']);
        let trimmed = line.trim_start();
        if let Some((marker, width)) = fence_marker(trimmed) {
            match open_fence {
                None => open_fence = Some((marker, width)),
                Some((open, open_width)) if open == marker && width >= open_width
                    && trimmed.trim_end().chars().all(|ch| ch == marker) => {
                    open_fence = None
                }
                Some(_) => {}
            }
        }
        let heading = if open_fence.is_none() {
            parse_heading(line)
        } else {
            None
        };
        if let Some((level, title)) = heading {
            // 纯页标题并入第一个主题，避免单独输出无正文的向量块。
            let heading_only = section.lines()
                .all(|line| line.trim().is_empty() || parse_heading(line).is_some());
            if !heading_only {
                flush(&mut section, &heading_path, &mut chunks);
            }
            heading_stack.retain(|(existing, _)| *existing < level);
            heading_stack.push((level, title.to_string()));
            heading_path = heading_stack
                .iter()
                .map(|(level, title)| format!("{} {}", "#".repeat(*level), title))
                .collect::<Vec<_>>()
                .join(" > ");
        }
        section.push_str(raw_line);
    }
    flush(&mut section, &heading_path, &mut chunks);
    chunks
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum WikiBlockKind { Text, Code, Table }

struct WikiBlock { start: usize, end: usize, kind: WikiBlockKind }

/// 围栏与表格作为结构单元，所有偏移均指向原文，保留 CRLF 和空白。
fn wiki_blocks(text: &str) -> Vec<WikiBlock> {
    let mut offset = 0;
    let lines: Vec<_> = text.split_inclusive('\n').map(|line| {
        let start = offset; offset += line.len(); (start, line)
    }).collect();
    let mut blocks = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let start = i;
        let kind;
        if let Some((marker, width)) = fence_marker(lines[i].1) {
            kind = WikiBlockKind::Code;
            i += 1;
            while i < lines.len() {
                let value = lines[i].1.trim();
                i += 1;
                if value.chars().count() >= width && value.chars().all(|ch| ch == marker) { break; }
            }
        } else if lines[i].1.trim_start().starts_with('|') {
            kind = WikiBlockKind::Table;
            while i < lines.len() && lines[i].1.trim_start().starts_with('|') { i += 1; }
        } else {
            kind = WikiBlockKind::Text;
            i += 1;
            while i < lines.len() && fence_marker(lines[i].1).is_none()
                && !lines[i].1.trim_start().starts_with('|') { i += 1; }
        }
        blocks.push(WikiBlock { start: lines[start].0,
            end: if i < lines.len() { lines[i].0 } else { text.len() }, kind });
    }
    blocks
}

fn wiki_line_ranges(text: &str, limit: usize) -> Vec<(usize, usize)> {
    let mut ranges = Vec::new();
    let mut start = 0;
    while start < text.len() {
        let mut end = text[start..].char_indices().nth(limit)
            .map(|(offset, _)| start + offset).unwrap_or(text.len());
        if end < text.len() {
            if let Some(offset) = text[start..end].rfind('\n') { end = start + offset + 1; }
        }
        ranges.push((start, end)); start = end;
    }
    ranges
}

fn split_large_wiki_bucket(text: &str) -> Vec<(usize, usize)> {
    let mut ranges: Vec<(usize, usize)> = Vec::new();
    for block in wiki_blocks(text) {
        let value = &text[block.start..block.end];
        let pieces = if value.chars().count() > WIKI_BUCKET_MAX_CHARS {
            wiki_line_ranges(value, 4500).into_iter()
                .map(|(start, end)| (block.start + start, block.start + end)).collect()
        } else { vec![(block.start, block.end)] };
        for piece in pieces {
            if let Some(previous) = ranges.last_mut()
                .filter(|previous| text[previous.0..piece.1].chars().count() <= WIKI_BUCKET_MAX_CHARS) {
                previous.1 = piece.1;
            } else { ranges.push(piece); }
        }
    }
    ranges
}

/// 补充上下文只用于 embedding 与证据展示，不改变保存的原文片段和来源行号。
pub(crate) fn contextualize_wiki_chunk(content: &str, text: &str) -> String {
    let Some(start) = content.find(text) else { return text.to_string(); };
    let end = start + text.len();
    let mut prefix = Vec::new();
    let mut suffix = Vec::new();
    for block in wiki_blocks(content) {
        if block.end <= start || block.start >= end || block.kind == WikiBlockKind::Text { continue; }
        let lines: Vec<_> = content[block.start..block.end].split('\n').collect();
        if block.kind == WikiBlockKind::Code {
            if start > block.start { prefix.push(lines[0].trim().to_string()); }
            let (marker, width) = fence_marker(lines[0]).unwrap();
            let closing = marker.to_string().repeat(width);
            if end < block.end && !text.trim_end().ends_with(&closing) { suffix.insert(0, closing); }
        }
        let header_index = usize::from(block.kind == WikiBlockKind::Code);
        if let Some(header) = lines.get(header_index).filter(|line| line.split('|').count() >= 3) {
            let header_start = block.start + if header_index == 1 { lines[0].len() + 1 } else { 0 };
            if start > header_start {
                prefix.push(header.trim_end().to_string());
                if let Some(separator) = lines.get(header_index + 1)
                    .filter(|line| line.contains('-') && line.chars().all(|ch| ch.is_whitespace() || "|:-".contains(ch))) {
                    prefix.push(separator.trim_end().to_string());
                }
            }
        }
    }
    prefix.push(text.to_string()); prefix.extend(suffix); prefix.join("\n")
}

pub(crate) fn fence_marker(line: &str) -> Option<(char, usize)> {
    let trimmed = line.trim_start();
    let marker = trimmed.chars().next()?;
    if marker != '`' && marker != '~' {
        return None;
    }
    let width = trimmed.chars().take_while(|ch| *ch == marker).count();
    (width >= 3).then_some((marker, width))
}

fn parse_heading(line: &str) -> Option<(usize, &str)> {
    let hashes = line.chars().take_while(|ch| *ch == '#').count();
    if !(1..=6).contains(&hashes) || line.chars().nth(hashes) != Some(' ') {
        return None;
    }
    let title = line[hashes + 1..].trim();
    (!title.is_empty()).then_some((hashes, title))
}

fn enrich_chunk(title: &str, chunk: &MarkdownChunk, content: &str) -> String {
    let contextual = contextualize_wiki_chunk(content, &chunk.text);
    [title.trim(), chunk.heading_path.trim(), contextual.trim()]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use uuid::Uuid;

    fn project() -> PathBuf {
        let root = std::env::temp_dir().join(format!("llm-wiki-page-embed-{}", Uuid::new_v4()));
        fs::create_dir_all(root.join("wiki/nested")).unwrap();
        root
    }

    fn embedding_config(model: &str) -> SearchEmbeddingConfig {
        SearchEmbeddingConfig {
            enabled: true,
            endpoint: "https://example.com/v1/embeddings".to_string(),
            api_key: "secret".to_string(),
            model: model.to_string(),
            output_dimensionality: Some(768.0),
            extra_headers: Some(BTreeMap::from([("X-Route".to_string(), "a".to_string())])),
            max_chunk_chars: Some(1_000),
            overlap_chunk_chars: Some(200),
        }
    }

    /// 前端核对可复用后端单页索引；正文或模型配置改变后不能继续跳过。
    #[tokio::test]
    async fn backend_revision_can_be_reused_only_for_current_content_and_config() {
        let root = project();
        let pp = root.to_string_lossy().to_string();
        let content = "# 页面\n\n正文";
        fs::write(root.join("wiki/nested/page.md"), content).unwrap();
        let config = embedding_config("test");
        let revision = format!("sha256:{:x}", Sha256::digest(content.as_bytes()));
        let fingerprint = embedding_fingerprint(&revision, &config);
        vectorstore::vector_upsert_chunks_with_revision(&pp, "nested/page", vec![ChunkUpsertInput {
            chunk_index: 0, chunk_text: content.to_string(), heading_path: "页面".into(), embedding: vec![0.1; 768],
        }], &fingerprint, content).await.unwrap();
        let pages = vectorstore::vector_indexed_pages(pp.clone(), Some(config.clone())).await.unwrap();
        let json = serde_json::to_value(pages).unwrap();
        assert_eq!(json[0]["backendRevision"], revision);
        let changed_config = embedding_config("other");
        let pages = vectorstore::vector_indexed_pages(pp.clone(), Some(changed_config)).await.unwrap();
        assert!(serde_json::to_value(pages).unwrap()[0]["backendRevision"].is_null());
        fs::write(root.join("wiki/nested/page.md"), "修改后的正文").unwrap();
        let pages = vectorstore::vector_indexed_pages(pp, Some(config)).await.unwrap();
        assert!(serde_json::to_value(pages).unwrap()[0]["backendRevision"].is_null());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn path_guard_accepts_only_existing_markdown_inside_wiki() {
        let root = project();
        fs::write(root.join("wiki/nested/page.md"), "# Page").unwrap();
        fs::write(root.join("outside.md"), "# Outside").unwrap();

        let (_, relative) =
            resolve_wiki_markdown_path(root.to_str().unwrap(), "wiki\\nested/page.md").unwrap();
        assert_eq!(relative, "wiki/nested/page.md");
        assert!(resolve_wiki_markdown_path(root.to_str().unwrap(), "../outside.md").is_err());
        assert!(resolve_wiki_markdown_path(root.to_str().unwrap(), "outside.md").is_err());
        assert!(resolve_wiki_markdown_path(root.to_str().unwrap(), "wiki/missing.md").is_err());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn chunker_strips_crlf_frontmatter_and_preserves_heading_context() {
        let input =
            "---\r\ntitle: 测试页面\r\n---\r\n# 第一章\r\n\r\n内容一。\r\n## 第二节\r\n内容二。";
        let chunks = chunk_sections(strip_frontmatter(input));
        assert_eq!(extract_title(input, "fallback"), "测试页面");
        assert!(chunks.iter().all(|chunk| !chunk.text.contains("title:")));
        assert!(chunks
            .iter()
            .any(|chunk| chunk.heading_path.contains("# 第一章")));
        assert!(chunks
            .iter()
            .any(|chunk| chunk.heading_path.contains("## 第二节")));
    }

    #[tokio::test]
    async fn structural_and_configuration_pages_are_rejected_before_embedding() {
        let root = project();
        for name in ["index", "SCHEMA", "purpose", "page-rules", "INGEST_PROMPTS", "README"] {
            let path = format!("wiki/{name}.md");
            fs::write(root.join(&path), "配置或目录正文").unwrap();
            let error = embed_wiki_page(root.to_str().unwrap(), &path, embedding_config("model"), false)
                .await.unwrap_err();
            assert_eq!(error.kind, PageEmbeddingErrorKind::InvalidRequest);
            assert!(error.message.contains("not vector-indexed"));
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn vector_policy_excludes_control_files_but_keeps_configuration_knowledge() {
        for id in ["index", "nested/INDEX", "log", "schema", "purpose", "business-modules",
            "prompts/generate", "media/caption", ".llm-wiki/config", "nested/.cache/page"] {
            assert!(!is_wiki_vector_page_id(id), "{id}");
        }
        for id in ["concepts/领域schema公共配置", "cases/配置迁移失败", "sources/原始说明"] {
            assert!(is_wiki_vector_page_id(id), "{id}");
        }
    }

    #[test]
    fn complete_section_can_take_bucket_past_target() {
        let first = format!("## A\n{}", "甲".repeat(895));
        let second = format!("## B\n{}", "乙".repeat(795));
        let content = format!("{first}\n{second}\n## C\n短结论");
        let chunks = chunk_markdown(&content, 1000, 200);
        assert_eq!(chunks.len(), 2);
        assert_eq!(chunks[0].text.chars().count(), 1701);
        assert!(chunks[0].text.contains(&second));
        assert!(chunks[1].text.contains("## C"));
    }

    #[test]
    fn individual_sections_up_to_5000_are_not_split() {
        for size in [1001, 2001, 5000] {
            let content = format!("## A\n{}", "字".repeat(size - 5));
            let chunks = chunk_markdown(&content, 1000, 0);
            assert_eq!(chunks.len(), 1);
            assert_eq!(chunks[0].text, content);
        }
    }

    #[test]
    fn oversized_buckets_split_at_complete_fence_boundaries() {
        let a = format!("```json\n{}\n```", "甲".repeat(2800));
        let b = format!("```sql\n{}\n```", "乙".repeat(2800));
        let content = format!("## 示例\n说明\n{a}\n{b}");
        let chunks = chunk_markdown(&content, 1000, 0);
        assert!(chunks.len() > 1);
        assert!(chunks.iter().any(|chunk| chunk.text.contains(&a)));
        assert!(chunks.iter().any(|chunk| chunk.text.contains(&b)));
        assert!(chunks.iter().all(|chunk| content.contains(&chunk.text)));
    }

    #[test]
    fn oversized_fenced_tables_keep_raw_spans_and_receive_context() {
        for eol in ["\n", "\r\n"] {
            let mut lines = vec!["## 表格".to_string(), "```text".into(), "name|type|tenant".into()];
            for index in 0..100 { lines.push(format!("item{index}|{}|0", "甲".repeat(100))); }
            lines.push("```".into());
            let content = lines.join(eol);
            let chunks = chunk_markdown(&content, 1000, 200);
            assert!(chunks.len() > 1);
            for chunk in &chunks {
                assert!(chunk.text.chars().count() <= 5000);
                assert!(content.contains(&chunk.text));
                let enriched = contextualize_wiki_chunk(&content, &chunk.text);
                assert!(enriched.contains("name|type|tenant"));
                assert_eq!(enriched.matches("```").count(), 2);
            }
            let actual: String = chunks.iter().flat_map(|chunk| chunk.text.chars()).filter(|ch| !ch.is_whitespace()).collect();
            assert_eq!(actual, content.chars().filter(|ch| !ch.is_whitespace()).collect::<String>());
        }
    }

    #[test]
    fn language_fence_inside_code_does_not_close_the_block() {
        let content = format!("# 页面\n## SQL\n```sql\n```sql\n## fake\n{}\n```\n## 结论\n完成", "字".repeat(1600));
        let chunks = chunk_markdown(&content, 1000, 0);
        assert!(chunks.iter().all(|chunk| !chunk.heading_path.contains("fake")));
        assert!(chunks.iter().any(|chunk| chunk.text.contains("## fake")));
    }

    #[test]
    fn target_configuration_is_effective_without_overlapping_source() {
        let content = format!("## A\n{}\n## B\n{}", "字".repeat(1200), "字".repeat(1200));
        assert_eq!(chunk_markdown(&content, 1000, 200).len(), 2);
        assert_eq!(chunk_markdown(&content, 2000, 200).len(), 1);
        assert_eq!(chunk_markdown(&content, 1000, 200), chunk_markdown(&content, 1000, 0));
    }

    #[test]
    fn long_unicode_line_splits_without_cutting_characters() {
        let text = "😀".repeat(11000);
        let ranges = wiki_line_ranges(&text, 4500);
        let joined: String = ranges.iter().map(|(start, end)| &text[*start..*end]).collect();
        assert_eq!(joined, text);
        assert!(ranges.iter().all(|(start, end)| text[*start..*end].chars().count() <= 4500));
    }

    #[test]
    fn fingerprint_changes_with_embedding_semantics_but_not_api_key_rotation() {
        let base = embedding_config("model-a");
        let mut changed_model = base.clone();
        changed_model.model = "model-b".to_string();
        let mut rotated_key = base.clone();
        rotated_key.api_key = "rotated".to_string();
        assert_ne!(
            embedding_fingerprint("sha256:content", &base),
            embedding_fingerprint("sha256:content", &changed_model)
        );
        assert_eq!(
            embedding_fingerprint("sha256:content", &base),
            embedding_fingerprint("sha256:content", &rotated_key)
        );
    }

    #[test]
    fn frontmatter_close_requires_a_standalone_fence() {
        let input = "---\ntitle: Kept\nnote: ---not-a-fence\n---\n# Body";
        assert_eq!(extract_title(input, "fallback"), "Kept");
        assert_eq!(strip_frontmatter(input), "# Body");
    }

    #[test]
    fn vector_page_ids_include_the_wiki_relative_directory() {
        assert_eq!(
            vector_page_id("wiki/nested/page.md").as_deref(),
            Some("nested/page")
        );
        assert_eq!(
            vector_page_id("wiki/other/page.md").as_deref(),
            Some("other/page")
        );
        assert_eq!(
            vector_page_id("wiki/notes/Foo.MD").as_deref(),
            Some("notes/Foo")
        );
        assert_eq!(vector_page_id("outside/page.md"), None);
    }

    #[test]
    fn chunker_keeps_fenced_code_and_tables_atomic() {
        let code = format!("```rust\n{}\n```", "let value = 1;\n".repeat(12));
        let table = format!(
            "| Name | Value |\n| --- | --- |\n{}",
            "| A | B |\n".repeat(12)
        );
        let input = format!("# Page\n\nBefore text.\n\n{code}\n\n{table}\n\nAfter text.");

        let chunks = chunk_markdown(&input, 1000, 0);

        assert!(chunks.iter().any(|chunk| chunk.text.contains(code.trim())));
        assert!(chunks.iter().any(|chunk| chunk.text.contains(table.trim())));
        assert_eq!(
            chunks
                .iter()
                .filter(|chunk| chunk.text.contains("```rust"))
                .count(),
            1
        );
        assert_eq!(
            chunks
                .iter()
                .filter(|chunk| chunk.text.contains("| Name | Value |"))
                .count(),
            1
        );
    }

    #[test]
    fn oversized_atomic_blocks_respect_the_hard_provider_limit() {
        let input = format!("```text\n{}\n", "x".repeat(MAX_CHUNK_CHARS + 500));
        let chunks = chunk_markdown(&input, 1_000, 200);

        assert!(chunks.len() > 1);
        assert!(chunks
            .iter()
            .all(|chunk| chunk.text.chars().count() <= WIKI_BUCKET_MAX_CHARS));
    }

    #[test]
    fn revision_metadata_is_per_page_and_invalidates_without_rewriting_other_pages() {
        let root = project();
        save_revision(root.to_str().unwrap(), "current", "sha256:current").unwrap();
        save_revision(root.to_str().unwrap(), "other", "sha256:other").unwrap();

        assert_eq!(
            load_revision(root.to_str().unwrap(), "current").as_deref(),
            Some("sha256:current")
        );
        invalidate_page_revision(root.to_str().unwrap(), "current").unwrap();
        assert_eq!(load_revision(root.to_str().unwrap(), "current"), None);
        assert_eq!(
            load_revision(root.to_str().unwrap(), "other").as_deref(),
            Some("sha256:other")
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn inconsistent_provider_dimensions_are_rejected_before_storage() {
        let chunk = MarkdownChunk {
            text: "content".to_string(),
            heading_path: String::new(),
        };
        let rows = vec![
            chunk_row(0, &chunk, vec![1.0, 2.0]),
            chunk_row(1, &chunk, vec![1.0]),
        ];

        let error = validate_embedding_rows(&rows).unwrap_err();
        assert_eq!(error.kind, PageEmbeddingErrorKind::Provider);
    }
}
