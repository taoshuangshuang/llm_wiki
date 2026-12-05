use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use futures::StreamExt;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, AUTHORIZATION};
use serde::Deserialize;
use serde_json::{json, Value};

use super::types::AgentImage;

const REQUEST_TIMEOUT_SECS: u64 = 180;
const DEFAULT_MAX_TOKENS: u32 = 2048;
const ANTHROPIC_VERSION: &str = "2023-06-01";
const AZURE_OPENAI_API_VERSION: &str = "2024-10-21";

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LlmReasoningConfig {
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub budget_tokens: Option<u32>,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LlmConfig {
    pub provider: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub ollama_url: String,
    #[serde(default)]
    pub custom_endpoint: String,
    #[serde(default)]
    pub azure_api_version: Option<String>,
    #[serde(default)]
    pub azure_model_family: Option<String>,
    #[serde(default)]
    pub api_mode: Option<String>,
    #[serde(default)]
    pub reasoning: Option<LlmReasoningConfig>,
    #[serde(default)]
    pub max_tokens: Option<u32>,
    // Mirrors the app's existing `maxContextSize` setting. It is treated as a
    // character budget here for compatibility with the TypeScript budget model;
    // do not reinterpret it as provider tokens without migrating callers.
    #[serde(default)]
    pub max_context_size: Option<usize>,
    /// Provider-specific gateway headers. Values are validated again before
    /// each request because app-state may be edited outside the settings UI.
    #[serde(default)]
    pub custom_headers: BTreeMap<String, String>,
    /// Missing keeps the historical streaming behavior for existing configs.
    #[serde(default)]
    pub streaming_enabled: Option<bool>,
}

impl LlmConfig {
    pub fn is_usable_for_backend_http(&self) -> bool {
        let provider = self.provider.as_str();
        let has_model = !self.model.trim().is_empty();
        match provider {
            "openai" | "anthropic" | "google" | "azure" | "minimax" => {
                has_model && !self.api_key.trim().is_empty()
            }
            "ollama" => has_model && !self.ollama_url.trim().is_empty(),
            "custom" => has_model && !self.custom_endpoint.trim().is_empty(),
            // CLI transports need subprocess/session wiring and are handled in
            // a later Agent transport layer, not by this HTTP provider.
            "claude-code" | "codex-cli" => false,
            _ => false,
        }
    }
}

/// 保留工具协议诊断所需的响应信息，不携带请求头或凭据。
#[derive(Debug, Clone)]
pub struct AgentLlmResponse {
    pub text: String,
    pub finish_reason: Option<String>,
    pub output_tokens: Option<u64>,
}

impl AgentLlmResponse {
    fn from_payload(text: String, response: &Value) -> Self {
        Self {
            text,
            finish_reason: response.pointer("/choices/0/finish_reason")
                .or_else(|| response.get("stop_reason"))
                .or_else(|| response.pointer("/candidates/0/finishReason"))
                .and_then(Value::as_str).map(str::to_string),
            output_tokens: response.pointer("/usage/completion_tokens")
                .or_else(|| response.pointer("/usage/output_tokens"))
                .or_else(|| response.pointer("/usageMetadata/candidatesTokenCount"))
                .and_then(Value::as_u64),
        }
    }
}

#[derive(Debug, Clone)]
pub struct LlmClient {
    config: LlmConfig,
    client: reqwest::Client,
    structured_output: bool,
}

pub trait AgentLlmProvider: Send + Sync {
    fn provider_name(&self) -> &str;
    fn model_name(&self) -> &str;
    fn generate_text<'a>(
        &'a self,
        system: &'a str,
        user: &'a str,
        images: &'a [AgentImage],
    ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send + 'a>>;
    fn generate_text_stream<'a>(
        &'a self,
        system: &'a str,
        user: &'a str,
        images: &'a [AgentImage],
        on_delta: Box<dyn FnMut(&str) + Send + 'a>,
    ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send + 'a>>;
}

impl AgentLlmProvider for LlmClient {
    fn provider_name(&self) -> &str {
        &self.config.provider
    }

    fn model_name(&self) -> &str {
        &self.config.model
    }

    fn generate_text<'a>(
        &'a self,
        system: &'a str,
        user: &'a str,
        images: &'a [AgentImage],
    ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send + 'a>> {
        Box::pin(async move { LlmClient::generate_text(self, system, user, images).await })
    }

    fn generate_text_stream<'a>(
        &'a self,
        system: &'a str,
        user: &'a str,
        images: &'a [AgentImage],
        mut on_delta: Box<dyn FnMut(&str) + Send + 'a>,
    ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send + 'a>> {
        Box::pin(async move {
            LlmClient::generate_text_stream(self, system, user, images, move |delta| {
                on_delta(delta)
            })
            .await
        })
    }
}

