//! Проверка браузера у плеера Turbo.
//!
//! Страница embed сначала отвечает 403 и просит подтвердить, что открыт
//! обычный браузер. После галочки сайт ставит куку `wd_approval`, и уже
//! с ней отдаёт настройки плеера. Проверку проходит Edge или Chrome:
//! открываем embed во iframe, нажимаем галочку и забираем куку.

use std::{
    path::PathBuf,
    process::{Child, Command, Stdio},
    time::Duration,
};

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::time::{sleep, timeout};
use tokio_tungstenite::{connect_async, tungstenite::Message};

const WAIT_PAGE: Duration = Duration::from_secs(10);
const WAIT_AFTER_CLICK: Duration = Duration::from_secs(5);

struct Browser {
    child: Child,
    profile: PathBuf,
}

impl Drop for Browser {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.profile);
    }
}

/// Кука, с которой Turbo отдаёт страницу плеера.
pub async fn approval_cookie(embed: &str) -> Result<String, String> {
    let exe = browser_exe().ok_or("Для плеера Turbo нужен Edge или Chrome")?;
    let port = free_port()?;
    let profile = std::env::temp_dir().join(format!("brotherhub-turbo-{port}"));
    let _ = std::fs::remove_dir_all(&profile);
    std::fs::create_dir_all(&profile).map_err(|e| format!("Не удалось подготовить браузер: {e}"))?;

    let child = Command::new(&exe)
        .args([
            &format!("--remote-debugging-port={port}"),
            &format!("--user-data-dir={}", profile.display()),
            "--no-first-run",
            "--disable-gpu",
            "--disable-extensions",
            "--disable-sync",
            "--window-size=1280,800",
            "--window-position=40,40",
            "--remote-allow-origins=*",
            "about:blank",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Не удалось открыть браузер для Turbo: {e}"))?;
    let _browser = Browser { child, profile };

    let ws_url = wait_debug_url(port).await?;
    let (mut ws, _) = timeout(Duration::from_secs(8), connect_async(&ws_url))
        .await
        .map_err(|_| "Браузер Turbo слишком долго открывает отладку".to_string())?
        .map_err(|e| format!("Браузер Turbo не отвечает: {e}"))?;

    let mut id = 0u64;
    let page = page_target(&mut ws, &mut id).await?;
    let session = call(
        &mut ws,
        &mut id,
        "Target.attachToTarget",
        json!({ "targetId": page, "flatten": true }),
        None,
    )
    .await?
    .get("sessionId")
    .and_then(Value::as_str)
    .ok_or("Браузер Turbo не открыл вкладку")?
    .to_string();

    call(&mut ws, &mut id, "Network.enable", json!({}), Some(&session)).await?;
    call(&mut ws, &mut id, "Page.enable", json!({}), Some(&session)).await?;
    call(&mut ws, &mut id, "Runtime.enable", json!({}), Some(&session)).await?;
    call(
        &mut ws,
        &mut id,
        "Target.setAutoAttach",
        json!({ "autoAttach": true, "waitForDebuggerOnStart": false, "flatten": true }),
        Some(&session),
    )
    .await?;

    let page_url = iframe_page(embed);
    call(
        &mut ws,
        &mut id,
        "Page.navigate",
        json!({ "url": page_url }),
        Some(&session),
    )
    .await?;
    sleep(WAIT_PAGE).await;

    for y in (280..=340).step_by(8) {
        for x in (380..=450).step_by(8) {
            click(&mut ws, &mut id, &session, x, y).await?;
            sleep(Duration::from_millis(80)).await;
            if approval_from_browser(&mut ws, &mut id, &session)
                .await?
                .is_some()
            {
                break;
            }
        }
        if approval_from_browser(&mut ws, &mut id, &session)
            .await?
            .is_some()
        {
            break;
        }
    }
    sleep(WAIT_AFTER_CLICK).await;
    if let Some(cookie) = approval_from_browser(&mut ws, &mut id, &session).await? {
        return Ok(cookie);
    }
    Err("Плеер Turbo не прошёл проверку браузера".into())
}

async fn click(
    ws: &mut Ws,
    id: &mut u64,
    session: &str,
    x: i32,
    y: i32,
) -> Result<(), String> {
    for kind in ["mousePressed", "mouseReleased"] {
        call(
            ws,
            id,
            "Input.dispatchMouseEvent",
            json!({
                "type": kind,
                "x": x,
                "y": y,
                "button": "left",
                "clickCount": 1
            }),
            Some(session),
        )
        .await?;
    }
    Ok(())
}

async fn approval_from_browser(
    ws: &mut Ws,
    id: &mut u64,
    session: &str,
) -> Result<Option<String>, String> {
    let result = call(ws, id, "Network.getAllCookies", json!({}), Some(session)).await?;
    let Some(cookies) = result.get("cookies").and_then(Value::as_array) else {
        return Ok(None);
    };
    Ok(cookies.iter().find_map(|cookie| {
        let name = cookie.get("name")?.as_str()?;
        let value = cookie.get("value")?.as_str()?;
        (name == "wd_approval" && !value.is_empty()).then(|| format!("wd_approval={value}"))
    }))
}

async fn page_target(ws: &mut Ws, id: &mut u64) -> Result<String, String> {
    let result = call(ws, id, "Target.getTargets", json!({}), None).await?;
    result
        .get("targetInfos")
        .and_then(Value::as_array)
        .and_then(|targets| {
            targets.iter().find_map(|target| {
                let kind = target.get("type")?.as_str()?;
                let url = target.get("url").and_then(Value::as_str).unwrap_or("");
                (kind == "page" && url != "edge://sync-confirmation-dialog/")
                    .then(|| target.get("targetId")?.as_str().map(str::to_string))
                    .flatten()
            })
        })
        .ok_or_else(|| "Браузер Turbo не показал вкладку".into())
}

async fn wait_debug_url(port: u16) -> Result<String, String> {
    let client = reqwest::Client::new();
    for _ in 0..40 {
        if let Ok(response) = client
            .get(format!("http://127.0.0.1:{port}/json/version"))
            .send()
            .await
        {
            if let Ok(text) = response.text().await {
                if let Ok(value) = serde_json::from_str::<Value>(&text) {
                    if let Some(url) = value.get("webSocketDebuggerUrl").and_then(Value::as_str) {
                        return Ok(url.to_string());
                    }
                }
            }
        }
        sleep(Duration::from_millis(250)).await;
    }
    Err("Браузер Turbo не открыл отладочный порт".into())
}

async fn call(
    ws: &mut Ws,
    id: &mut u64,
    method: &str,
    params: Value,
    session: Option<&str>,
) -> Result<Value, String> {
    *id += 1;
    let mut payload = json!({ "id": *id, "method": method, "params": params });
    if let Some(session) = session {
        payload["sessionId"] = json!(session);
    }
    ws.send(Message::Text(payload.to_string().into()))
        .await
        .map_err(|e| format!("Браузер Turbo оборвал связь: {e}"))?;

    let want = *id;
    timeout(Duration::from_secs(8), async {
        while let Some(message) = ws.next().await {
            let message = message.map_err(|e| format!("Браузер Turbo оборвал связь: {e}"))?;
            let Message::Text(text) = message else {
                continue;
            };
            let Ok(value) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            if value.get("id").and_then(Value::as_u64) == Some(want) {
                if let Some(error) = value.get("error") {
                    return Err(format!("Браузер Turbo ответил ошибкой: {error}"));
                }
                return Ok(value.get("result").cloned().unwrap_or(Value::Null));
            }
        }
        Err("Браузер Turbo закрыл соединение".into())
    })
    .await
    .map_err(|_| "Браузер Turbo слишком долго молчит".to_string())?
}

fn iframe_page(embed: &str) -> String {
    let html = format!(
        "<!DOCTYPE html><html><body style=\"margin:0;background:#000\"><iframe src=\"{embed}\" style=\"width:100vw;height:100vh;border:0\" allow=\"autoplay; fullscreen\"></iframe></body></html>"
    );
    format!("data:text/html;charset=utf-8,{}", percent_encode(&html))
}

fn percent_encode(value: &str) -> String {
    let mut out = String::new();
    for b in value.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn free_port() -> Result<u16, String> {
    let listener = std::net::TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("Не удалось выбрать порт для Turbo: {e}"))?;
    listener
        .local_addr()
        .map(|addr| addr.port())
        .map_err(|e| format!("Не удалось выбрать порт для Turbo: {e}"))
}

fn browser_exe() -> Option<PathBuf> {
    const CANDIDATES: &[&str] = &[
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    ];
    CANDIDATES.iter().map(PathBuf::from).find(|path| path.is_file())
}

type Ws = tokio_tungstenite::WebSocketStream<
    tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
>;
