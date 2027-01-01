//! Локальный прокси для потока Lordfilm.
//!
//! Страница плеера не качает `master.m3u8` и сегменты напрямую. Скрипт
//! `cdn.js` переписывает такие ссылки в вид
//! `https://<cdn>/x-en-x/<код>`, где код — час и путь, закодированные
//! особым алфавитом. Прямые ссылки CDN какое-то время отдаёт, но после
//! нескольких запросов начинает подменять куски рекламой. Перемотка
//! как раз запрашивает новые куски и попадает уже на эту подмену.
//!
//! Плеер приложения ходит на `http://127.0.0.1:<порт>/cdn/...`, а прокси
//! сам кодирует ссылку, как страница плеера, и возвращает ответ.

use std::{
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use reqwest::Url;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{
        tcp::{OwnedReadHalf, OwnedWriteHalf},
        TcpListener, TcpStream,
    },
    time::timeout,
};

const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) \
    AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const DEFAULT_REFERER: &str = "https://api.embf.net/";
const LETTERS: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const MAPPED: &str = "DlChEXitLONYRkFjAsnBbymWzSHMqKPgQZpvwerofJTVdIuUcxaG";
const PREFIX: &str = "/cdn/";
/// Сколько ждать ответ CDN, если данные перестали приходить.
const STALL: Duration = Duration::from_secs(4);
const CONNECT: Duration = Duration::from_secs(4);

struct Clock {
    /// `unixTime` со страницы плеера.
    unix_time: i64,
    /// Когда это время прочитали.
    read_at: Instant,
}

struct Proxy {
    port: u16,
    clock: Arc<Mutex<Clock>>,
    referer: Mutex<String>,
    client: reqwest::Client,
}

static PROXY: OnceLock<Mutex<Option<Arc<Proxy>>>> = OnceLock::new();

/// Ссылка, которую можно отдать плееру: локальный адрес того же master.
pub async fn playback_url(master: &Url, unix_time: i64, referer: &str) -> Result<String, String> {
    let proxy = ensure_proxy().await?;
    *proxy.clock.lock().unwrap() = Clock {
        unix_time,
        read_at: Instant::now(),
    };
    *proxy.referer.lock().unwrap() = referer.to_string();
    local_url(proxy.port, master).ok_or_else(|| "Странная ссылка на поток".to_string())
}

/// `unixTime=…` со страницы плеера. По нему считается час в кодированной ссылке.
pub fn unix_time(html: &str) -> Option<i64> {
    let start = html.find("unixTime")?;
    let rest = html[start + "unixTime".len()..].trim_start();
    let rest = rest.strip_prefix('=')?.trim_start();
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse().ok().filter(|value| *value > 0)
}

async fn ensure_proxy() -> Result<Arc<Proxy>, String> {
    let slot = PROXY.get_or_init(|| Mutex::new(None));
    if let Some(proxy) = slot.lock().unwrap().clone() {
        return Ok(proxy);
    }
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|e| format!("Не удалось открыть локальный поток: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Не удалось открыть локальный поток: {e}"))?
        .port();
    let client = reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .connect_timeout(CONNECT)
        .pool_idle_timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| format!("Не удалось подготовить загрузку: {e}"))?;
    let proxy = Arc::new(Proxy {
        port,
        clock: Arc::new(Mutex::new(Clock {
            unix_time: now_unix(),
            read_at: Instant::now(),
        })),
        referer: Mutex::new(DEFAULT_REFERER.to_string()),
        client,
    });
    let mut guard = slot.lock().unwrap();
    if let Some(existing) = guard.clone() {
        return Ok(existing);
    }
    let serve = proxy.clone();
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let _ = stream.set_nodelay(true);
            let proxy = serve.clone();
            tokio::spawn(async move {
                let _ = handle(stream, proxy).await;
            });
        }
    });
    *guard = Some(proxy.clone());
    Ok(proxy)
}

