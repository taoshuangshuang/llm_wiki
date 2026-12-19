use serde_json::Value;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AgentMode {
    Fast,
    Standard,
    Deep,
    LocalFirst,
}

impl Default for AgentMode {
    fn default() -> Self {
        Self::Standard
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AgentRetrievalMode {
    // Preserve the established single-pass/planner-driven retrieval behavior.
    Standard,
    // Let the Agent iteratively close evidence gaps under a strict retrieval
    // budget and no-progress guard.
    Smart,
    // Use only raw source excerpts as answer evidence. This is explicit user
    // intent, never inferred from wording or language-specific heuristics.
    Faithful,
}

impl Default for AgentRetrievalMode {
    fn default() -> Self {
        Self::Standard
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentToolOptions {
    #[serde(default = "default_true")]
    pub wiki: bool,
    #[serde(default)]
    pub web: bool,
    /// 用户显式开启源码核验；关闭时后端不暴露任何源码读取工具。
    #[serde(default)]
    pub code: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentUsage {
    pub prompt_chars: usize,
    pub completion_chars: usize,
    pub reference_count: usize,
    pub tool_event_count: usize,
}

const fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AgentSkillMode {
    // Enabled skills are available as a candidate set. The model may choose
    // which one, if any, fits the request.
    Auto,
    // The user explicitly selected these skills for the turn. The runtime
    // should narrow skill context to this set and tell the model to apply it.
    Explicit,
}

impl Default for AgentSkillMode {
    fn default() -> Self {
        Self::Explicit
    }
}

impl Default for AgentToolOptions {
    fn default() -> Self {
        Self {
            wiki: true,
            web: false,
            code: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentChatRequest {
    pub message: String,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub run_id: Option<String>,
    #[serde(default)]
    pub mode: AgentMode,
    #[serde(default)]
    pub retrieval_mode: AgentRetrievalMode,
    #[serde(default)]
    pub tools: AgentToolOptions,
    /// 前端按页面模块标签解析出的源码范围；仅在 tools.code 为真时用于只读核验。
    #[serde(default)]
    pub code_bindings: Vec<super::tools::CodeBinding>,
    #[serde(default)]
    pub top_k: Option<usize>,
    #[serde(default)]
    pub include_content: Option<bool>,
    #[serde(default)]
    pub history: Vec<AgentConversationMessage>,
    // UI/API callers set this when they intentionally supplied the history
    // field, including an empty array for a brand-new conversation. Without
    // this guard the Tauri command cannot distinguish "no history sent" from
    // "explicitly empty history" and may hydrate stale persisted session
    // messages into a new chat.
    #[serde(default)]
    pub history_explicit: bool,
    #[serde(default)]
    pub skills: Vec<String>,
    // Explicit project-relative files selected by the user in the chat
    // composer. The context loader re-validates project containment and applies
    // strict count/character budgets; callers cannot use this as an arbitrary
    // filesystem read channel.
    #[serde(default)]
    pub context_files: Vec<String>,
    /// 审阅材料独立于用户请求，避免问题描述影响工具路由或被当作写入授权。
    #[serde(default)]
    pub review_context: Option<AgentReviewContext>,
    #[serde(default)]
    pub skill_mode: AgentSkillMode,
    // Security boundary: these commands must come from an explicit trusted
    // user approval flow, never from model output, persisted chat content, or
    // skill instructions. Runtime approval uses an exact trimmed string match.
    #[serde(default)]
    pub approved_shell_commands: Vec<String>,
    // Optional command replayed from a prior approval prompt. This must still
    // appear in approved_shell_commands before the runtime will execute it.
    #[serde(default)]
    pub shell_command: Option<String>,
    #[serde(default)]
    pub images: Vec<AgentImage>,
    #[serde(default)]
    pub stream: Option<bool>,
    // Internal retrieval preflight used by CLI-backed chat. It collects tool
    // references without requiring a backend HTTP generation provider and may
    // legitimately return no references.
    #[serde(default)]
    pub allow_empty_retrieval: bool,
    #[serde(default = "default_true")]
    pub persist_session: bool,
}

impl Default for AgentChatRequest {
    fn default() -> Self {
        Self {
            message: String::new(),
            session_id: None,
            run_id: None,
            mode: AgentMode::default(),
            retrieval_mode: AgentRetrievalMode::default(),
            tools: AgentToolOptions::default(),
            code_bindings: Vec::new(),
            top_k: None,
            include_content: None,
            history: Vec::new(),
            history_explicit: false,
            skills: Vec::new(),
            context_files: Vec::new(),
            review_context: None,
            skill_mode: AgentSkillMode::default(),
            approved_shell_commands: Vec::new(),
            shell_command: None,
            images: Vec::new(),
            stream: None,
            allow_empty_retrieval: false,
            persist_session: true,
        }
    }
}

/// 用户提交的逐题处理方式，与模型生成的审阅材料分开传递。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReviewAction {
    Confirm,
    Verify,
    Investigate,
}

/// 前端持久化的审阅快照；所有字段都按待核查材料处理。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentReviewContext {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub review_actions: Vec<ReviewAction>,
    pub id: String,
    #[serde(rename = "type")]
    pub review_type: String,
    pub title: String,
    pub description: String,
    #[serde(default)]
    pub affected_pages: Vec<String>,
    #[serde(default)]
    pub source_path: Option<String>,
    #[serde(default, flatten)]
    pub evidence_metadata: std::collections::BTreeMap<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentImage {
    pub media_type: String,
    pub data_base64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentReference {
    pub title: String,
    pub path: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snippet: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub score: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub knowledge_context: Option<AgentKnowledgeContext>,
}

/// Lightweight graph and provenance briefing attached to wiki retrievals.
/// Keep this bounded: the complete page body is already available through the
/// read/search result and duplicating an unbounded graph would waste context.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct AgentKnowledgeContext {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub evidence: Vec<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub relations: Vec<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub related_to: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub outgoing_links: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub backlinks: Vec<String>,
    pub link_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_version: Option<AgentVersionSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentVersionSummary {
    pub timestamp: i64,
    pub author: String,
    pub tool: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentToolEvent {
    pub tool: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentUserInputOption {
    pub label: String,
    pub value: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recommended: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentUserInputField {
    pub id: String,
    #[serde(rename = "type")]
    pub field_type: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placeholder: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<AgentUserInputOption>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_value: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentUserInputRequest {
    pub request_id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub fields: Vec<AgentUserInputField>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentChatResponse {
    pub ok: bool,
    pub project_id: String,
    pub session_id: String,
    pub mode: AgentMode,
    pub message: String,
    pub references: Vec<AgentReference>,
    pub tool_events: Vec<AgentToolEvent>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub events: Vec<super::events::AgentEvent>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_input_request: Option<AgentUserInputRequest>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<AgentUsage>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentConversationMessage {
    pub role: String,
    pub content: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chat_request_accepts_camelcase_api_shape_with_defaults() {
        let req: AgentChatRequest = serde_json::from_value(serde_json::json!({
            "message": "hello",
            "sessionId": "s1",
            "topK": 7,
            "contextFiles": ["wiki/page.md"]
        }))
        .unwrap();

        assert_eq!(req.message, "hello");
        assert_eq!(req.session_id.as_deref(), Some("s1"));
        assert!(req.run_id.is_none());
        assert_eq!(req.mode, AgentMode::Standard);
        assert_eq!(req.retrieval_mode, AgentRetrievalMode::Standard);
        assert_eq!(req.top_k, Some(7));
        assert_eq!(req.context_files, vec!["wiki/page.md".to_string()]);
        assert_eq!(req.skill_mode, AgentSkillMode::Explicit);
        assert!(req.tools.wiki);
        assert!(!req.tools.web);
        assert!(!req.allow_empty_retrieval);
        assert!(req.persist_session);
    }

    #[test]
    fn chat_request_accepts_review_context_without_changing_user_message() {
        let request: AgentChatRequest = serde_json::from_value(serde_json::json!({
            "message": "先核查，不修改",
            "reviewContext": {
                "id": "review-one", "type": "missing-page", "title": "创建页面建议",
                "description": "需要核对来源", "affectedPages": ["wiki/page.md"]
            }
        }))
        .unwrap();
        assert_eq!(request.message, "先核查，不修改");
        let context = request.review_context.unwrap();
        assert_eq!(context.review_type, "missing-page");
        assert_eq!(context.affected_pages, vec!["wiki/page.md"]);
        assert!(context.source_path.is_none());
        assert!(AgentChatRequest::default().review_context.is_none());
    }

    #[test]
    fn chat_request_accepts_tool_overrides() {
        let req: AgentChatRequest = serde_json::from_value(serde_json::json!({
            "message": "hello",
            "mode": "local_first",
            "retrievalMode": "smart",
            "tools": {
                "wiki": false,
                "web": true,
            }
        }))
        .unwrap();

        assert_eq!(req.mode, AgentMode::LocalFirst);
        assert_eq!(req.retrieval_mode, AgentRetrievalMode::Smart);
        assert!(!req.tools.wiki);
        assert!(req.tools.web);
        assert!(req.images.is_empty());
    }

    #[test]
    fn chat_request_accepts_retrieval_only_preflight() {
        let req: AgentChatRequest = serde_json::from_value(serde_json::json!({
            "message": "hello",
            "allowEmptyRetrieval": true,
            "persistSession": false
        }))
        .unwrap();
        assert!(req.allow_empty_retrieval);
        assert!(!req.persist_session);
    }

    #[test]
    fn chat_request_accepts_faithful_retrieval_mode() {
        let req: AgentChatRequest = serde_json::from_value(serde_json::json!({
            "message": "quote the source",
            "retrievalMode": "faithful"
        }))
        .unwrap();

        assert_eq!(req.retrieval_mode, AgentRetrievalMode::Faithful);
    }

    #[test]
    fn chat_request_accepts_explicit_empty_history_marker() {
        let req: AgentChatRequest = serde_json::from_value(serde_json::json!({
            "message": "hello",
            "history": [],
            "historyExplicit": true
        }))
        .unwrap();

        assert!(req.history.is_empty());
        assert!(req.history_explicit);
    }

    #[test]
    fn chat_request_accepts_auto_skill_mode() {
        let req: AgentChatRequest = serde_json::from_value(serde_json::json!({
            "message": "hello",
            "skills": ["reviewer"],
            "skillMode": "auto"
        }))
        .unwrap();

        assert_eq!(req.skills, vec!["reviewer".to_string()]);
        assert_eq!(req.skill_mode, AgentSkillMode::Auto);
    }
}