impl LlmClient {
    pub fn new(config: LlmConfig) -> Result<Self, String> {
        let client = crate::proxy::configure_http_client(reqwest::Client::builder())
            .timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS))
            .build()
            .map_err(|err| format!("Failed to build LLM HTTP client: {err}"))?;
        Ok(Self { config, client, structured_output: false })
    }

    pub async fn generate_text(
        &self,
        system: &str,
        user: &str,
        images: &[AgentImage],
    ) -> Result<String, String> {
        self.generate_response(system, user, images).await.map(|response| response.text)
    }

    /// 非流式 Agent 调用保留原始正文及供应商结束信息，供失败诊断使用。
    pub async fn generate_response(
        &self,
        system: &str,
        user: &str,
        images: &[AgentImage],
    ) -> Result<AgentLlmResponse, String> {
        match self.config.provider.as_str() {
            "openai" => {
                self.generate_openai_like(
                    "https://api.openai.com/v1/chat/completions",
                    system,
                    user,
                    images,
                    true,
                )
                .await
            }
            "azure" => {
                let url = build_azure_url(&self.config)?;
                self.generate_openai_like(&url, system, user, images, false)
                    .await
            }
            "ollama" => {
                let url = build_ollama_url(&self.config.ollama_url);
                self.generate_openai_like(&url, system, user, images, true)
                    .await
            }
            "custom" if self.config.api_mode.as_deref() == Some("openai_responses") => {
                self.generate_openai_responses(system, user, images).await
            }
            "custom" if self.config.api_mode.as_deref() == Some("anthropic_messages") => {
                let url = build_anthropic_url(&self.config.custom_endpoint);
                self.generate_anthropic_like(&url, system, user, images)
                    .await
            }
            "custom" => {
                let url = build_custom_openai_url(&self.config);
                self.generate_openai_like(&url, system, user, images, !is_azure_endpoint(&url))
                    .await
            }
            "anthropic" => {
                self.generate_anthropic_like(
                    "https://api.anthropic.com/v1/messages",
                    system,
                    user,
                    images,
                )
                .await
            }
            "minimax" => {
                if !images.is_empty() {
                    return Err("MiniMax official Anthropic-compatible endpoint does not support image input. Use a vision-capable provider for image chat.".to_string());
                }
                let base = if self.config.custom_endpoint.trim().is_empty() {
                    "https://api.minimax.io/anthropic"
                } else {
                    self.config.custom_endpoint.trim()
                };
                let url = build_anthropic_url(base);
                self.generate_anthropic_like(&url, system, user, images)
                    .await
            }
            "google" => self.generate_google(system, user, images).await,
            other => Err(format!(
                "Provider '{other}' is not supported by the backend HTTP Agent yet"
            )),
        }
    }

    pub async fn generate_text_stream<F>(
        &self,
        system: &str,
        user: &str,
        images: &[AgentImage],
        mut on_delta: F,
    ) -> Result<String, String>
    where
        F: FnMut(&str) + Send,
    {
        if self.config.streaming_enabled == Some(false) {
            let text = self.generate_text(system, user, images).await?;
            on_delta(&text);
            return Ok(text);
        }
        match self.config.provider.as_str() {
            "openai" => {
                self.stream_openai_like(
                    "https://api.openai.com/v1/chat/completions",
                    system,
                    user,
                    images,
                    true,
                    on_delta,
                )
                .await
            }
            "azure" => {
                let url = build_azure_url(&self.config)?;
                self.stream_openai_like(&url, system, user, images, false, on_delta)
                    .await
            }
            "ollama" => {
                let url = build_ollama_url(&self.config.ollama_url);
                self.stream_openai_like(&url, system, user, images, true, on_delta)
                    .await
            }
            "custom" if self.config.api_mode.as_deref() == Some("openai_responses") => {
                let response = self.request_openai_responses(system, user, images, true).await?;
                let mut terminal = None;
                let mut refused = false;
                let text = collect_sse_text(response, |data| {
                    let event: Value = serde_json::from_str(data).ok()?;
                    match event.get("type")?.as_str()? {
                        "response.completed" => terminal = Some(Ok(())),
                        "response.incomplete" | "response.failed" => {
                            terminal = Some(check_openai_responses_status(&event["response"]));
                        }
                        "response.refusal.delta" | "response.refusal.done" => {
                            refused = true;
                        }
                        "response.output_text.delta" => {
                            return event.get("delta")?.as_str().map(str::to_string);
                        }
                        _ => {}
                    }
                    None
                }, on_delta).await;
                if refused {
                    return Err("OpenAI Responses request was refused".to_string());
                }
                match terminal {
                    Some(status) => status.and(text),
                    None => text.and(Err("OpenAI Responses stream did not complete".to_string())),
                }
            }
            "custom" if self.config.api_mode.as_deref() == Some("anthropic_messages") => {
                let url = build_anthropic_url(&self.config.custom_endpoint);
                self.stream_anthropic_like(&url, system, user, images, on_delta)
                    .await
            }
            "custom" => {
                let url = build_custom_openai_url(&self.config);
                self.stream_openai_like(
                    &url,
                    system,
                    user,
                    images,
                    !is_azure_endpoint(&url),
                    on_delta,
                )
                .await
            }
            "anthropic" => {
                self.stream_anthropic_like(
                    "https://api.anthropic.com/v1/messages",
                    system,
                    user,
                    images,
                    on_delta,
                )
                .await
            }
            "minimax" => {
                if !images.is_empty() {
                    return Err("MiniMax official Anthropic-compatible endpoint does not support image input. Use a vision-capable provider for image chat.".to_string());
                }
                let base = if self.config.custom_endpoint.trim().is_empty() {
                    "https://api.minimax.io/anthropic"
                } else {
                    self.config.custom_endpoint.trim()
                };
                let url = build_anthropic_url(base);
                self.stream_anthropic_like(&url, system, user, images, on_delta)
                    .await
            }
            "google" => self.stream_google(system, user, images, on_delta).await,
            _ => self.generate_text(system, user, images).await,
        }
    }

    async fn request_openai_responses(
        &self,
        system: &str,
        user: &str,
        images: &[AgentImage],
        stream: bool,
    ) -> Result<reqwest::Response, String> {
        let base = self.config.custom_endpoint.trim().trim_end_matches('/');
        let url = if base.to_ascii_lowercase().ends_with("/responses") {
            base.to_string()
        } else {
            format!("{base}/responses")
        };
        let mut parts = vec![json!({ "type": "input_text", "text": user })];
        for image in images {
            parts.push(json!({
                "type": "input_image",
                "image_url": format!("data:{};base64,{}", image.media_type, image.data_base64),
                "detail": "auto"
            }));
        }
        let body = json!({
            "model": self.config.model,
            "input": [
                { "role": "system", "content": system },
                { "role": "user", "content": parts }
            ],
            "stream": stream,
            "store": false,
            "max_output_tokens": self.max_output_tokens()
        });
        let response = self.client.post(&url)
            .headers(openai_headers(&self.config, &url)?)
            .json(&body)
            .send().await
            .map_err(|err| format!("LLM request failed: {err}"))?;
        let status = response.status();
        if !status.is_success() {
            let text = response.text().await
                .map_err(|err| format!("Failed to read LLM response: {err}"))?;
            return Err(format!("LLM HTTP {status}: {}", trim_error_body(&text)));
        }
        Ok(response)
    }

    async fn generate_openai_responses(
        &self,
        system: &str,
        user: &str,
        images: &[AgentImage],
    ) -> Result<AgentLlmResponse, String> {
        let response = self.request_openai_responses(system, user, images, false).await?;
        let parsed: Value = response.json().await.map_err(|err| format!("Invalid LLM JSON: {err}"))?;
        check_openai_responses_status(&parsed)?;
        let content = parsed["output"].as_array().into_iter().flatten()
            .filter(|item| item["type"].as_str() == Some("message"))
            .flat_map(|item| item["content"].as_array().into_iter().flatten())
            .filter(|part| part["type"].as_str() == Some("output_text"))
            .filter_map(|part| part["text"].as_str())
            .collect::<String>();
        if content.trim().is_empty() {
            return Err("LLM response did not contain assistant content".to_string());
        }
        Ok(AgentLlmResponse::from_payload(content.trim().to_string(), &parsed))
    }

    fn openai_like_body(
        &self,
        system: &str,
        user: &str,
        images: &[AgentImage],
        include_model: bool,
        stream: bool,
    ) -> Value {
        let user_content = openai_user_content(user, images);
        let mut body = json!({
            "messages": [
                { "role": "system", "content": system },
                { "role": "user", "content": user_content }
            ],
            "stream": stream,
            "max_tokens": self.max_output_tokens()
        });
        if include_model {
            body["model"] = Value::String(self.config.model.clone());
        }
        adapt_openai_strict_completion_body(&mut body, &self.config);
        apply_openai_reasoning(&mut body, &self.config);
        // 只在已确认支持 JSON 模式的 DeepSeek 官方结构化请求中启用，
        // 普通聊天及未知兼容网关继续使用原协议。
        if self.json_output_enabled() {
            body["response_format"] = json!({ "type": "json_object" });
        }
        body
    }

    async fn generate_openai_like(
        &self,
        url: &str,
        system: &str,
        user: &str,
        images: &[AgentImage],
        include_model: bool,
    ) -> Result<AgentLlmResponse, String> {
        let body = self.openai_like_body(system, user, images, include_model, false);

        let response = self
            .client
            .post(url)
            .headers(openai_headers(&self.config, url)?)
            .json(&body)
            .send()
            .await
            .map_err(|err| format!("LLM request failed: {err}"))?;
        let status = response.status();
        let text = response
            .text()
            .await
            .map_err(|err| format!("Failed to read LLM response: {err}"))?;
        if !status.is_success() {
            return Err(format!("LLM HTTP {status}: {}", trim_error_body(&text)));
        }
        let parsed: Value =
            serde_json::from_str(&text).map_err(|err| format!("Invalid LLM JSON: {err}"))?;
        self.ensure_complete_response(&parsed)?;
        let content = parsed
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|choices| choices.first())
            .and_then(|choice| choice.get("message"))
            .and_then(|message| message.get("content"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if content.is_empty() {
            return Err("LLM response did not contain assistant content".to_string());
        }
        Ok(AgentLlmResponse::from_payload(content, &parsed))
    }

    async fn stream_openai_like<F>(
        &self,
        url: &str,
        system: &str,
        user: &str,
        images: &[AgentImage],
        include_model: bool,
        on_delta: F,
    ) -> Result<String, String>
    where
        F: FnMut(&str) + Send,
    {
        let body = self.openai_like_body(system, user, images, include_model, true);
        let response = self
            .client
            .post(url)
            .headers(openai_headers(&self.config, url)?)
            .json(&body)
            .send()
            .await
            .map_err(|err| format!("LLM request failed: {err}"))?;
        collect_sse_text(response, parse_openai_delta, on_delta).await
    }

    fn anthropic_like_body(
        &self,
        system: &str,
        user: &str,
        images: &[AgentImage],
        stream: bool,
    ) -> Value {
        let mut body = json!({
            "model": self.config.model,
            "system": [{ "type": "text", "text": system, "cache_control": { "type": "ephemeral" } }],
            "messages": [{ "role": "user", "content": anthropic_user_content(user, images) }],
            "max_tokens": self.max_output_tokens(),
        });
        if stream {
            body["stream"] = Value::Bool(true);
        }
        apply_anthropic_reasoning(&mut body, &self.config);
        body
    }

    async fn generate_anthropic_like(
        &self,
        url: &str,
        system: &str,
        user: &str,
        images: &[AgentImage],
    ) -> Result<AgentLlmResponse, String> {
        let body = self.anthropic_like_body(system, user, images, false);

        let response = self
            .client
            .post(url)
            .headers(anthropic_headers(&self.config, url)?)
            .json(&body)
            .send()
            .await
            .map_err(|err| format!("LLM request failed: {err}"))?;
        let status = response.status();
        let text = response
            .text()
            .await
            .map_err(|err| format!("Failed to read LLM response: {err}"))?;
        if !status.is_success() {
            return Err(format!("LLM HTTP {status}: {}", trim_error_body(&text)));
        }
        let parsed: Value =
            serde_json::from_str(&text).map_err(|err| format!("Invalid LLM JSON: {err}"))?;
        self.ensure_complete_response(&parsed)?;
        let content = parsed
            .get("content")
            .and_then(Value::as_array)
            .map(|blocks| {
                blocks
                    .iter()
                    .filter_map(|block| {
                        if block.get("type").and_then(Value::as_str) == Some("text") {
                            block.get("text").and_then(Value::as_str)
                        } else {
                            None
                        }
                    })
                    .collect::<Vec<_>>()
                    .join("")
            })
            .unwrap_or_default()
            .trim()
            .to_string();
        if content.is_empty() {
            return Err("LLM response did not contain assistant content".to_string());
        }
        Ok(AgentLlmResponse::from_payload(content, &parsed))
    }

    async fn stream_anthropic_like<F>(
        &self,
        url: &str,
        system: &str,
        user: &str,
        images: &[AgentImage],
        on_delta: F,
    ) -> Result<String, String>
    where
        F: FnMut(&str) + Send,
    {
        let body = self.anthropic_like_body(system, user, images, true);
        let response = self
            .client
            .post(url)
            .headers(anthropic_headers(&self.config, url)?)
            .json(&body)
            .send()
            .await
            .map_err(|err| format!("LLM request failed: {err}"))?;
        collect_sse_text(response, parse_anthropic_delta, on_delta).await
    }

    fn google_body(&self, system: &str, user: &str, images: &[AgentImage]) -> Value {
        let mut parts = vec![json!({ "text": user })];
        for image in images {
            parts.push(json!({
                "inlineData": {
                    "mimeType": image.media_type,
                    "data": image.data_base64
                }
            }));
        }
        let mut body = json!({
            "systemInstruction": {
                "parts": [{ "text": system }]
            },
            "contents": [{
                "role": "user",
                "parts": parts
            }],
            "generationConfig": {
                "maxOutputTokens": self.max_output_tokens()
            }
        });
        apply_google_reasoning(&mut body, &self.config);
        body
    }

    async fn generate_google(
        &self,
        system: &str,
        user: &str,
        images: &[AgentImage],
    ) -> Result<AgentLlmResponse, String> {
        let encoded_model = url_encode_path_segment(&self.config.model);
        let url = format!(
            "https://generativelanguage.googleapis.com/v1beta/models/{encoded_model}:generateContent"
        );
        let body = self.google_body(system, user, images);

        let response = self
            .client
            .post(url)
            .headers(google_headers(&self.config)?)
            .json(&body)
            .send()
            .await
            .map_err(|err| format!("LLM request failed: {err}"))?;
        let status = response.status();
        let text = response
            .text()
            .await
            .map_err(|err| format!("Failed to read LLM response: {err}"))?;
        if !status.is_success() {
            return Err(format!("LLM HTTP {status}: {}", trim_error_body(&text)));
        }
        let parsed: Value =
            serde_json::from_str(&text).map_err(|err| format!("Invalid LLM JSON: {err}"))?;
        self.ensure_complete_response(&parsed)?;
        let content = parsed
            .get("candidates")
            .and_then(Value::as_array)
            .and_then(|candidates| candidates.first())
            .and_then(|candidate| candidate.get("content"))
            .and_then(|content| content.get("parts"))
            .and_then(Value::as_array)
            .map(|parts| {
                parts
                    .iter()
                    .filter_map(|part| part.get("text").and_then(Value::as_str))
                    .collect::<Vec<_>>()
                    .join("")
            })
            .unwrap_or_default()
            .trim()
            .to_string();
        if content.is_empty() {
            return Err("LLM response did not contain assistant content".to_string());
        }
        Ok(AgentLlmResponse::from_payload(content, &parsed))
    }

    async fn stream_google<F>(
        &self,
        system: &str,
        user: &str,
        images: &[AgentImage],
        on_delta: F,
    ) -> Result<String, String>
    where
        F: FnMut(&str) + Send,
    {
        let encoded_model = url_encode_path_segment(&self.config.model);
        let url = format!(
            "https://generativelanguage.googleapis.com/v1beta/models/{encoded_model}:streamGenerateContent?alt=sse"
        );
        let body = self.google_body(system, user, images);
        let response = self
            .client
            .post(url)
            .headers(google_headers(&self.config)?)
            .json(&body)
            .send()
            .await
            .map_err(|err| format!("LLM request failed: {err}"))?;
        collect_sse_text(response, parse_google_delta, on_delta).await
    }

    pub fn json_output_enabled(&self) -> bool {
        self.structured_output && self.config.provider == "custom" && is_deepseek_endpoint(&self.config)
    }

    pub fn structured_task_config(&self, max_tokens: u32) -> Self {
        let mut config = self.config.clone();
        // Agent protocol calls need compact machine-readable output. Let
        // provider adapters translate "off" only where a supported wire-level
        // control exists; generic gateways continue to receive no extra field.
        config.reasoning = Some(LlmReasoningConfig {
            mode: Some("off".to_string()),
            budget_tokens: None,
        });
        // 结构化任务预算作为最低值，不覆盖调用方显式指定的更高输出预算。
        config.max_tokens = Some(config.max_tokens.unwrap_or(0).max(max_tokens));
        Self {
            config,
            client: self.client.clone(),
            structured_output: true,
        }
    }

    /// 在文本进入工具协议解析前识别供应商明确标记的截断，避免接受部分写入内容。
    fn ensure_complete_response(&self, response: &Value) -> Result<(), String> {
        let reason = response.pointer("/choices/0/finish_reason")
            .or_else(|| response.get("stop_reason"))
            .or_else(|| response.pointer("/candidates/0/finishReason"))
            .and_then(Value::as_str).unwrap_or_default();
        if ["length", "max_tokens", "max_output_tokens"].iter()
            .any(|value| reason.eq_ignore_ascii_case(value))
        {
            return Err(format!(
                "模型输出被截断：finish_reason={reason}, max_tokens={}。未将这次部分输出交给工具执行；请缩短单次输出或按文件分步处理。",
                self.max_output_tokens()
            ));
        }
        Ok(())
    }

    fn max_output_tokens(&self) -> u32 {
        self.config
            .max_tokens
            .unwrap_or(DEFAULT_MAX_TOKENS)
            .max(256)
    }
}