async fn handle(stream: TcpStream, proxy: Arc<Proxy>) -> Result<(), ()> {
    let (mut reader, mut writer) = stream.into_split();
    let mut buf = vec![0u8; 16 * 1024];
    let mut filled = 0;
    loop {
        let n = reader.read(&mut buf[filled..]).await.map_err(|_| ())?;
        if n == 0 {
            return Err(());
        }
        filled += n;
        if buf[..filled].windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
        if filled == buf.len() {
            return Err(());
        }
    }
    let header = std::str::from_utf8(&buf[..filled]).map_err(|_| ())?;
    let mut lines = header.split("\r\n");
    let request = lines.next().ok_or(())?;
    let mut parts = request.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("");
    if method != "GET" && method != "HEAD" {
        let _ = write_status(&mut writer, 405, "Method Not Allowed").await;
        return Ok(());
    }
    let Some(upstream) = upstream_url(target) else {
        let _ = write_status(&mut writer, 404, "Not Found").await;
        return Ok(());
    };
    let range = lines.find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.eq_ignore_ascii_case("range")
            .then(|| value.trim().to_string())
    });
    let unix_now = {
        let clock = proxy.clock.lock().unwrap();
        clock.unix_time + clock.read_at.elapsed().as_secs() as i64
    };
    let Some(encoded) = encode_cdn_url(&upstream, unix_now) else {
        let _ = write_status(&mut writer, 502, "Bad Gateway").await;
        return Ok(());
    };
    let response = match fetch_upstream(&proxy, &encoded, range.as_deref(), &mut reader).await {
        Fetch::Response(response) => response,
        Fetch::ClientGone => return Ok(()),
        Fetch::Failed => {
            let _ = write_status(&mut writer, 502, "Bad Gateway").await;
            return Ok(());
        }
    };
    let status = response.status();
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_string();
    let content_range = response
        .headers()
        .get(reqwest::header::CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let content_length = response.content_length();
    let playlist_hint = playlist_path(&upstream) || looks_like_playlist(&content_type, &[]);
    if playlist_hint || method == "HEAD" {
        let mut body = match read_body(response, &mut reader).await {
            FetchBody::Body(body) => body,
            FetchBody::ClientGone => return Ok(()),
            FetchBody::Failed => {
                let _ = write_status(&mut writer, 502, "Bad Gateway").await;
                return Ok(());
            }
        };
        if looks_like_playlist(&content_type, &body) {
            if let Ok(text) = std::str::from_utf8(&body) {
                body = rewrite_playlist(text, proxy.port).into_bytes();
            }
        }
        let head = response_head(
            status.as_u16(),
            status.canonical_reason().unwrap_or("OK"),
            &content_type,
            Some(body.len() as u64),
            content_range.as_deref(),
            false,
        );
        writer.write_all(head.as_bytes()).await.map_err(|_| ())?;
        if method == "GET" {
            writer.write_all(&body).await.map_err(|_| ())?;
        }
        return Ok(());
    }

    // Кусок видео отдаём сразу, как только CDN начал отвечать.
    // Иначе плеер ждёт весь файл и на зависшей загрузке не может перемотать.
    let mut response = response;
    let first = match next_chunk(&mut response, &mut reader).await {
        FetchChunk::Chunk(chunk) => chunk,
        FetchChunk::End => None,
        FetchChunk::ClientGone => return Ok(()),
        FetchChunk::Failed => {
            let _ = write_status(&mut writer, 502, "Bad Gateway").await;
            return Ok(());
        }
    };
    if let Some(ref chunk) = first {
        if looks_like_playlist(&content_type, chunk) {
            let mut body = chunk.to_vec();
            match read_body(response, &mut reader).await {
                FetchBody::Body(rest) => body.extend_from_slice(&rest),
                FetchBody::ClientGone => return Ok(()),
                FetchBody::Failed => {
                    let _ = write_status(&mut writer, 502, "Bad Gateway").await;
                    return Ok(());
                }
            }
            if let Ok(text) = std::str::from_utf8(&body) {
                body = rewrite_playlist(text, proxy.port).into_bytes();
            }
            let head = response_head(
                status.as_u16(),
                status.canonical_reason().unwrap_or("OK"),
                &content_type,
                Some(body.len() as u64),
                content_range.as_deref(),
                false,
            );
            writer.write_all(head.as_bytes()).await.map_err(|_| ())?;
            writer.write_all(&body).await.map_err(|_| ())?;
            return Ok(());
        }
    }
    let chunked = content_length.is_none();
    let head = response_head(
        status.as_u16(),
        status.canonical_reason().unwrap_or("OK"),
        &content_type,
        content_length,
        content_range.as_deref(),
        chunked,
    );
    writer.write_all(head.as_bytes()).await.map_err(|_| ())?;
    if let Some(chunk) = first {
        write_chunk(&mut writer, &chunk, chunked).await?;
    }
    loop {
        match next_chunk(&mut response, &mut reader).await {
            FetchChunk::Chunk(Some(chunk)) => write_chunk(&mut writer, &chunk, chunked).await?,
            FetchChunk::Chunk(None) | FetchChunk::End => break,
            FetchChunk::ClientGone => return Ok(()),
            FetchChunk::Failed => return Err(()),
        }
    }
    if chunked {
        writer.write_all(b"0\r\n\r\n").await.map_err(|_| ())?;
    }
    Ok(())
}

