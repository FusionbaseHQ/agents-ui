//! Per-run NDJSON transport. Flush at pipe-read boundaries so an isolated
//! token never waits for a timer, and a burst doesn't need an IPC per line.
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use tokio::io::{AsyncRead, AsyncReadExt};

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Message {
    Output { records: Vec<Record> },
    Stderr { lines: Vec<String> },
    Error { message: String },
    Done { exit_code: Option<i32> },
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(untagged)]
pub enum Record {
    Raw(String),
    Delta {
        kind: Kind,
        text: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        index: Option<u32>,
    },
}

#[derive(Copy, Clone, Serialize, Debug, PartialEq, Eq)]
pub enum Kind {
    #[serde(rename = "text_delta")]
    Text,
    #[serde(rename = "thinking_delta")]
    Thinking,
    #[serde(rename = "tool_input_delta")]
    ToolInput,
}

// Only project stateless deltas recognized by AgentStreamParser. Leave
// tool IDs, fallback text, provider metadata, and all unknown envelopes
// byte-for-byte intact for the per-run state machine. Borrow unescaped
// strings from the pipe, without materializing a JSON tree.
#[derive(Deserialize)]
struct Envelope<'a> {
    #[serde(rename = "type")]
    kind: &'a str,
    #[serde(borrow)]
    event: Option<Event<'a>>,
    #[serde(borrow)]
    item: Option<Part<'a>>,
}

#[derive(Deserialize)]
struct Event<'a> {
    #[serde(rename = "type")]
    kind: &'a str,
    index: Option<u32>,
    #[serde(borrow)]
    delta: Option<Part<'a>>,
}

#[derive(Deserialize)]
struct Part<'a> {
    #[serde(rename = "type")]
    kind: &'a str,
    #[serde(default, borrow)]
    text: Cow<'a, str>,
    #[serde(default, borrow)]
    thinking: Cow<'a, str>,
    #[serde(default, borrow)]
    partial_json: Cow<'a, str>,
}

fn delta(line: &str) -> Option<(Kind, Option<u32>, Cow<'_, str>)> {
    let envelope: Envelope = serde_json::from_str(line).ok()?;
    match envelope.kind {
        "stream_event" => {
            let event = envelope.event?;
            if event.kind != "content_block_delta" {
                return None;
            }
            let part = event.delta?;
            match part.kind {
                "text_delta" if !part.text.is_empty() => Some((Kind::Text, event.index, part.text)),
                "thinking_delta" if !part.thinking.is_empty() => {
                    Some((Kind::Thinking, event.index, part.thinking))
                }
                // Neighboring fragments may belong to different concurrent
                // tools. Never concatenate across indices, even in one read.
                "input_json_delta" if !part.partial_json.is_empty() => {
                    Some((Kind::ToolInput, Some(event.index?), part.partial_json))
                }
                _ => None,
            }
        }
        "item.completed" => {
            let item = envelope.item?;
            match item.kind {
                "agent_message" => Some((Kind::Text, None, item.text)),
                "reasoning" => Some((Kind::Thinking, None, item.text)),
                _ => None,
            }
        }
        _ => None,
    }
}

fn append(records: &mut Vec<Record>, line: &str, compact: bool) {
    if let Some((kind, index, text)) = compact.then(|| delta(line)).flatten() {
        if let Some(Record::Delta {
            kind: last,
            index: last_index,
            text: previous,
        }) = records.last_mut()
        {
            if *last == kind && *last_index == index {
                previous.push_str(&text);
                return;
            }
        }
        records.push(Record::Delta {
            kind,
            index,
            text: text.into_owned(),
        });
    } else {
        records.push(Record::Raw(line.into()));
    }
}

struct Pipe<F: Fn(Message)> {
    stderr: bool,
    compact: bool,
    partial: Vec<u8>,
    send: F,
}