fn openai_headers(config: &LlmConfig, url: &str) -> Result<HeaderMap, String> {
    let mut headers = custom_headers(config)?;
    headers.insert("Content-Type", HeaderValue::from_static("application/json"));
    let key = config.api_key.trim();
    if !key.is_empty() {
        if is_azure_endpoint(url) {
            headers.insert(
                "api-key",
                HeaderValue::from_str(key)
                    .map_err(|err| format!("Invalid API key header: {err}"))?,
            );
        } else {
            headers.insert(
                "Authorization",
                HeaderValue::from_str(&format!("Bearer {key}"))
                    .map_err(|err| format!("Invalid authorization header: {err}"))?,
            );
        }
    }
    Ok(headers)
}

fn anthropic_headers(config: &LlmConfig, url: &str) -> Result<HeaderMap, String> {
    let mut headers = custom_headers(config)?;
    headers.insert("Content-Type", HeaderValue::from_static("application/json"));
    headers.insert(
        "anthropic-version",
        HeaderValue::from_static(ANTHROPIC_VERSION),
    );
    let key = config.api_key.trim();
    if !key.is_empty() {
        let (name, value) = if requires_bearer_auth(url) {
            headers.remove("x-api-key");
            (AUTHORIZATION, format!("Bearer {key}"))
        } else {
            (HeaderName::from_static("x-api-key"), key.to_string())
        };
        headers.insert(
            name,
            HeaderValue::from_str(&value)
                .map_err(|err| format!("Invalid API key header: {err}"))?,
        );
    }
    Ok(headers)
}

fn google_headers(config: &LlmConfig) -> Result<HeaderMap, String> {
    let mut headers = custom_headers(config)?;
    headers.insert("Content-Type", HeaderValue::from_static("application/json"));
    if !config.api_key.trim().is_empty() {
        headers.insert(
            "x-goog-api-key",
            HeaderValue::from_str(config.api_key.trim())
                .map_err(|err| format!("Invalid API key header: {err}"))?,
        );
    }
    Ok(headers)
}

fn custom_headers(config: &LlmConfig) -> Result<HeaderMap, String> {
    let mut headers = HeaderMap::new();
    for (name, value) in &config.custom_headers {
        let name = HeaderName::from_bytes(name.trim().as_bytes())
            .map_err(|err| format!("Invalid custom header name '{name}': {err}"))?;
        let value = HeaderValue::from_str(value.trim())
            .map_err(|err| format!("Invalid custom header value for '{name}': {err}"))?;
        headers.insert(name, value);
    }
    Ok(headers)
}

