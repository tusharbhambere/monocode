use std::time::Duration;

use serde::Serialize;
use serde_json::Value;

use crate::dirs_home;
use std::path::PathBuf;

use tauri::AppHandle;

use crate::harness::{exec_output_with, is_antigravity_cli_path, resolve_antigravity_for_usage};

const USAGE_TIMEOUT: Duration = Duration::from_secs(30);
const NOT_SIGNED_IN: &str = "Antigravity not signed in. Run `agy` once in Terminal to sign in.";
const PROFILE_NOT_SIGNED_IN: &str = "Antigravity not signed in";

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityUsage {
    /// Remaining share of each window, 0–100, or None when omitted.
    /// When multiple model groups share a window kind, the tightest (lowest
    /// remaining) bucket is reported.
    pub session_remaining_percent: Option<f64>,
    pub session_resets_at: Option<String>,
    pub weekly_remaining_percent: Option<f64>,
    pub weekly_resets_at: Option<String>,
    pub monthly_remaining_percent: Option<f64>,
    pub monthly_resets_at: Option<String>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityUsageFetch {
    pub status: String,
    pub usage: Option<AntigravityUsage>,
    pub error: Option<String>,
}

/// Read current (5-hour) and weekly quota usage from the installed `agy` CLI
/// via `agy usage --json`. Credentials stay inside `agy`. A non-default
/// `account_id` runs `agy` inside that account's isolated profile home.
#[tauri::command]
pub async fn fetch_antigravity_usage(
    app: AppHandle,
    binary_path: Option<String>,
    account_id: Option<String>,
) -> Result<AntigravityUsageFetch, String> {
    let profile = crate::harness::provider_account_dir(&app, "antigravity", account_id.as_deref())?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut fetch = fetch_sync(binary_path.as_deref(), profile.as_ref())?;
        // A profile signs in from Settings, not from a Terminal `agy` run.
        if profile.is_some() && fetch.error.as_deref() == Some(NOT_SIGNED_IN) {
            fetch.error = Some(PROFILE_NOT_SIGNED_IN.into());
        }
        Ok(fetch)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn result(
    status: &str,
    usage: Option<AntigravityUsage>,
    error: Option<&str>,
) -> AntigravityUsageFetch {
    AntigravityUsageFetch {
        status: status.into(),
        usage,
        error: error.map(String::from),
    }
}

fn fetch_sync(
    binary_path: Option<&str>,
    profile: Option<&PathBuf>,
) -> Result<AntigravityUsageFetch, String> {
    let path = match resolve_antigravity_for_usage(binary_path) {
        Ok(path) => path,
        Err(message) => return Ok(result("unavailable", None, Some(&message))),
    };
    if !is_antigravity_cli_path(&path) {
        return Ok(result(
            "unavailable",
            None,
            Some("Antigravity usage requires the agy CLI."),
        ));
    }
    let command = path.to_string_lossy().into_owned();
    let args = vec!["usage".to_string(), "--json".to_string()];
    let cwd = dirs_home();
    let output =
        match exec_output_with(
            &command,
            &args,
            cwd.as_deref(),
            USAGE_TIMEOUT,
            |cmd| match profile {
                Some(profile) => crate::antigravity_profile::apply(cmd, profile),
                None => Ok(()),
            },
        ) {
            Ok(output) => output,
            Err(error) => {
                return Ok(result(
                    "error",
                    None,
                    Some(&format!("Antigravity usage failed: {error}")),
                ));
            }
        };
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !output.status.success() {
        let fallback = format!("agy usage exited with {}", output.status);
        let message = failure_message(&stdout, &stderr, &fallback);
        return Ok(error_result(&message));
    }
    Ok(parse_agy_usage_output(&stdout, &stderr))
}

fn parse_agy_usage_output(stdout: &str, stderr: &str) -> AntigravityUsageFetch {
    let Ok(value) = serde_json::from_str::<Value>(stdout.trim()) else {
        let detail = stderr.trim();
        if !detail.is_empty() && is_auth_error(detail) {
            return result("unavailable", None, Some(NOT_SIGNED_IN));
        }
        return result(
            "error",
            None,
            Some("Antigravity usage response was not JSON"),
        );
    };

    if let Some(status) = value.get("status").and_then(Value::as_str) {
        if !status.eq_ignore_ascii_case("SUCCESS") {
            let message = json_error_message(&value)
                .or_else(|| non_empty(stderr))
                .unwrap_or_else(|| format!("Antigravity usage failed ({status})"));
            return error_result(&message);
        }
    }

    match parse_usage(&value) {
        Some(usage) => result("ok", Some(usage), None),
        None => result(
            "error",
            None,
            Some("Antigravity usage response was unexpected"),
        ),
    }
}

#[derive(Clone, Copy)]
enum WindowKind {
    Session,
    Weekly,
    Monthly,
}

fn parse_usage(value: &Value) -> Option<AntigravityUsage> {
    let groups = value
        .get("command")
        .and_then(|command| command.get("data"))
        .and_then(|data| data.get("groups"))
        .and_then(Value::as_array)?;

    let mut session: Option<(f64, Option<String>)> = None;
    let mut weekly: Option<(f64, Option<String>)> = None;
    let mut monthly: Option<(f64, Option<String>)> = None;

    for group in groups {
        let Some(buckets) = group.get("buckets").and_then(Value::as_array) else {
            continue;
        };
        for bucket in buckets {
            let Some(kind) = classify_bucket(bucket) else {
                continue;
            };
            let reset_time = non_empty_field(bucket, "reset_time")
                .or_else(|| non_empty_field(bucket, "resetTime"));
            let remaining_percent = match number_field(bucket, "remaining_fraction")
                .or_else(|| number_field(bucket, "remainingFraction"))
            {
                Some(fraction) => (fraction * 100.0).clamp(0.0, 100.0),
                // Go/proto3 JSON omits zero float values, so an active window
                // with a reset time and no remaining_fraction is exhausted.
                None if reset_time.is_some() => 0.0,
                None => continue,
            };
            let slot = match kind {
                WindowKind::Session => &mut session,
                WindowKind::Weekly => &mut weekly,
                WindowKind::Monthly => &mut monthly,
            };
            let should_replace = match slot {
                None => true,
                Some((current_remaining, current_reset)) => {
                    remaining_percent < *current_remaining
                        || (remaining_percent == *current_remaining
                            && current_reset.is_none()
                            && reset_time.is_some())
                }
            };
            if should_replace {
                *slot = Some((remaining_percent, reset_time));
            }
        }
    }

    if session.is_none() && weekly.is_none() && monthly.is_none() {
        return None;
    }

    let (session_remaining_percent, session_resets_at) = split_slot(session);
    let (weekly_remaining_percent, weekly_resets_at) = split_slot(weekly);
    let (monthly_remaining_percent, monthly_resets_at) = split_slot(monthly);

    Some(AntigravityUsage {
        session_remaining_percent,
        session_resets_at,
        weekly_remaining_percent,
        weekly_resets_at,
        monthly_remaining_percent,
        monthly_resets_at,
    })
}

fn split_slot(slot: Option<(f64, Option<String>)>) -> (Option<f64>, Option<String>) {
    match slot {
        Some((remaining, reset)) => (Some(remaining), reset),
        None => (None, None),
    }
}

fn classify_bucket(bucket: &Value) -> Option<WindowKind> {
    if let Some(window) = non_empty_field(bucket, "window") {
        let lower = window.to_ascii_lowercase();
        return match lower.as_str() {
            "5h" | "five_hour" | "five-hour" | "session" | "rolling" => Some(WindowKind::Session),
            "weekly" | "7d" | "week" | "seven_day" | "seven-day" => Some(WindowKind::Weekly),
            "monthly" | "30d" | "month" => Some(WindowKind::Monthly),
            _ => None,
        };
    }
    let id = non_empty_field(bucket, "id")?.to_ascii_lowercase();
    if id == "5h" || id.ends_with("-5h") || id.ends_with("_5h") {
        Some(WindowKind::Session)
    } else if id == "weekly" || id.ends_with("-weekly") || id.ends_with("_weekly") {
        Some(WindowKind::Weekly)
    } else if id == "monthly" || id.ends_with("-monthly") || id.ends_with("_monthly") {
        Some(WindowKind::Monthly)
    } else {
        None
    }
}

fn failure_message(stdout: &str, stderr: &str, fallback: &str) -> String {
    if let Ok(value) = serde_json::from_str::<Value>(stdout.trim()) {
        if let Some(message) = json_error_message(&value) {
            return message;
        }
    }
    non_empty(stderr)
        .or_else(|| non_empty(stdout))
        .unwrap_or_else(|| fallback.to_string())
}

fn json_error_message(value: &Value) -> Option<String> {
    non_empty_field(value, "error")
        .or_else(|| non_empty_field(value, "message"))
        .or_else(|| non_empty_field(value, "response"))
}

fn error_result(message: &str) -> AntigravityUsageFetch {
    if is_auth_error(message) {
        result("unavailable", None, Some(NOT_SIGNED_IN))
    } else {
        result("error", None, Some(message))
    }
}

fn is_auth_error(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    [
        "not signed in",
        "not authenticated",
        "not logged in",
        "authentication required",
        "unauthenticated",
        "unauthorized",
        "please sign in",
        "please log in",
        "run `agy`",
        "login required",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
        || has_phrase(&lower, "sign in")
        || has_phrase(&lower, "log in")
}

fn has_phrase(text: &str, phrase: &str) -> bool {
    let mut start = 0;
    while let Some(offset) = text[start..].find(phrase) {
        let pos = start + offset;
        let end = pos + phrase.len();
        let left_ok = text[..pos]
            .chars()
            .next_back()
            .is_none_or(|c| !c.is_ascii_alphanumeric());
        let right_ok = text[end..]
            .chars()
            .next()
            .is_none_or(|c| !c.is_ascii_alphanumeric());
        if left_ok && right_ok {
            return true;
        }
        start = pos + 1;
    }
    false
}

fn number_field(value: &Value, key: &str) -> Option<f64> {
    match value.get(key)? {
        Value::Number(number) => number.as_f64().filter(|n| n.is_finite()),
        Value::String(text) => text.trim().parse::<f64>().ok().filter(|n| n.is_finite()),
        _ => None,
    }
}

fn non_empty_field(value: &Value, key: &str) -> Option<String> {
    non_empty(value.get(key)?.as_str()?)
}

fn non_empty(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_agy_usage_json_windows() {
        let body = json!({
            "conversation_id": "",
            "status": "SUCCESS",
            "response": "Gemini Models\tWeekly Limit Remaining\t99%\t2026-12-28T06:05:46Z\n",
            "command": {
                "name": "usage",
                "data": {
                    "groups": [{
                        "name": "Gemini Models",
                        "buckets": [
                            {
                                "id": "gemini-weekly",
                                "name": "Weekly Limit Remaining",
                                "window": "weekly",
                                "remaining_fraction": 0.9916539788246155,
                                "reset_time": "2026-12-28T06:05:46Z"
                            },
                            {
                                "id": "gemini-5h",
                                "name": "Five Hour Limit Remaining",
                                "window": "5h",
                                "remaining_fraction": 0.9693363904953003,
                                "reset_time": "2026-12-21T22:16:19Z"
                            }
                        ]
                    }]
                }
            }
        });
        let fetch = parse_agy_usage_output(&body.to_string(), "");
        assert_eq!(fetch.status, "ok");
        assert_eq!(fetch.error, None);
        let usage = fetch.usage.unwrap();
        assert!((usage.session_remaining_percent.unwrap() - 96.93363904953003).abs() < 1e-6);
        assert_eq!(
            usage.session_resets_at.as_deref(),
            Some("2026-12-21T22:16:19Z")
        );
        assert!((usage.weekly_remaining_percent.unwrap() - 99.16539788246155).abs() < 1e-6);
        assert_eq!(
            usage.weekly_resets_at.as_deref(),
            Some("2026-12-28T06:05:46Z")
        );
        assert_eq!(usage.monthly_remaining_percent, None);
    }

    #[test]
    fn picks_tightest_bucket_across_multiple_groups() {
        let body = json!({
            "status": "SUCCESS",
            "command": {
                "name": "usage",
                "data": {
                    "groups": [
                        {
                            "name": "Gemini Models",
                            "buckets": [
                                { "window": "5h", "remaining_fraction": 0.8, "reset_time": "2026-12-21T22:00:00Z" },
                                { "window": "weekly", "remaining_fraction": 0.25, "reset_time": "2026-12-28T00:00:00Z" }
                            ]
                        },
                        {
                            "name": "Other Models",
                            "buckets": [
                                { "window": "5h", "remaining_fraction": 0.15, "reset_time": "2026-12-21T21:00:00Z" },
                                { "window": "weekly", "remaining_fraction": 0.6, "reset_time": "2026-12-27T00:00:00Z" }
                            ]
                        }
                    ]
                }
            }
        });
        let usage = parse_agy_usage_output(&body.to_string(), "").usage.unwrap();
        assert!((usage.session_remaining_percent.unwrap() - 15.0).abs() < 1e-6);
        assert_eq!(
            usage.session_resets_at.as_deref(),
            Some("2026-12-21T21:00:00Z")
        );
        assert!((usage.weekly_remaining_percent.unwrap() - 25.0).abs() < 1e-6);
        assert_eq!(
            usage.weekly_resets_at.as_deref(),
            Some("2026-12-28T00:00:00Z")
        );
    }

    #[test]
    fn omitted_remaining_fraction_with_reset_time_means_exhausted() {
        let body = json!({
            "status": "SUCCESS",
            "command": {
                "data": {
                    "groups": [{
                        "buckets": [
                            { "window": "5h", "reset_time": "2026-12-21T22:00:00Z" },
                            { "window": "weekly" }
                        ]
                    }]
                }
            }
        });
        let usage = parse_agy_usage_output(&body.to_string(), "").usage.unwrap();
        assert_eq!(usage.session_remaining_percent, Some(0.0));
        assert_eq!(usage.weekly_remaining_percent, None);
    }

    #[test]
    fn maps_auth_and_unexpected_errors() {
        let auth = json!({
            "status": "ERROR",
            "response": "Authentication required. Please sign in."
        });
        let fetch = parse_agy_usage_output(&auth.to_string(), "");
        assert_eq!(fetch.status, "unavailable");
        assert_eq!(fetch.error.as_deref(), Some(NOT_SIGNED_IN));

        let err = parse_agy_usage_output("not json", "network timeout");
        assert_eq!(err.status, "error");
        assert_eq!(err.usage, None);

        let empty = parse_agy_usage_output(
            &json!({ "status": "SUCCESS", "command": { "data": { "groups": [] } } }).to_string(),
            "",
        );
        assert_eq!(empty.status, "error");
        assert_eq!(
            empty.error.as_deref(),
            Some("Antigravity usage response was unexpected")
        );

        let stderr_auth = failure_message("", "Error: not signed in", "fallback");
        assert_eq!(error_result(&stderr_auth).status, "unavailable");
    }

    #[test]
    fn falls_back_to_bucket_id_and_supports_monthly_window() {
        let body = json!({
            "status": "SUCCESS",
            "command": {
                "data": {
                    "groups": [{
                        "buckets": [
                            { "id": "gemini-5h", "remaining_fraction": 0.5 },
                            { "id": "gemini-weekly", "remaining_fraction": 1.2 },
                            { "window": "monthly", "remaining_fraction": -0.1 }
                        ]
                    }]
                }
            }
        });
        let usage = parse_agy_usage_output(&body.to_string(), "").usage.unwrap();
        assert_eq!(usage.session_remaining_percent, Some(50.0));
        assert_eq!(usage.weekly_remaining_percent, Some(100.0));
        assert_eq!(usage.monthly_remaining_percent, Some(0.0));
    }
}