impl<F: Fn(Message)> Pipe<F> {
    fn push(&mut self, data: &[u8]) {
        let mut records = Vec::new();
        let mut lines = Vec::new();
        for part in data.split_inclusive(|&c| c == b'\n') {
            if !part.ends_with(b"\n") {
                self.partial.extend_from_slice(part);
                continue;
            }
            let raw = if self.partial.is_empty() {
                part
            } else {
                self.partial.extend_from_slice(part);
                &self.partial
            };
            // A multibyte character can straddle two reads. Convert only
            // complete lines. One bad byte must not end the entire stream.
            let text = String::from_utf8_lossy(raw);
            let line = text.trim();
            if !line.is_empty() {
                if self.stderr {
                    lines.push(line.to_owned());
                } else {
                    append(&mut records, line, self.compact);
                }
            }
            self.partial.clear();
        }
        if self.partial.is_empty() && self.partial.capacity() > 128 * 1024 {
            self.partial = Vec::new();
        }
        if !records.is_empty() {
            (self.send)(Message::Output { records });
        }
        if !lines.is_empty() {
            (self.send)(Message::Stderr { lines });
        }
    }
}

impl<F: Fn(Message)> Drop for Pipe<F> {
    fn drop(&mut self) {
        // Also runs when a descendant holds a pipe open after child exit.
        if !self.partial.is_empty() {
            self.push(b"\n");
        }
    }
}