fn openai_user_content(user: &str, images: &[AgentImage]) -> Value {
    if images.is_empty() {
        return Value::String(user.to_string());
    }
    let mut blocks = vec![json!({ "type": "text", "text": user })];
    for image in images {
        blocks.push(json!({
            "type": "image_url",
            "image_url": {
                "url": format!("data:{};base64,{}", image.media_type, image.data_base64)
            }
        }));
    }
    Value::Array(blocks)
}

fn anthropic_user_content(user: &str, images: &[AgentImage]) -> Value {
    let mut user_content = vec![json!({ "type": "text", "text": user })];
    for image in images {
        user_content.push(json!({
            "type": "image",
            "source": {
                "type": "base64",
                "media_type": image.media_type,
                "data": image.data_base64
            }
        }));
    }
    Value::Array(user_content)
}

fn check_openai_responses_status(response: &Value) -> Result<(), String> {
    if response["status"].as_str() == Some("completed") {
        return Ok(());
    }
    let reason = response.pointer("/incomplete_details/reason")
        .or_else(|| response.pointer("/error/message"))
        .or_else(|| response.get("status"))
        .and_then(Value::as_str)
        .unwrap_or("missing status");
    Err(format!("OpenAI Responses request did not complete: {reason}"))
}

async fn collect_sse_text<F>(
    response: reqwest::Response,
    mut parse_delta: impl FnMut(&str) -> Option<String>,
    mut on_delta: F,
) -> Result<String, String>
where
    F: FnMut(&str) + Send,
{
    let status = response.status();
    if !status.is_success() {
        let text = response
            .text()
            .await
            .map_err(|err| format!("Failed to read LLM response: {err}"))?;
        return Err(format!("LLM HTTP {status}: {}", trim_error_body(&text)));
    }

    let mut full = String::new();
    let mut buffer = Vec::<u8>::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|err| format!("LLM stream failed: {err}"))?;
        collect_sse_chunk_bytes(&mut buffer, &chunk, &mut parse_delta, &mut on_delta, &mut full);
    }
    if !buffer.iter().all(|byte| byte.is_ascii_whitespace()) {
        collect_sse_line_bytes(&buffer, &mut parse_delta, &mut on_delta, &mut full);
    }
    if full.trim().is_empty() {
        return Err("LLM response did not contain assistant content".to_string());
    }
    Ok(full.trim().to_string())
}

fn collect_sse_chunk_bytes<F>(
    buffer: &mut Vec<u8>,
    chunk: &[u8],
    mut parse_delta: impl FnMut(&str) -> Option<String>,
    on_delta: &mut F,
    full: &mut String,
) where
    F: FnMut(&str) + Send,
{
    buffer.extend_from_slice(chunk);
    while let Some(newline) = buffer.iter().position(|byte| *byte == b'\n') {
        let mut line = buffer.drain(..=newline).collect::<Vec<_>>();
        if line.last() == Some(&b'\n') {
            line.pop();
        }
        if line.last() == Some(&b'\r') {
            line.pop();
        }
        collect_sse_line_bytes(&line, &mut parse_delta, on_delta, full);
    }
}

fn collect_sse_line_bytes<F>(
    line: &[u8],
    parse_delta: impl FnMut(&str) -> Option<String>,
    on_delta: &mut F,
    full: &mut String,
) where
    F: FnMut(&str) + Send,
{
    let line = String::from_utf8_lossy(line);
    collect_sse_line(line.trim(), parse_delta, on_delta, full);
}

fn collect_sse_line<F>(
    line: &str,
    mut parse_delta: impl FnMut(&str) -> Option<String>,
    on_delta: &mut F,
    full: &mut String,
) where
    F: FnMut(&str) + Send,
{
    let Some(data) = line.strip_prefix("data:") else {
        return;
    };
    let data = data.trim();
    if data == "[DONE]" || data.is_empty() {
        return;
    }
    if let Some(delta) = parse_delta(data) {
        if !delta.is_empty() {
            on_delta(&delta);
            full.push_str(&delta);
        }
    }
}

fn parse_openai_delta(data: &str) -> Option<String> {
    let parsed: Value = serde_json::from_str(data).ok()?;
    parsed
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|choices| choices.first())
        .and_then(|choice| choice.get("delta").or_else(|| choice.get("message")))
        .and_then(|message| message.get("content"))
        .and_then(Value::as_str)
        .map(str::to_string)
}

fn parse_anthropic_delta(data: &str) -> Option<String> {
    let parsed: Value = serde_json::from_str(data).ok()?;
    if parsed.get("type").and_then(Value::as_str) == Some("content_block_delta") {
        return parsed
            .get("delta")
            .and_then(|delta| delta.get("text"))
            .and_then(Value::as_str)
            .map(str::to_string);
    }
    None
}

