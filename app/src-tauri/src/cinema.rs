//! Личные кинозалы. Плеер остаётся на странице, у каждого свой сеанс.
//! В обоих направлениях передаём только состояние HTML-видео, без адреса потока.
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tokio::sync::oneshot;

use crate::browser::{main_window, open_lock, place, Area};

#[cfg(windows)]
mod ad_filter;

pub(super) const LABEL: &str = "personal-cinema";
const SCRIPT: &str = concat!(
    include_str!("cinema_ads.js"),
    "\n",
    include_str!("cinema.js")
);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SiteKind {
    LordFilm,
    Zona,
}

const BLOCKED_TLDS: &[&str] = &[
    "localhost",
    "local",
    "internal",
    "home",
    "lan",
    "arpa",
    "invalid",
    "test",
    "example",
];
const SECOND_LEVEL_SUFFIXES: &[&str] = &["co", "com", "net", "org", "pp"];

fn site_kind_for_host(host: &str) -> Option<SiteKind> {
    if !(4..=253).contains(&host.len()) {
        return None;
    }
    let labels: Vec<&str> = host.split('.').collect();
    if !(2..=5).contains(&labels.len()) {
        return None;
    }
    for label in &labels {
        let bytes = label.as_bytes();
        if bytes.is_empty()
            || bytes.len() > 63
            || !bytes[0].is_ascii_alphanumeric()
            || !bytes[bytes.len() - 1].is_ascii_alphanumeric()
            || !bytes
                .iter()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
            || label.starts_with("xn--")
        {
            return None;
        }
    }
    let tld = labels[labels.len() - 1];
    if !(2..=24).contains(&tld.len())
        || !tld.bytes().all(|b| b.is_ascii_lowercase())
        || BLOCKED_TLDS.contains(&tld)
    {
        return None;
    }
    let sld = if labels.len() >= 3
        && tld.len() == 2
        && SECOND_LEVEL_SUFFIXES.contains(&labels[labels.len() - 2])
    {
        labels[labels.len() - 3]
    } else {
        labels[labels.len() - 2]
    };
    if sld.contains("lordfilm") || sld.contains("filmlord") {
        return Some(SiteKind::LordFilm);
    }
    if sld.split('-').any(|part| {
        part.strip_prefix("zona").is_some_and(|rest| {
            rest.is_empty()
                || rest.bytes().all(|b| b.is_ascii_digit())
                || matches!(rest, "tv" | "film" | "films" | "kino" | "plus" | "hd")
        })
    }) {
        return Some(SiteKind::Zona);
    }
    None
}

fn site_kind(url: &Url) -> Option<SiteKind> {
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    url.host_str().and_then(site_kind_for_host)
}

fn allowed(url: &Url) -> bool {
    site_kind(url).is_some()
}

fn check_main(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Команда доступна только из главного окна".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn cinema_open(
    app: AppHandle,
    window: WebviewWindow,
    url: String,
    rect: Area,
) -> Result<(), String> {
    check_main(&window)?;
    let url = Url::parse(&url).map_err(|_| "Некорректный адрес кинотеатра")?;
    let Some(kind) = site_kind(&url) else {
        return Err("Этот адрес не входит в список кинотеатров".into());
    };
    let _turn = open_lock().lock().await;
    let main = main_window(&app)?;
    let data = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join(LABEL);
    let handle = app.clone();
    // В Windows сначала подключаем фильтр WebView2, а затем загружаем страницу.
    #[cfg(windows)]
    let start = Url::parse("about:blank").unwrap();
    #[cfg(not(windows))]
    let start = url;
    let builder = WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::External(start))
        .title("BrotherHub — кинотеатр")
        .data_directory(data)
        .incognito(true)
        .initialization_script_for_all_frames(SCRIPT)
        .on_navigation(move |next| {
            next.as_str() == "about:blank" || site_kind(next) == Some(kind)
        })
        .on_download(|_, _| false)
        .on_new_window(move |next, _| {
            // Карточки с target="_blank" открываем в том же окне.
            if site_kind(&next) == Some(kind) {
                let app = handle.clone();
                tauri::async_runtime::spawn(async move {
                    if let Some(view) = app.get_webview_window(LABEL) {
                        let _ = view.navigate(next);
                    }
                });
            }
            NewWindowResponse::Deny
        })
        .decorations(false)
        .shadow(false)
        .resizable(false)
        .skip_taskbar(true)
        .visible(false);
    // Не отключаем SmartScreen и не выдаём автоматическое разрешение на микрофон.
    #[cfg(windows)]
    let builder = builder.additional_browser_args("--disable-features=msWebOOUI,msPdfOOUI");
    let view = builder
        .parent(&main)
        .and_then(|b| b.build())
        .map_err(|e| format!("Не удалось открыть кинотеатр: {e}"))?;
    #[cfg(windows)]
    {
        if let Err(e) = ad_filter::install(&view).await {
            crate::logs::warn(format!("Кинотеатр: работает только фильтр страницы ({e})"));
        }
        if let Err(e) = view.navigate(url) {
            let _ = view.destroy();
            return Err(format!("Не удалось открыть кинотеатр: {e}"));
        }
    }
    let result = place(&app, &view, rect).and_then(|_| view.show().map_err(|e| e.to_string()));
    if result.is_err() {
        let _ = view.destroy();
    }
    result
}