pub(super) async fn forward(
    mut source: impl AsyncRead + Unpin,
    stderr: bool,
    compact: bool,
    send: impl Fn(Message),
) {
    let mut pipe = Pipe {
        stderr,
        compact,
        partial: Vec::new(),
        send,
    };
    let mut buffer = vec![0; 32 * 1024];
    loop {
        match source.read(&mut buffer).await {
            Ok(0) => break,
            Ok(n) => pipe.push(&buffer[..n]),
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => {
                pipe.push(b"\n");
                (pipe.send)(Message::Error {
                    message: format!("Cannot read agent output: {e}"),
                });
                break;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    fn messages(data: &[u8], step: usize, stderr: bool, compact: bool) -> Vec<Message> {
        let result = RefCell::new(Vec::new());
        let mut pipe = Pipe {
            stderr,
            compact,
            partial: Vec::new(),
            send: |message| result.borrow_mut().push(message),
        };
        for part in data.chunks(step) {
            pipe.push(part)
        }
        drop(pipe);
        result.into_inner()
    }

    fn flattened(messages: Vec<Message>) -> Vec<Record> {
        let mut output = Vec::new();
        for message in messages {
            let Message::Output { records } = message else {
                panic!("expected stdout")
            };
            for record in records {
                if let Record::Delta { kind, index, text } = &record {
                    if let Some(Record::Delta {
                        kind: prev,
                        index: prev_index,
                        text: old,
                    }) = output.last_mut()
                    {
                        if prev == kind && prev_index == index {
                            old.push_str(text);
                            continue;
                        }
                    }
                }
                output.push(record);
            }
        }
        output
    }

    #[test]
    fn adjacent_text_and_thinking_share_batches_without_crossing_provider_events() {
        let text = r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"a\n🚀"}}}"#;
        let thinking = r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"ok"}}}"#;
        let reasoning = r#"{"type":"item.completed","item":{"type":"reasoning","text":"✓"}}"#;
        let response = r#"{"type":"item.completed","item":{"type":"agent_message","text":"東京"}}"#;
        let agy = r#"{"event":"step_update","step":{"text_delta":"ok","conversation_id":"one"}}"#;
        let tool = r#"{"type":"item.completed","item":{"type":"mcp_tool_call","arguments":{"b":1,"a":2}}}"#;
        let input = r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"input_json_delta","partial_json":"["}}}"#;
        let lines = [
            text, text, thinking, reasoning, agy, input, response, tool, response, "bad json", text,
        ];
        let raw = lines.join("\r\n");
        let expected = vec![
            Record::Delta {
                kind: Kind::Text,
                index: None,
                text: "a\n🚀a\n🚀".into(),
            },
            Record::Delta {
                kind: Kind::Thinking,
                index: None,
                text: "ok✓".into(),
            },
            Record::Raw(agy.into()),
            Record::Raw(input.into()),
            Record::Delta {
                kind: Kind::Text,
                index: None,
                text: "東京".into(),
            },
            Record::Raw(tool.into()),
            Record::Delta {
                kind: Kind::Text,
                index: None,
                text: "東京".into(),
            },
            Record::Raw("bad json".into()),
            Record::Delta {
                kind: Kind::Text,
                index: None,
                text: "a\n🚀".into(),
            },
        ];
        for step in (1..=64).chain([raw.len()]) {
            assert_eq!(
                flattened(messages(raw.as_bytes(), step, false, true)),
                expected
            );
            assert_eq!(
                flattened(messages(raw.as_bytes(), step, false, false)),
                lines.map(|s| Record::Raw(s.into()))
            );
        }
        assert_eq!(
            messages(format!("{raw}\n").as_bytes(), raw.len() + 1, false, true).len(),
            1
        );
    }

    #[test]
    fn tool_arguments_remain_ordered_and_separated_by_index_and_tool_boundaries() {
        let input = |index: u32, fragment: &str| {
            serde_json::json!({
                "type": "stream_event", "event": {
                    "type": "content_block_delta", "index": index,
                    "delta": { "type": "input_json_delta", "partial_json": fragment }
                }
            })
            .to_string()
        };
        let boundary = r#"{"type":"stream_event","event":{"type":"content_block_stop","index":2}}"#;
        let lines = [
            input(1, "{\"part\":\""),
            input(1, "🚀\n"),
            input(2, "["),
            input(1, "\"}"),
            boundary.to_string(),
            input(1, "new"),
        ];
        let wire = lines.join("\r\n");
        let expected = serde_json::json!([
            {"kind":"tool_input_delta","index":1,"text":"{\"part\":\"🚀\n"},
            {"kind":"tool_input_delta","index":2,"text":"["},
            {"kind":"tool_input_delta","index":1,"text":"\"}"},
            boundary,
            {"kind":"tool_input_delta","index":1,"text":"new"}
        ]);
        for step in (1..=64).chain([wire.len() + 1]) {
            assert_eq!(
                serde_json::to_value(flattened(messages(wire.as_bytes(), step, false, true)))
                    .unwrap(),
                expected
            );
            assert_eq!(
                flattened(messages(wire.as_bytes(), step, false, false)),
                lines.clone().map(Record::Raw)
            );
        }
    }

    #[test]
    fn channel_wire_format_preserves_structured_data_and_unterminated_diagnostics() {
        let mut input = b" warning \n \n bad \xff\r\n".to_vec();
        input.extend("done 🚀".as_bytes());
        let diag = messages(&input, 1, true, true)
            .into_iter()
            .flat_map(|m| {
                let Message::Stderr { lines } = m else {
                    panic!()
                };
                lines
            })
            .collect::<Vec<_>>();
        assert_eq!(diag, ["warning", "bad �", "done 🚀"]);
        let message = Message::Output {
            records: vec![
                Record::Delta {
                    kind: Kind::Text,
                    index: None,
                    text: "hello".into(),
                },
                Record::Raw("raw".into()),
            ],
        };
        assert_eq!(
            serde_json::to_value(message).unwrap(),
            serde_json::json!({"kind":"output","records":[{"kind":"text_delta","text":"hello"},"raw"]})
        );
        assert_eq!(
            serde_json::to_value(Message::Done { exit_code: Some(0) }).unwrap(),
            serde_json::json!({"kind":"done","exitCode":0})
        );
    }

    #[tokio::test]
    async fn a_large_result_and_an_immediate_exit_preserve_the_final_record() {
        let tool = format!(
            r#"{{"type":"assistant","message":{{"content":"{}"}}}}"#,
            "∂".repeat(150000)
        );
        let input = format!("{tool}\r\nlast");
        let result = std::sync::Mutex::new(Vec::new());
        forward(input.as_bytes(), false, true, |m| {
            result.lock().unwrap().push(m)
        })
        .await;
        assert_eq!(
            flattened(result.into_inner().unwrap()),
            vec![Record::Raw(tool), Record::Raw("last".into())]
        );
    }
}