fn parse_google_delta(data: &str) -> Option<String> {
    let parsed: Value = serde_json::from_str(data).ok()?;
    parsed
        .get("candidates")
        .and_then(Value::as_array)
        .and_then(|candidates| candidates.first())
        .and_then(|candidate| candidate.get("content"))
        .and_then(|content| content.get("parts"))
        .and_then(Value::as_array)
        .map(|parts| {
            parts
                .iter()
                .filter_map(|part| part.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("")
        })
        .filter(|text| !text.is_empty())
}

fn build_ollama_url(base: &str) -> String {
    let mut base = base.trim().trim_end_matches('/').to_string();
    if base.to_ascii_lowercase().ends_with("/v1/chat/completions") {
        base.truncate(base.len() - "/v1/chat/completions".len());
    } else if base.to_ascii_lowercase().ends_with("/v1") {
        base.truncate(base.len() - "/v1".len());
    }
    format!("{base}/v1/chat/completions")
}

fn build_custom_openai_url(config: &LlmConfig) -> String {
    let base = config.custom_endpoint.trim().trim_end_matches('/');
    if is_azure_endpoint(base) {
        return build_azure_url(config).unwrap_or_else(|_| base.to_string());
    }
    if base.to_ascii_lowercase().ends_with("/chat/completions") {
        base.to_string()
    } else {
        format!("{base}/chat/completions")
    }
}

fn build_azure_url(config: &LlmConfig) -> Result<String, String> {
    let endpoint = config.custom_endpoint.trim().trim_end_matches('/');
    if endpoint.is_empty() {
        return Err("Azure endpoint is required".to_string());
    }
    let api_version = config
        .azure_api_version
        .as_deref()
        .filter(|v| !v.trim().is_empty())
        .unwrap_or(AZURE_OPENAI_API_VERSION);
    if endpoint
        .to_ascii_lowercase()
        .contains("/openai/deployments/")
    {
        let sep = if endpoint.contains('?') { '&' } else { '?' };
        return Ok(format!("{endpoint}{sep}api-version={api_version}"));
    }
    Ok(format!(
        "{endpoint}/openai/deployments/{}/chat/completions?api-version={api_version}",
        url_encode_path_segment(&config.model)
    ))
}

fn build_anthropic_url(base: &str) -> String {
    let normalized = normalize_minimax_anthropic_base(base.trim());
    let base = normalized.trim_end_matches('/');
    if base.to_ascii_lowercase().ends_with("/v1/messages") {
        base.to_string()
    } else if base.to_ascii_lowercase().ends_with("/v1") {
        format!("{base}/messages")
    } else {
        format!("{base}/v1/messages")
    }
}

fn normalize_minimax_anthropic_base(base: &str) -> String {
    let Ok(mut parsed) = reqwest::Url::parse(base) else {
        return base.to_string();
    };
    let Some(host) = parsed.host_str().map(str::to_ascii_lowercase) else {
        return base.to_string();
    };
    if !matches!(host.as_str(), "api.minimax.io" | "api.minimaxi.com") {
        return base.to_string();
    }

    let path = parsed.path().trim_end_matches('/');
    let version = path
        .strip_prefix("/v")
        .map(|value| value.strip_suffix("/messages").unwrap_or(value));
    let is_generic_messages = version.is_some_and(|value| {
        !value.is_empty() && value.chars().all(|character| character.is_ascii_digit())
    });
    let is_bare_or_generic_messages = path.is_empty() || path == "/" || is_generic_messages;
    if !is_bare_or_generic_messages {
        return base.to_string();
    }

    parsed.set_path("/anthropic");
    parsed.set_query(None);
    parsed.set_fragment(None);
    parsed.to_string().trim_end_matches('/').to_string()
}

fn is_azure_endpoint(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower.contains(".openai.azure.com") || lower.contains("/openai/deployments/")
}

fn requires_bearer_auth(url: &str) -> bool {
    reqwest::Url::parse(url)
        .ok()
        .and_then(|parsed| {
            let host = parsed.host_str()?.to_ascii_lowercase();
            let path = parsed.path().trim_end_matches('/').to_ascii_lowercase();
            Some((host, path))
        })
        .is_some_and(|(host, path)| {
            matches!(host.as_str(), "api.minimax.io" | "api.minimaxi.com")
                && path.starts_with("/anthropic")
                || host == "coding.dashscope.aliyuncs.com" && path.starts_with("/apps/anthropic")
                || host == "token-plan-cn.xiaomimimo.com" && path.starts_with("/anthropic")
                || host == "api.kimi.com" && path.starts_with("/coding")
                || matches!(host.as_str(), "api.moonshot.ai" | "api.moonshot.cn")
                    && path.starts_with("/anthropic")
        })
}

fn is_deepseek_endpoint(config: &LlmConfig) -> bool {
    reqwest::Url::parse(&config.custom_endpoint).ok().is_some_and(|url| {
        matches!(url.host_str(), Some("api.deepseek.com" | "api.deepseek.cn"))
    })
}

fn supports_deepseek_thinking_param(config: &LlmConfig) -> bool {
    let model = config.model.to_ascii_lowercase().replace('_', "-");
    model.contains("deepseek-v4")
}

/// 仅识别已知支持思考开关的 Ark Seed 2.x，未知兼容网关继续沿用原协议。
fn supports_ark_thinking_param(config: &LlmConfig) -> bool {
    let model = config.model.to_ascii_lowercase().replace('.', "-");
    config.provider == "custom"
        && ["doubao-seed-2-0-", "doubao-seed-2-1-"].iter().any(|prefix| model.starts_with(prefix))
        && reqwest::Url::parse(&config.custom_endpoint).ok().is_some_and(|url| {
            url.host_str() == Some("ark.cn-beijing.volces.com")
        })
}

/// 智谱官方 GLM-5.3 系列必须开启思考；关闭意图只能映射为最低推理档位。
/// 参数依据：https://docs.bigmodel.cn/cn/guide/capabilities/thinking
fn supports_bigmodel_forced_thinking(config: &LlmConfig) -> bool {
    config.provider == "custom"
        && matches!(config.model.trim().to_ascii_lowercase().as_str(),
            "glm-5.3" | "glm-5.3-flash" | "glm-5.3-flashx")
        && reqwest::Url::parse(&config.custom_endpoint).ok().is_some_and(|url| {
            url.host_str() == Some("open.bigmodel.cn")
        })
}

fn apply_openai_reasoning(body: &mut Value, config: &LlmConfig) {
    let Some(reasoning) = config.reasoning.as_ref() else {
        return;
    };
    if supports_bigmodel_forced_thinking(config) {
        let effort = match reasoning.mode.as_deref() {
            Some("off" | "low") => "low",
            Some("medium" | "high") => "high",
            Some("max") => "max",
            _ => return,
        };
        body["thinking"] = json!({ "type": "enabled" });
        body["reasoning_effort"] = json!(effort);
        return;
    }
    if supports_ark_thinking_param(config) {
        if reasoning.mode.as_deref() == Some("off") {
            body["thinking"] = json!({ "type": "disabled" });
        }
        return;
    }
    if is_deepseek_endpoint(config) && supports_deepseek_thinking_param(config) {
        if reasoning.mode.as_deref() == Some("off") {
            body["thinking"] = json!({ "type": "disabled" });
        }
        return;
    }
    if config.provider == "ollama" {
        match reasoning.mode.as_deref() {
            Some("off") => body["reasoning_effort"] = Value::String("none".to_string()),
            Some("low" | "medium" | "high") => {
                body["reasoning_effort"] =
                    Value::String(reasoning.mode.clone().unwrap_or_default());
            }
            Some("max") => body["reasoning_effort"] = Value::String("high".to_string()),
            _ => {}
        }
        return;
    }
    // Generic OpenAI-compatible gateways do not promise support for OpenAI's
    // private reasoning fields. The frontend follows the same omission rule.
    if config.provider != "openai" && config.provider != "azure" {
        return;
    }
    if !is_openai_reasoning_model(config) {
        return;
    }
    match reasoning.mode.as_deref() {
        Some("off") => {}
        Some("low" | "medium" | "high") => {
            body["reasoning_effort"] = Value::String(reasoning.mode.clone().unwrap_or_default());
        }
        _ => {}
    }
}

fn adapt_openai_strict_completion_body(body: &mut Value, config: &LlmConfig) {
    let custom_azure = config.provider == "custom" && is_azure_endpoint(&config.custom_endpoint);
    let strict_model = is_openai_reasoning_model(config)
        || (custom_azure && config.azure_model_family.as_deref() == Some("gpt5"));
    if !strict_model || (config.provider != "openai" && config.provider != "azure" && !custom_azure)
    {
        return;
    }
    if let Some(max_tokens) = body
        .as_object_mut()
        .and_then(|value| value.remove("max_tokens"))
    {
        body["max_completion_tokens"] = max_tokens;
    }
}

fn apply_anthropic_reasoning(body: &mut Value, config: &LlmConfig) {
    let Some(reasoning) = config.reasoning.as_ref() else {
        return;
    };
    if config.provider != "anthropic" {
        return;
    }
    if reasoning.mode.as_deref() == Some("off") {
        return;
    }
    let Some(budget) = reasoning_budget(reasoning) else {
        return;
    };
    if is_claude_46_or_later(&config.model) {
        let effort = match reasoning.mode.as_deref() {
            Some("low") => "low",
            Some("medium") => "medium",
            Some("max") => "max",
            _ => "high",
        };
        body["thinking"] = json!({ "type": "adaptive" });
        body["output_config"] = json!({ "effort": effort });
        return;
    }
    body["thinking"] = json!({ "type": "enabled", "budget_tokens": budget });
    let min_tokens = budget.saturating_add(1024).max(DEFAULT_MAX_TOKENS);
    body["max_tokens"] = Value::from(min_tokens);
}

fn apply_google_reasoning(body: &mut Value, config: &LlmConfig) {
    let Some(reasoning) = config.reasoning.as_ref() else {
        return;
    };
    if reasoning.mode.as_deref() == Some("off") {
        if is_gemini_thinking_required(&config.model) {
            return;
        }
        body["generationConfig"]["thinkingConfig"] = json!({ "thinkingBudget": 0 });
        return;
    }
    if is_gemini_3(&config.model) && reasoning_budget(reasoning).is_some() {
        let level = match reasoning.mode.as_deref() {
            Some("low") => "low",
            Some("medium") => "medium",
            _ => "high",
        };
        body["generationConfig"]["thinkingConfig"] = json!({ "thinkingLevel": level });
        return;
    }
    if let Some(budget) = reasoning_budget(reasoning) {
        body["generationConfig"]["thinkingConfig"] = json!({ "thinkingBudget": budget });
    }
}

fn is_claude_46_or_later(model: &str) -> bool {
    let lower = model.to_ascii_lowercase();
    ["claude-opus-4-", "claude-sonnet-4-", "claude-haiku-4-"]
        .iter()
        .find_map(|prefix| lower.strip_prefix(prefix))
        .and_then(|tail| tail.split(['-', '_', '.']).next())
        .and_then(|version| version.parse::<u32>().ok())
        .is_some_and(|version| version >= 6)
}

fn is_openai_reasoning_model(config: &LlmConfig) -> bool {
    if config.provider == "azure" && config.azure_model_family.as_deref() == Some("gpt5") {
        return true;
    }
    let lower = config.model.to_ascii_lowercase();
    lower.starts_with("gpt-5")
        || lower
            .strip_prefix('o')
            .and_then(|tail| tail.chars().next())
            .is_some_and(|first| first.is_ascii_digit())
}

fn is_gemini_3(model: &str) -> bool {
    let lower = model.to_ascii_lowercase();
    lower.starts_with("gemini-3-")
        || lower.starts_with("gemini-3.")
        || lower.starts_with("gemini_3_")
        || lower.starts_with("gemini_3.")
}

fn is_gemini_thinking_required(model: &str) -> bool {
    let lower = model.to_ascii_lowercase();
    lower.starts_with("gemini-2.5-pro") || is_gemini_3(model)
}

fn reasoning_budget(reasoning: &LlmReasoningConfig) -> Option<u32> {
    match reasoning.mode.as_deref() {
        Some("custom") => reasoning.budget_tokens,
        Some("low") => Some(1024),
        Some("medium") => Some(4096),
        Some("high" | "max") => Some(8192),
        _ => None,
    }
}

fn trim_error_body(text: &str) -> String {
    const MAX: usize = 800;
    let trimmed = text.trim();
    if trimmed.chars().count() <= MAX {
        trimmed.to_string()
    } else {
        format!("{}...", trimmed.chars().take(MAX).collect::<String>())
    }
}

fn url_encode_path_segment(value: &str) -> String {
    value
        .bytes()
        .flat_map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                vec![byte as char]
            }
            _ => format!("%{byte:02X}").chars().collect(),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(provider: &str) -> LlmConfig {
        LlmConfig {
            provider: provider.to_string(),
            api_key: "key".to_string(),
            model: "model/name".to_string(),
            ollama_url: "http://localhost:11434/v1".to_string(),
            custom_endpoint: "https://example.com/v1".to_string(),
            azure_api_version: None,
            azure_model_family: None,
            api_mode: None,
            reasoning: None,
            max_tokens: None,
            max_context_size: None,
            custom_headers: BTreeMap::new(),
            streaming_enabled: None,
        }
    }

    #[test]
    fn custom_headers_are_validated_and_required_auth_wins_case_insensitively() {
        let mut config = config("openai");
        config
            .custom_headers
            .insert("X-Tenant-ID".into(), "team-a".into());
        config
            .custom_headers
            .insert("authorization".into(), "Custom secret".into());
        let headers =
            openai_headers(&config, "https://api.openai.com/v1/chat/completions").unwrap();
        assert_eq!(headers.get("x-tenant-id").unwrap(), "team-a");
        assert_eq!(headers.get("authorization").unwrap(), "Bearer key");

        config
            .custom_headers
            .insert("X-Bad".into(), "ok\r\nInjected: yes".into());
        assert!(custom_headers(&config).is_err());
    }

    #[test]
    fn minimax_anthropic_endpoint_uses_bearer_auth_without_panicking() {
        let mut config = config("custom");
        config
            .custom_headers
            .insert("authorization".into(), "Custom secret".into());
        config
            .custom_headers
            .insert("x-api-key".into(), "Stale secret".into());

        let headers =
            anthropic_headers(&config, "https://api.minimaxi.com/anthropic/v1/messages").unwrap();

        assert_eq!(headers.get("authorization").unwrap(), "Bearer key");
        assert!(headers.get("x-api-key").is_none());
        assert_eq!(headers.get("anthropic-version").unwrap(), ANTHROPIC_VERSION);

        let default_host =
            anthropic_headers(&config, "https://api.minimax.io/anthropic/v1/messages").unwrap();
        assert_eq!(default_host.get("authorization").unwrap(), "Bearer key");
    }

    #[test]
    fn standard_anthropic_endpoint_uses_api_key_header() {
        let mut config = config("anthropic");
        config
            .custom_headers
            .insert("authorization".into(), "Stale secret".into());
        let headers = anthropic_headers(&config, "https://api.anthropic.com/v1/messages").unwrap();

        assert_eq!(headers.get("x-api-key").unwrap(), "key");
        assert_eq!(headers.get("authorization").unwrap(), "Stale secret");
        assert_eq!(headers.get("anthropic-version").unwrap(), ANTHROPIC_VERSION);
    }

    #[test]
    fn minimax_auth_detection_only_matches_the_request_host() {
        let config = config("custom");
        let headers = anthropic_headers(
            &config,
            "https://gateway.example.com/minimax.io/anthropic/v1/messages",
        )
        .unwrap();

        assert_eq!(headers.get("x-api-key").unwrap(), "key");
        assert!(headers.get("authorization").is_none());
    }

    #[test]
    fn anthropic_bearer_detection_matches_frontend_provider_endpoints() {
        let config = config("custom");
        for url in [
            "https://coding.dashscope.aliyuncs.com/apps/anthropic/v1/messages",
            "https://token-plan-cn.xiaomimimo.com/anthropic/v1/messages",
            "https://api.kimi.com/coding/v1/messages",
            "https://api.moonshot.ai/anthropic/v1/messages",
            "https://api.moonshot.cn/anthropic/v1/messages",
        ] {
            let headers = anthropic_headers(&config, url).unwrap();
            assert_eq!(headers.get("authorization").unwrap(), "Bearer key", "{url}");
            assert!(headers.get("x-api-key").is_none(), "{url}");
        }
    }

    #[test]
    fn ollama_url_normalizes_common_endpoint_shapes() {
        assert_eq!(
            build_ollama_url("http://localhost:11434"),
            "http://localhost:11434/v1/chat/completions"
        );
        assert_eq!(
            build_ollama_url("http://localhost:11434/v1"),
            "http://localhost:11434/v1/chat/completions"
        );
        assert_eq!(
            build_ollama_url("http://localhost:11434/v1/chat/completions"),
            "http://localhost:11434/v1/chat/completions"
        );
    }

    #[test]
    fn anthropic_url_normalizes_messages_endpoint() {
        assert_eq!(
            build_anthropic_url("https://api.anthropic.com"),
            "https://api.anthropic.com/v1/messages"
        );
        assert_eq!(
            build_anthropic_url("https://api.anthropic.com/v1"),
            "https://api.anthropic.com/v1/messages"
        );
        assert_eq!(
            build_anthropic_url("https://api.anthropic.com/v1/messages"),
            "https://api.anthropic.com/v1/messages"
        );
    }

    #[test]
    fn anthropic_url_normalizes_bare_minimax_hosts() {
        assert_eq!(
            build_anthropic_url("https://api.minimax.io"),
            "https://api.minimax.io/anthropic/v1/messages"
        );
        assert_eq!(
            build_anthropic_url("https://api.minimaxi.com/v1/messages"),
            "https://api.minimaxi.com/anthropic/v1/messages"
        );
    }

    #[test]
    fn azure_url_uses_model_as_deployment_name() {
        let mut cfg = config("azure");
        cfg.custom_endpoint = "https://resource.openai.azure.com".to_string();
        cfg.model = "my deployment".to_string();
        assert_eq!(
            build_azure_url(&cfg).unwrap(),
            "https://resource.openai.azure.com/openai/deployments/my%20deployment/chat/completions?api-version=2024-10-21"
        );
    }

    #[test]
    fn usability_matches_existing_provider_requirements() {
        assert!(config("openai").is_usable_for_backend_http());
        assert!(config("anthropic").is_usable_for_backend_http());
        assert!(config("custom").is_usable_for_backend_http());
        assert!(config("ollama").is_usable_for_backend_http());
        assert!(!config("claude-code").is_usable_for_backend_http());
        let mut missing_key = config("openai");
        missing_key.api_key.clear();
        assert!(!missing_key.is_usable_for_backend_http());
    }

    #[test]
    fn llm_config_parses_existing_app_state_shape() {
        let cfg: LlmConfig = serde_json::from_value(json!({
            "provider": "custom",
            "apiKey": "key",
            "model": "model",
            "ollamaUrl": "",
            "customEndpoint": "https://example.com/v1",
            "apiMode": "anthropic_messages",
            "reasoning": {
                "mode": "custom",
                "budgetTokens": 4096
            }
        }))
        .unwrap();

        assert_eq!(cfg.api_key, "key");
        assert_eq!(cfg.api_mode.as_deref(), Some("anthropic_messages"));
        assert_eq!(
            cfg.reasoning.as_ref().and_then(|r| r.budget_tokens),
            Some(4096)
        );
        assert_eq!(cfg.max_tokens, None);
        assert_eq!(cfg.streaming_enabled, None);

        let disabled: LlmConfig = serde_json::from_value(json!({
            "provider": "openai",
            "streamingEnabled": false
        }))
        .unwrap();
        assert_eq!(disabled.streaming_enabled, Some(false));
    }

    #[test]
    fn trim_error_body_is_utf8_safe() {
        let long = "错误".repeat(600);
        let trimmed = trim_error_body(&long);
        assert!(trimmed.ends_with("..."));
        assert!(trimmed.is_char_boundary(trimmed.len()));
    }

    #[test]
    fn openai_reasoning_off_does_not_emit_null_field() {
        let mut body = json!({});
        let mut cfg = config("openai");
        cfg.reasoning = Some(LlmReasoningConfig {
            mode: Some("off".to_string()),
            budget_tokens: None,
        });
        apply_openai_reasoning(&mut body, &cfg);
        assert!(body.get("reasoning_effort").is_none());
    }

    #[test]
    fn structured_task_config_disables_reasoning_and_raises_output_budget() {
        let mut cfg = config("openai");
        cfg.reasoning = Some(LlmReasoningConfig {
            mode: Some("high".to_string()),
            budget_tokens: None,
        });
        let client = LlmClient::new(cfg).unwrap().structured_task_config(16_384);
        let body = client.openai_like_body("system", "user", &[], true, false);

        assert_eq!(body.get("max_tokens").and_then(Value::as_u64), Some(16_384));
        assert!(body.get("reasoning_effort").is_none());
        assert_eq!(
            client
                .config
                .reasoning
                .as_ref()
                .and_then(|value| value.mode.as_deref()),
            Some("off")
        );
    }

    /// 验证最终请求体：默认提高到 32K，同时保留调用方显式指定的更高预算。
    #[test]
    fn structured_task_output_budget_preserves_higher_explicit_configuration() {
        for (configured, expected) in [(None, 32_768), (Some(4_096), 32_768), (Some(65_536), 65_536)] {
            let mut cfg = config("openai");
            cfg.max_tokens = configured;
            let client = LlmClient::new(cfg).unwrap().structured_task_config(32_768);
            let body = client.openai_like_body("system", "user", &[], true, false);

            assert_eq!(body["max_tokens"], expected);
        }
    }

    /// 复现真实会话配置：Ark Seed 2.x 工具决策必须把关闭思考落实到请求体。
    #[test]
    fn ark_seed_structured_tasks_disable_thinking() {
        for base in ["https://ark.cn-beijing.volces.com/api/plan/v3",
            "https://ark.cn-beijing.volces.com/api/coding/v3",
            "https://ark.cn-beijing.volces.com/api/v3"] {
            for model in ["doubao-seed-2.1-lite", "Doubao-Seed-2.0-Code", "doubao-seed-2-1-lite-260915"] {
                let mut cfg = config("custom");
                cfg.custom_endpoint = base.into();
                cfg.model = model.into();
                let client = LlmClient::new(cfg).unwrap().structured_task_config(32_768);
                let body = client.openai_like_body("system", "user", &[], true, false);
                assert_eq!(body["thinking"]["type"], "disabled", "{base}: {model}");
                assert!(body.get("response_format").is_none());
            }
        }
    }

    /// 保护未知网关、其他模型和普通聊天，避免附加不兼容的供应商参数。
    #[test]
    fn ark_thinking_control_preserves_other_providers_and_chat_defaults() {
        for (base, model, structured) in [
            ("https://example.com/v1", "doubao-seed-2.1-lite", true),
            ("https://ark.cn-beijing.volces.com.example.com/api/v3", "doubao-seed-2.1-lite", true),
            ("https://ark.cn-beijing.volces.com/api/plan/v3", "GLM-5.3-Flash", true),
            ("https://ark.cn-beijing.volces.com/api/plan/v3", "doubao-seed-2.1-lite", false),
        ] {
            let mut cfg = config("custom");
            cfg.custom_endpoint = base.into();
            cfg.model = model.into();
            let client = LlmClient::new(cfg).unwrap();
            let client = if structured { client.structured_task_config(32_768) } else { client };
            let body = client.openai_like_body("system", "user", &[], true, false);
            assert!(body.get("thinking").is_none(), "{base}: {model}");
            assert!(body.get("reasoning_effort").is_none());
        }
    }

    /// 复现当前智谱配置：工具决策要求关闭思考时，强制思考模型应使用最低推理档位。
    /// 同时覆盖流式和非流式最终请求体，避免只修改内存配置而未传给供应商。
    #[test]
    fn bigmodel_glm53_structured_tasks_use_low_reasoning() {
        for base in ["https://open.bigmodel.cn/api/paas/v4", "https://open.bigmodel.cn/api/coding/paas/v4"] {
            for model in ["GLM-5.3", "GLM-5.3-Flash", "glm-5.3-flashx"] {
                for stream in [false, true] {
                    let mut cfg = config("custom");
                    cfg.custom_endpoint = base.into();
                    cfg.model = model.into();
                    let client = LlmClient::new(cfg).unwrap().structured_task_config(32_768);
                    let body = client.openai_like_body("system", "user", &[], true, stream);
                    assert_eq!(body["thinking"]["type"], "enabled", "{base}: {model}");
                    assert_eq!(body["reasoning_effort"], "low");
                    assert_eq!(body["max_tokens"], 32_768);
                }
            }
        }
    }

    /// 普通聊天保留默认行为；显式档位转换为该模型支持的 low/high/max。
    #[test]
    fn bigmodel_glm53_reasoning_respects_chat_configuration() {
        for (mode, expected) in [("auto", None), ("off", Some("low")),
            ("low", Some("low")), ("medium", Some("high")),
            ("high", Some("high")), ("max", Some("max"))] {
            let mut cfg = config("custom");
            cfg.custom_endpoint = "https://open.bigmodel.cn/api/paas/v4".into();
            cfg.model = "GLM-5.3-Flash".into();
            cfg.reasoning = Some(LlmReasoningConfig { mode: Some(mode.into()), budget_tokens: None });
            let client = LlmClient::new(cfg).unwrap();
            let body = client.openai_like_body("system", "user", &[], true, false);
            assert_eq!(body["reasoning_effort"].as_str(), expected, "{mode}");
            assert_eq!(body["thinking"]["type"].as_str(), expected.map(|_| "enabled"));
        }
    }

    /// 只适配已确认的官方模型与域名，不向同名第三方模型或其他版本发送私有参数。
    #[test]
    fn bigmodel_reasoning_preserves_other_models_and_gateways() {
        for (base, model) in [
            ("https://example.com/v1", "GLM-5.3-Flash"),
            ("https://open.bigmodel.cn.example.com/api/paas/v4", "GLM-5.3-Flash"),
            ("https://open.bigmodel.cn/api/paas/v4", "GLM-4.7"),
            ("https://open.bigmodel.cn/api/paas/v4", "GLM-5.2"),
            ("https://open.bigmodel.cn/api/paas/v4", "GLM-5.3-unknown"),
        ] {
            let mut cfg = config("custom");
            cfg.custom_endpoint = base.into();
            cfg.model = model.into();
            let client = LlmClient::new(cfg).unwrap().structured_task_config(32_768);
            let body = client.openai_like_body("system", "user", &[], true, false);
            assert!(body.get("thinking").is_none(), "{base}: {model}");
            assert!(body.get("reasoning_effort").is_none());
        }
    }

    #[test]
    fn deepseek_v4_structured_tasks_disable_thinking() {
        let mut cfg = config("custom");
        cfg.custom_endpoint = "https://api.deepseek.com/v1/chat/completions".to_string();
        cfg.model = "deepseek-v4-flash".to_string();

        let client = LlmClient::new(cfg).unwrap().structured_task_config(8_192);
        let body = client.openai_like_body("system", "user", &[], true, false);

        assert_eq!(
            body.pointer("/thinking/type").and_then(Value::as_str),
            Some("disabled")
        );
        assert_eq!(body["response_format"]["type"], "json_object");
    }

    /// 普通聊天和未知兼容网关不能被强制添加供应商可能不支持的 JSON 参数。
    #[test]
    fn json_output_is_limited_to_deepseek_structured_requests() {
        for (endpoint, structured) in [
            ("https://api.deepseek.com/v1", false),
            ("https://example.com/v1", true),
        ] {
            let mut cfg = config("custom");
            cfg.custom_endpoint = endpoint.to_string();
            let client = LlmClient::new(cfg).unwrap();
            let client = if structured { client.structured_task_config(32_768) } else { client };
            let body = client.openai_like_body("system", "user", &[], true, false);
            assert!(body.get("response_format").is_none());
        }
    }

    /// 即使截断结果碰巧是合法 JSON，也不能把供应商标记为 length 的响应交给写入链路。
    #[tokio::test]
    async fn truncated_http_completion_is_not_accepted_as_a_complete_action() {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}/v1", server.server_addr());
        let worker = std::thread::spawn(move || {
            let request = server.recv_timeout(Duration::from_secs(10)).unwrap().unwrap();
            let response = json!({"choices": [{
                "message": {"content": "{\"action\":\"tool\",\"tool\":\"wiki.write_page\"}"},
                "finish_reason": "length"
            }]});
            request.respond(tiny_http::Response::from_string(response.to_string())).unwrap();
        });
        let mut cfg = config("custom");
        cfg.custom_endpoint = endpoint;
        let result = LlmClient::new(cfg).unwrap().structured_task_config(32_768)
            .generate_text("Return JSON", "write page", &[]).await;
        worker.join().unwrap();

        let error = result.expect_err("输出被截断时必须拒绝把部分内容视为完整结果");
        assert!(error.contains("finish_reason=length"));
        assert!(error.contains("32768"));
    }

    #[tokio::test]
    async fn responses_mode_uses_its_native_request_and_text_shapes() {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}/v1", server.server_addr());
        let worker = std::thread::spawn(move || {
            for stream in [false, true] {
                let mut request = server.recv_timeout(Duration::from_secs(10)).unwrap().unwrap();
                assert_eq!(request.url(), "/v1/responses");
                let body: Value = serde_json::from_reader(request.as_reader()).unwrap();
                assert_eq!(body["input"][0]["content"], "system");
                assert_eq!(body["input"][1]["content"][0]["text"], "user");
                assert_eq!(body["stream"], json!(stream));
                assert_eq!(body["store"], json!(false));
                assert!(body.get("text").is_none());
                let reply = if stream {
                    concat!(
                        "data: {\"type\":\"response.output_text.delta\",\"delta\":\"answer\"}\n\n",
                        "data: {\"type\":\"response.completed\"}\n\n",
                    ).to_string()
                } else {
                    json!({
                        "status": "completed",
                        "output": [{"type": "message", "content": [{"type": "output_text", "text": "answer"}]}]
                    }).to_string()
                };
                request.respond(tiny_http::Response::from_string(reply)).unwrap();
            }
        });
        let mut cfg = config("custom");
        cfg.custom_endpoint = endpoint;
        cfg.api_mode = Some("openai_responses".to_string());
        let client = LlmClient::new(cfg).unwrap();
        assert_eq!(client.generate_text("system", "user", &[]).await.unwrap(), "answer");
        assert_eq!(client.generate_text_stream("system", "user", &[], |_| {}).await.unwrap(), "answer");
        worker.join().unwrap();
    }

    #[test]
    fn azure_gpt5_uses_max_completion_tokens() {
        let mut cfg = config("azure");
        cfg.model = "deployment-name-does-not-identify-model".to_string();
        cfg.azure_model_family = Some("gpt5".to_string());
        let body =
            LlmClient::new(cfg)
                .unwrap()
                .openai_like_body("system", "user", &[], false, false);

        assert_eq!(
            body.get("max_completion_tokens").and_then(Value::as_u64),
            Some(DEFAULT_MAX_TOKENS as u64)
        );
        assert!(body.get("max_tokens").is_none());
    }

    #[test]
    fn openai_o_series_uses_max_completion_tokens() {
        let mut cfg = config("openai");
        cfg.model = "o3-mini".to_string();
        let body =
            LlmClient::new(cfg)
                .unwrap()
                .openai_like_body("system", "user", &[], true, false);

        assert!(body.get("max_completion_tokens").is_some());
        assert!(body.get("max_tokens").is_none());
    }

    #[test]
    fn ordinary_azure_model_keeps_max_tokens() {
        let mut cfg = config("azure");
        cfg.model = "gpt-4o".to_string();
        cfg.azure_model_family = Some("standard".to_string());
        let body =
            LlmClient::new(cfg)
                .unwrap()
                .openai_like_body("system", "user", &[], false, false);

        assert!(body.get("max_tokens").is_some());
        assert!(body.get("max_completion_tokens").is_none());
    }

    #[test]
    fn custom_azure_gpt5_deployment_uses_max_completion_tokens() {
        let mut cfg = config("custom");
        cfg.custom_endpoint =
            "https://example.openai.azure.com/openai/deployments/prod".to_string();
        cfg.model = "deployment-name".to_string();
        cfg.azure_model_family = Some("gpt5".to_string());
        let body =
            LlmClient::new(cfg)
                .unwrap()
                .openai_like_body("system", "user", &[], false, false);

        assert!(body.get("max_completion_tokens").is_some());
        assert!(body.get("max_tokens").is_none());
    }

    #[test]
    fn generic_custom_gateway_does_not_receive_openai_reasoning_fields() {
        let mut cfg = config("custom");
        cfg.model = "qwen3-thinking-only".to_string();
        cfg.reasoning = Some(LlmReasoningConfig {
            mode: Some("high".to_string()),
            budget_tokens: None,
        });
        let client = LlmClient::new(cfg).unwrap();
        let body = client.openai_like_body("system", "user", &[], true, false);
        assert!(body.get("reasoning_effort").is_none());
    }

    #[test]
    fn claude_47_uses_adaptive_thinking() {
        let mut cfg = config("anthropic");
        cfg.model = "claude-opus-4-7".to_string();
        cfg.reasoning = Some(LlmReasoningConfig {
            mode: Some("high".to_string()),
            budget_tokens: None,
        });
        let client = LlmClient::new(cfg).unwrap();
        let body = client.anthropic_like_body("system", "user", &[], false);
        assert_eq!(body.get("thinking"), Some(&json!({ "type": "adaptive" })));
        assert_eq!(
            body.get("output_config"),
            Some(&json!({ "effort": "high" }))
        );
    }

    #[test]
    fn claude_46_uses_adaptive_thinking() {
        let mut cfg = config("anthropic");
        cfg.model = "claude-sonnet-4-6".to_string();
        cfg.reasoning = Some(LlmReasoningConfig {
            mode: Some("medium".to_string()),
            budget_tokens: None,
        });
        let client = LlmClient::new(cfg).unwrap();
        let body = client.anthropic_like_body("system", "user", &[], false);
        assert_eq!(body.get("thinking"), Some(&json!({ "type": "adaptive" })));
        assert_eq!(
            body.get("output_config"),
            Some(&json!({ "effort": "medium" }))
        );
    }

    #[test]
    fn gemini_35_uses_thinking_level() {
        let mut cfg = config("google");
        cfg.model = "gemini-3.5-flash".to_string();
        cfg.reasoning = Some(LlmReasoningConfig {
            mode: Some("medium".to_string()),
            budget_tokens: None,
        });
        let client = LlmClient::new(cfg).unwrap();
        let body = client.google_body("system", "user", &[]);
        assert_eq!(
            body["generationConfig"].get("thinkingConfig"),
            Some(&json!({ "thinkingLevel": "medium" }))
        );
    }

    #[test]
    fn gemini_25_pro_does_not_receive_unsupported_zero_thinking_budget() {
        let mut cfg = config("google");
        cfg.model = "gemini-2.5-pro".to_string();
        cfg.reasoning = Some(LlmReasoningConfig {
            mode: Some("off".to_string()),
            budget_tokens: None,
        });
        let client = LlmClient::new(cfg).unwrap();
        let body = client.google_body("system", "user", &[]);
        assert!(body["generationConfig"].get("thinkingConfig").is_none());
    }

    #[test]
    fn parses_provider_stream_deltas() {
        assert_eq!(
            parse_openai_delta(r#"{"choices":[{"delta":{"content":"hello"}}]}"#).as_deref(),
            Some("hello")
        );
        assert_eq!(
            parse_anthropic_delta(
                r#"{"type":"content_block_delta","delta":{"type":"text_delta","text":"world"}}"#
            )
            .as_deref(),
            Some("world")
        );
        assert_eq!(
            parse_google_delta(r#"{"candidates":[{"content":{"parts":[{"text":"gemini"}]}}]}"#)
                .as_deref(),
            Some("gemini")
        );
    }

    #[test]
    fn collects_sse_line_without_trailing_newline() {
        let mut full = String::new();
        let mut deltas = Vec::new();
        collect_sse_line(
            r#"data: {"choices":[{"delta":{"content":"tail"}}]}"#,
            parse_openai_delta,
            &mut |delta| deltas.push(delta.to_string()),
            &mut full,
        );

        assert_eq!(full, "tail");
        assert_eq!(deltas, vec!["tail"]);
    }

    #[test]
    fn sse_byte_buffer_preserves_multibyte_utf8_across_chunks() {
        let line = r#"data: {"choices":[{"delta":{"content":"煤矿"}}]}
"#;
        let split = line.find("矿").unwrap() + 1;
        let mut buffer = Vec::new();
        let mut full = String::new();
        let mut deltas = Vec::new();

        collect_sse_chunk_bytes(
            &mut buffer,
            &line.as_bytes()[..split],
            parse_openai_delta,
            &mut |delta| deltas.push(delta.to_string()),
            &mut full,
        );
        assert!(full.is_empty());

        collect_sse_chunk_bytes(
            &mut buffer,
            &line.as_bytes()[split..],
            parse_openai_delta,
            &mut |delta| deltas.push(delta.to_string()),
            &mut full,
        );

        assert_eq!(full, "煤矿");
        assert_eq!(deltas, vec!["煤矿"]);
    }
}