enum Fetch {
    Response(reqwest::Response),
    ClientGone,
    Failed,
}

enum FetchBody {
    Body(Vec<u8>),
    ClientGone,
    Failed,
}

enum FetchChunk {
    Chunk(Option<Vec<u8>>),
    End,
    ClientGone,
    Failed,
}

async fn fetch_upstream(
    proxy: &Proxy,
    encoded: &str,
    range: Option<&str>,
    reader: &mut OwnedReadHalf,
) -> Fetch {
    for attempt in 0..2 {
        let referer = proxy.referer.lock().unwrap().clone();
        let origin = referer.trim_end_matches('/').to_string();
        let mut req = proxy
            .client
            .get(encoded)
            .header("Referer", referer)
            .header("Origin", origin);
        if let Some(range) = range {
            req = req.header("Range", range);
        }
        match wait_or_disconnect(reader, timeout(STALL, req.send())).await {
            Wait::ClientGone => return Fetch::ClientGone,
            Wait::Ready(Ok(Ok(response))) => {
                let code = response.status().as_u16();
                if attempt == 0 && matches!(code, 502 | 503 | 504) {
                    continue;
                }
                return Fetch::Response(response);
            }
            Wait::Ready(_) if attempt == 0 => continue,
            Wait::Ready(_) => return Fetch::Failed,
        }
    }
    Fetch::Failed
}

async fn read_body(mut response: reqwest::Response, reader: &mut OwnedReadHalf) -> FetchBody {
    let mut body = Vec::new();
    loop {
        match next_chunk(&mut response, reader).await {
            FetchChunk::Chunk(Some(chunk)) => body.extend_from_slice(&chunk),
            FetchChunk::Chunk(None) | FetchChunk::End => return FetchBody::Body(body),
            FetchChunk::ClientGone => return FetchBody::ClientGone,
            FetchChunk::Failed => return FetchBody::Failed,
        }
    }
}

async fn next_chunk(response: &mut reqwest::Response, reader: &mut OwnedReadHalf) -> FetchChunk {
    match wait_or_disconnect(reader, timeout(STALL, response.chunk())).await {
        Wait::ClientGone => FetchChunk::ClientGone,
        Wait::Ready(Ok(Ok(Some(chunk)))) => FetchChunk::Chunk(Some(chunk.to_vec())),
        Wait::Ready(Ok(Ok(None))) => FetchChunk::End,
        Wait::Ready(_) => FetchChunk::Failed,
    }
}

enum Wait<T> {
    Ready(T),
    ClientGone,
}

async fn wait_or_disconnect<T>(
    reader: &mut OwnedReadHalf,
    fut: impl std::future::Future<Output = T>,
) -> Wait<T> {
    let mut sink = [0u8; 1];
    tokio::pin!(fut);
    loop {
        tokio::select! {
            result = &mut fut => return Wait::Ready(result),
            read = reader.read(&mut sink) => {
                match read {
                    Ok(0) | Err(_) => return Wait::ClientGone,
                    Ok(_) => {}
                }
            }
        }
    }
}