#[tauri::command]
pub async fn cinema_close(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    check_main(&window)?;
    let _turn = open_lock().lock().await;
    if let Some(view) = app.get_webview_window(LABEL) {
        view.destroy().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[derive(Serialize, Deserialize)]
pub struct Video {
    key: String,
    position: f64,
    duration: f64,
    paused: bool,
    title: String,
}

fn valid_key(key: &str) -> bool {
    !key.is_empty() && key.len() <= 64 && key.bytes().all(|c| c.is_ascii_alphanumeric())
}

fn validate_video(video: Video) -> Option<Video> {
    (valid_key(&video.key)
        && (0.0..=video.duration).contains(&video.position)
        && video.duration > 0.0
        && video.duration <= 86400.0)
        .then_some(video)
}

#[cfg(test)]
fn parse_video(raw: &str) -> Option<Video> {
    if raw.len() > 4096 {
        return None;
    }
    let video: Video = serde_json::from_str(raw).ok()?;
    validate_video(video)
}

fn valid_pick(pick: &str) -> bool {
    if pick.is_empty() {
        return true;
    }
    if pick.len() > 32 || !pick.is_ascii() {
        return false;
    }
    let parts: Vec<&str> = pick.split(',').collect();
    if !(1..=3).contains(&parts.len()) {
        return false;
    }
    parts.into_iter().all(|part| {
        let Some((k, v)) = part.split_once('=') else {
            return false;
        };
        matches!(k, "f" | "p" | "e")
            && (1..=4).contains(&v.len())
            && v.bytes().all(|b| b.is_ascii_digit())
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotRaw {
    video: Option<serde_json::Value>,
    #[serde(default)]
    has_player: bool,
    #[serde(default)]
    player_only: bool,
    #[serde(default)]
    pick: String,
}

fn parse_snapshot(raw: &str) -> (Option<Video>, bool, bool, String) {
    if raw.len() > 8192 {
        return (None, false, false, String::new());
    }
    let Ok(snap) = serde_json::from_str::<SnapshotRaw>(raw) else {
        return (None, false, false, String::new());
    };
    let video = snap
        .video
        .and_then(|v| serde_json::from_value::<Video>(v).ok())
        .and_then(validate_video);
    let pick = if valid_pick(&snap.pick) {
        snap.pick
    } else {
        String::new()
    };
    (video, snap.has_player, snap.player_only, pick)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    host: String,
    path: String,
    video: Option<Video>,
    has_player: bool,
    player_only: bool,
    pick: String,
}

#[tauri::command]
pub async fn cinema_read(app: AppHandle, window: WebviewWindow) -> Result<Option<Page>, String> {
    check_main(&window)?;
    let Some(view) = app.get_webview_window(LABEL) else {
        return Ok(None);
    };
    let url = view.url().map_err(|e| e.to_string())?;
    if !allowed(&url) {
        return Ok(None);
    }
    let Some(host) = url.host_str().map(str::to_owned) else {
        return Ok(None);
    };
    let (tx, mut rx) = oneshot::channel();
    let tx = std::sync::Mutex::new(Some(tx));
    view.eval_with_callback("window.__bhCinema?.snapshot?.() ?? null", move |raw| {
        if let Some(tx) = tx.lock().unwrap().take() {
            let _ = tx.send(parse_snapshot(&raw));
        }
    })
    .map_err(|e| e.to_string())?;
    let (video, has_player, player_only, pick) =
        tokio::time::timeout(Duration::from_secs(2), &mut rx)
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or((None, false, false, String::new()));
    if view.url().ok().as_ref() != Some(&url) {
        return Ok(None);
    }
    Ok(Some(Page {
        host,
        path: url.path().to_owned(),
        video,
        has_player,
        player_only,
        pick,
    }))
}

#[tauri::command]
pub async fn cinema_player_only(
    app: AppHandle,
    window: WebviewWindow,
    enabled: bool,
) -> Result<(), String> {
    check_main(&window)?;
    if let Some(view) = app.get_webview_window(LABEL) {
        let flag = if enabled { "true" } else { "false" };
        view.eval(format!("window.__bhCinema?.setPlayerOnly?.({flag})"))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn cinema_apply_pick(
    app: AppHandle,
    window: WebviewWindow,
    pick: String,
) -> Result<(), String> {
    check_main(&window)?;
    if pick.is_empty() || !valid_pick(&pick) {
        return Err("Некорректный выбор серии".into());
    }
    if let Some(view) = app.get_webview_window(LABEL) {
        let value = serde_json::json!(pick);
        view.eval(format!("window.__bhCinema?.applyPick?.({value})"))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Команда адресуется конкретному проигрывателю, а не следующему ролику на странице.
#[tauri::command]
pub async fn cinema_follow(
    app: AppHandle,
    window: WebviewWindow,
    key: String,
    position: f64,
    paused: bool,
) -> Result<(), String> {
    check_main(&window)?;
    if !valid_key(&key) || !(0.0..=86400.0).contains(&position) {
        return Err("Некорректная позиция видео".into());
    }
    if let Some(view) = app.get_webview_window(LABEL) {
        let target = serde_json::json!({ "key": key, "position": position, "paused": paused });
        view.eval(format!("window.__bhCinema?.follow({target})"))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allow_cinema_hosts_and_mirrors() {
        for (url, expected) in [
            ("https://filmlord.tv/movie/", SiteKind::LordFilm),
            (
                "https://harry-potteer-lordfilm.ru/?ysclid=myaksw2rwk175506409",
                SiteKind::LordFilm,
            ),
            ("https://lordfilm.com.ua/", SiteKind::LordFilm),
            ("https://ru8.zona-tv.link/~bd-11-12", SiteKind::Zona),
            ("https://ru9.zona-tv.link/", SiteKind::Zona),
            ("https://w140.zona.plus/movies/1", SiteKind::Zona),
        ] {
            let parsed = Url::parse(url).unwrap();
            assert_eq!(site_kind(&parsed), Some(expected), "{url}");
            assert!(allowed(&parsed), "{url}");
        }
        for url in [
            "http://filmlord.tv/",
            "https://filmlord.tv.example.org/",
            "https://lordfilm.evil.co.uk/",
            "https://zona.evil.org/",
            "https://arizona.edu/",
            "https://ozon.ru/",
            "https://lordfilm.localhost/",
            "https://lordfilm.local/",
            "https://xn--lordfilm-test.ru/",
            "https://user@filmlord.tv/",
            "https://filmlord.tv:9000/",
            "https://127.0.0.1/",
            "file:///test",
        ] {
            assert!(
                !Url::parse(url).is_ok_and(|parsed| allowed(&parsed)),
                "{url}"
            );
        }
        assert!(site_kind_for_host("xn--lordfilm-test.ru").is_none());
    }

    #[test]
    fn reject_invalid_player_state() {
        let sample = r#"{"key":"v123","position":20,"duration":600,"paused":true,"title":"Фильм"}"#;
        assert!(parse_video(sample).is_some());
        assert!(parse_video(&sample.replace("20", "-1")).is_none());
        assert!(parse_video(&sample.replace("20", "999")).is_none());
        assert!(parse_video(&sample.replace("v123", "v();")).is_none());
        assert!(parse_video("null").is_none());
        assert!(parse_video(&"x".repeat(8192)).is_none());
    }

    #[test]
    fn parse_snapshot_handles_player_flags_and_video_validation() {
        assert!(valid_pick(""));
        assert!(valid_pick("f=2,p=0"));
        assert!(valid_pick("f=1,p=0,e=12"));
        assert!(!valid_pick("x=1"));
        assert!(!valid_pick("f=1;alert(1)"));
        assert!(!valid_pick("f=12345"));

        let with_video = r#"{"video":{"key":"v123","position":20,"duration":600,"paused":true,"title":"Фильм"},"hasPlayer":true,"playerOnly":true,"pick":"f=2,p=0"}"#;
        let (video, has_player, player_only, pick) = parse_snapshot(with_video);
        assert!(video.is_some());
        assert!(has_player);
        assert!(player_only);
        assert_eq!(pick, "f=2,p=0");

        let no_video = r#"{"video":null,"hasPlayer":true,"playerOnly":true}"#;
        let (video, has_player, player_only, pick) = parse_snapshot(no_video);
        assert!(video.is_none());
        assert!(has_player);
        assert!(player_only);
        assert_eq!(pick, "");

        let bad_video = r#"{"video":{"key":"bad!","position":1,"duration":60,"paused":false,"title":"X"},"hasPlayer":true,"playerOnly":false,"pick":"bad=1"}"#;
        let (video, has_player, player_only, pick) = parse_snapshot(bad_video);
        assert!(video.is_none());
        assert!(has_player);
        assert!(!player_only);
        assert_eq!(pick, "");
    }
}
