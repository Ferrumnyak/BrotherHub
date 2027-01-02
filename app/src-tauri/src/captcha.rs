//! Проверка сайта, которую должен пройти человек.
//!
//! Если страница вместо фильма показывает капчу, обычный запрос её не
//! проходит. Тогда открываем окно с этой страницей, ждём пока пользователь
//! закончит проверку, забираем cookie и открываем фильм ещё раз.

use std::{
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};

use reqwest::{cookie::Jar, Url};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

const LABEL: &str = "site-check";
const WAIT: Duration = Duration::from_secs(10 * 60);
const POLL: Duration = Duration::from_millis(800);

static APP: OnceLock<AppHandle> = OnceLock::new();
static JAR: OnceLock<Arc<Jar>> = OnceLock::new();
static TURBO_COOKIE: Mutex<Option<String>> = Mutex::new(None);

pub fn set_app(app: AppHandle) {
    let _ = APP.set(app);
}

pub fn cookie_jar() -> Arc<Jar> {
    JAR.get_or_init(|| Arc::new(Jar::default())).clone()
}

/// Страница просит человека пройти проверку, а не отдаёт плеер.
pub fn looks_like_challenge(html: &str) -> bool {
    if html.contains("#EXTM3U")
        || html.contains("unixTime")
        || html.contains("data-player")
        || html.contains("/embed/movie/")
        || html.contains("token_movie")
        || html.contains("master.m3u8")
        || html.contains("new Player(")
    {
        return false;
    }
    let text = html.to_ascii_lowercase();
    const MARKERS: &[&str] = &[
        "g-recaptcha",
        "h-captcha",
        "hcaptcha.com",
        "cf-turnstile",
        "challenges.cloudflare.com",
        "cf-challenge",
        "challenge-platform",
        "captcha",
        "капча",
        "just a moment",
        "checking your browser",
        "verify you are human",
        "я не робот",
        "не робот",
    ];
    MARKERS.iter().any(|marker| text.contains(marker) || html.contains(marker))
}

/// Показать страницу проверки и дождаться, пока она пропадёт.
pub async fn ask_user(url: &Url) -> Result<(), String> {
    show_until(url, || async {
        let Some(app) = APP.get() else {
            return false;
        };
        let Some(view) = app.get_webview_window(LABEL) else {
            return false;
        };
        remember_cookies(&view, url);
        page_is_clear(url).await
    })
    .await
}

/// Показать страницу Turbo и дождаться cookie подтверждения.
pub async fn ask_turbo(url: &Url) -> Result<String, String> {
    *TURBO_COOKIE.lock().unwrap() = None;
    show_until(url, || async {
        let Some(app) = APP.get() else {
            return false;
        };
        let Some(view) = app.get_webview_window(LABEL) else {
            return false;
        };
        remember_cookies(&view, url);
        if let Some(cookie) = turbo_cookie(&view) {
            *TURBO_COOKIE.lock().unwrap() = Some(cookie);
            return true;
        }
        false
    })
    .await?;
    TURBO_COOKIE
        .lock()
        .unwrap()
        .clone()
        .ok_or_else(|| "Плеер Turbo не прошёл проверку браузера".to_string())
}

async fn show_until<F, Fut>(url: &Url, mut ready: F) -> Result<(), String>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    #[cfg(not(desktop))]
    {
        let _ = (url, &mut ready);
        return Err("Сайт просит проверку. Её можно пройти на компьютере.".into());
    }
    #[cfg(desktop)]
    {
        let app = APP
            .get()
            .cloned()
            .ok_or("Не получилось показать проверку сайта")?;
        close_window(&app);
        open_window(&app, url)?;
        let _ = app.emit(
            "site-check",
            "Сайт просит проверку. Пройди её в открывшемся окне.",
        );
        let started = std::time::Instant::now();
        let result = loop {
            if app.get_webview_window(LABEL).is_none() {
                break Err("Проверка сайта не пройдена".into());
            }
            if ready().await {
                break Ok(());
            }
            if started.elapsed() > WAIT {
                break Err("Проверка сайта заняла слишком много времени".into());
            }
            tokio::time::sleep(POLL).await;
        };
        close_window(&app);
        let _ = app.emit("site-check-done", ());
        result
    }
}

#[cfg(desktop)]
fn open_window(app: &AppHandle, url: &Url) -> Result<(), String> {
    let main = app
        .get_webview_window("main")
        .ok_or("Главное окно не найдено")?;
    let data = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join(LABEL);
    WebviewWindowBuilder::new(app, LABEL, WebviewUrl::External(url.clone()))
        .title("BrotherHub — проверка сайта")
        .data_directory(data)
        .inner_size(920.0, 740.0)
        .center()
        .always_on_top(true)
        .focused(true)
        .parent(&main)
        .map_err(|e| format!("Не получилось показать проверку сайта: {e}"))?
        .build()
        .map_err(|e| format!("Не получилось показать проверку сайта: {e}"))?;
    Ok(())
}

#[cfg(desktop)]
fn close_window(app: &AppHandle) {
    if let Some(view) = app.get_webview_window(LABEL) {
        let _ = view.destroy();
    }
}

fn remember_cookies(view: &tauri::WebviewWindow, url: &Url) {
    let Ok(cookies) = view.cookies_for_url(url.clone()) else {
        return;
    };
    let jar = cookie_jar();
    for cookie in cookies {
        let mut line = format!("{}={}", cookie.name(), cookie.value());
        if let Some(domain) = cookie.domain() {
            line.push_str("; Domain=");
            line.push_str(domain);
        }
        if let Some(path) = cookie.path() {
            line.push_str("; Path=");
            line.push_str(path);
        }
        jar.add_cookie_str(&line, url);
    }
}

fn turbo_cookie(view: &tauri::WebviewWindow) -> Option<String> {
    let cookies = view.cookies().ok()?;
    cookies.into_iter().find_map(|cookie| {
        (cookie.name() == "wd_approval" && !cookie.value().is_empty())
            .then(|| format!("wd_approval={}", cookie.value()))
    })
}

async fn page_is_clear(url: &Url) -> bool {
    let Ok(client) = reqwest::Client::builder()
        .user_agent(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
        )
        .timeout(Duration::from_secs(15))
        .cookie_provider(cookie_jar())
        .build()
    else {
        return false;
    };
    let Ok(response) = client.get(url.clone()).send().await else {
        return false;
    };
    if !response.status().is_success() {
        return false;
    }
    let Ok(html) = response.text().await else {
        return false;
    };
    !looks_like_challenge(&html) && html.len() > 200
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_challenge_pages_and_keeps_player_pages() {
        assert!(looks_like_challenge(
            "<html><div class=\"g-recaptcha\"></div><p>Я не робот</p></html>"
        ));
        assert!(looks_like_challenge(
            "<html><title>Just a moment...</title><div id=\"challenge-platform\"></div></html>"
        ));
        assert!(!looks_like_challenge(
            "<html><iframe data-lazy-src=\"https://api.zenithjs.ws/embed/movie/1354\"></iframe></html>"
        ));
        assert!(!looks_like_challenge("#EXTM3U\n#EXTINF:2.0,\nseg.ts\n"));
    }
}