async fn write_chunk(writer: &mut OwnedWriteHalf, chunk: &[u8], chunked: bool) -> Result<(), ()> {
    if chunk.is_empty() {
        return Ok(());
    }
    if chunked {
        let header = format!("{:X}\r\n", chunk.len());
        writer.write_all(header.as_bytes()).await.map_err(|_| ())?;
        writer.write_all(chunk).await.map_err(|_| ())?;
        writer.write_all(b"\r\n").await.map_err(|_| ())?;
    } else {
        writer.write_all(chunk).await.map_err(|_| ())?;
    }
    Ok(())
}

fn response_head(
    status: u16,
    reason: &str,
    content_type: &str,
    content_length: Option<u64>,
    content_range: Option<&str>,
    chunked: bool,
) -> String {
    let mut head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nConnection: close\r\n"
    );
    if let Some(length) = content_length {
        head.push_str(&format!("Content-Length: {length}\r\n"));
    } else if chunked {
        head.push_str("Transfer-Encoding: chunked\r\n");
    }
    if status == 206 {
        if let Some(content_range) = content_range {
            head.push_str(&format!("Content-Range: {content_range}\r\n"));
        }
        head.push_str("Accept-Ranges: bytes\r\n");
    }
    head.push_str("\r\n");
    head
}

async fn write_status(writer: &mut OwnedWriteHalf, code: u16, reason: &str) -> Result<(), ()> {
    let body = format!("HTTP/1.1 {code} {reason}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    writer.write_all(body.as_bytes()).await.map_err(|_| ())
}

fn playlist_path(url: &Url) -> bool {
    url.path().to_ascii_lowercase().contains(".m3u8")
}

fn looks_like_playlist(content_type: &str, body: &[u8]) -> bool {
    content_type.contains("mpegurl")
        || content_type.contains("m3u8")
        || body.starts_with(b"#EXTM3U")
}

/// Ссылки CDN внутри плейлиста тоже ведём через локальный прокси.
fn rewrite_playlist(playlist: &str, port: u16) -> String {
    let mut out = String::with_capacity(playlist.len() + 64);
    let mut rest = playlist;
    while let Some(pos) = rest.find("https://") {
        out.push_str(&rest[..pos]);
        let candidate = &rest[pos..];
        let end = candidate
            .find(|c: char| c == '"' || c == '\'' || c.is_whitespace())
            .unwrap_or(candidate.len());
        let raw = &candidate[..end];
        if let Ok(url) = Url::parse(raw) {
            if let Some(local) = local_url(port, &url) {
                out.push_str(&local);
                rest = &candidate[end..];
                continue;
            }
        }
        out.push_str(raw);
        rest = &candidate[end..];
    }
    out.push_str(rest);
    out
}

fn local_url(port: u16, url: &Url) -> Option<String> {
    let host = url.host_str()?.to_ascii_lowercase();
    if !is_cdn_host(&host) {
        return None;
    }
    let mut local = format!(
        "http://127.0.0.1:{port}{PREFIX}{}/{host}{}",
        url.scheme(),
        url.path()
    );
    if let Some(query) = url.query() {
        local.push('?');
        local.push_str(query);
    }
    Some(local)
}

fn upstream_url(target: &str) -> Option<Url> {
    let path = target.split_once(' ').map(|(p, _)| p).unwrap_or(target);
    let rest = path.strip_prefix(PREFIX)?;
    let (scheme, rest) = rest.split_once('/')?;
    if scheme != "https" && scheme != "http" {
        return None;
    }
    let url = Url::parse(&format!("{scheme}://{rest}")).ok()?;
    let host = url.host_str()?.to_ascii_lowercase();
    is_cdn_host(&host).then_some(url)
}

/// Кодированная ссылка, которую запрашивает страница плеера.
pub fn encode_cdn_url(url: &Url, unix_now: i64) -> Option<String> {
    let host = url.host_str()?.to_ascii_lowercase();
    if !is_cdn_host(&host) {
        return None;
    }
    if url.path().starts_with("/x-en-x/") {
        return Some(url.as_str().to_string());
    }
    let hour = ((unix_now as f64) / 3600.0).round() as i64;
    let path = match url.query() {
        Some(query) => format!("{}?{query}", url.path()),
        None => url.path().to_string(),
    };
    let payload = format!("{hour}/{path}");
    let encoded = map_letters(&base64_encode(payload.as_bytes()));
    Some(format!("{}://{host}/x-en-x/{encoded}", url.scheme()))
}

fn map_letters(input: &str) -> String {
    input
        .chars()
        .map(|ch| {
            LETTERS
                .find(ch)
                .and_then(|idx| MAPPED.chars().nth(idx))
                .unwrap_or(ch)
        })
        .collect()
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 63) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 63) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn is_cdn_host(host: &str) -> bool {
    host == "interkh.com" || host.ends_with(".interkh.com")
}

fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_unix_time_from_player_page() {
        let html = "id= 890906 , franchiseID= 94996 , unixTime= 1798842044 , lol = ', tok=\"aa\"';";
        assert_eq!(unix_time(html), Some(1_798_842_044));
        assert!(unix_time("без времени").is_none());
    }

    #[test]
    fn encodes_cdn_url_like_the_player_script() {
        let url = Url::parse(
            "https://cdnr.interkh.com/12_25_26/12/25/11/M6EAZU2W/MPEVWAV7.mp4/master.m3u8?t=1&53443d2f",
        )
        .unwrap();
        let encoded = encode_cdn_url(&url, 1_798_842_044).unwrap();
        assert_eq!(
            encoded,
            "https://cdnr.interkh.com/x-en-x/khw5kvq4Ya8xRe8aky8akp8xRp8akn8xRn9kkwylmebaya9kbEymy0Xmka5IqhAUMmXGKiyaYr0GKBQ/Kh0xOvbGkhAGShOr"
        );
        // Повторно уже кодированную ссылку не трогаем.
        let again = encode_cdn_url(&Url::parse(&encoded).unwrap(), 1_798_842_044).unwrap();
        assert_eq!(again, encoded);
    }

    #[test]
    fn local_playlist_keeps_relative_segments_on_the_proxy() {
        let master = Url::parse(
            "https://cdnr.interkh.com/x/master.m3u8?t=1",
        )
        .unwrap();
        let local = local_url(34567, &master).unwrap();
        assert_eq!(
            local,
            "http://127.0.0.1:34567/cdn/https/cdnr.interkh.com/x/master.m3u8?t=1"
        );
        let playlist = "#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,URI=\"https://cdnr.interkh.com/x/index-a1.m3u8?t=1\"\nhttps://x-bc.interkh.com/x/index-v1.m3u8?t=1\nseg-1-v1.ts?t=1\n";
        let rewritten = rewrite_playlist(playlist, 34567);
        assert!(rewritten.contains(
            "URI=\"http://127.0.0.1:34567/cdn/https/cdnr.interkh.com/x/index-a1.m3u8?t=1\""
        ));
        assert!(rewritten.contains("http://127.0.0.1:34567/cdn/https/x-bc.interkh.com/x/index-v1.m3u8?t=1"));
        assert!(rewritten.contains("seg-1-v1.ts?t=1"));
        let back = upstream_url("/cdn/https/cdnr.interkh.com/x/seg-1-v1.ts?t=1").unwrap();
        assert_eq!(back.as_str(), "https://cdnr.interkh.com/x/seg-1-v1.ts?t=1");
        assert!(upstream_url("/cdn/https/example.com/x").is_none());
        assert!(playlist_path(
            &Url::parse("https://cdnr.interkh.com/x/index-v1.m3u8?t=1").unwrap()
        ));
        assert!(!playlist_path(
            &Url::parse("https://cdnr.interkh.com/x/seg-1-v1.ts?t=1").unwrap()
        ));
    }

    #[test]
    fn segment_response_can_start_before_the_whole_file() {
        let head = response_head(
            206,
            "Partial Content",
            "video/mp2t",
            Some(1284792),
            Some("bytes 0-1284791/1284792"),
            false,
        );
        assert!(head.starts_with("HTTP/1.1 206 Partial Content\r\n"));
        assert!(head.contains("Content-Length: 1284792\r\n"));
        assert!(head.contains("Content-Range: bytes 0-1284791/1284792\r\n"));
        assert!(!head.contains("Transfer-Encoding: chunked"));
    }
}
