//! Локальный прокси для потока Alloha.
//!
//! CDN этого плеера отдаёт плейлист и сегменты только если в запросе есть
//! заголовок `Origin` страницы плеера. mpv такой заголовок сам не ставит,
//! поэтому плеер ходит на `http://127.0.0.1:<порт>/alloha/...`, а прокси
//! добавляет `Origin` и браузерный User-Agent.

use std::{
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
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
const PREFIX: &str = "/alloha/";
const STALL: Duration = Duration::from_secs(4);
const CONNECT: Duration = Duration::from_secs(4);

struct Proxy {
    port: u16,
    origin: Mutex<String>,
    referer: Mutex<String>,
    client: reqwest::Client,
}

static PROXY: OnceLock<Mutex<Option<Arc<Proxy>>>> = OnceLock::new();

/// Локальная ссылка на тот же поток. Прокси подставит Origin плеера.
pub async fn playback_url(master: &Url, origin: &str, referer: &str) -> Result<String, String> {
    let proxy = ensure_proxy().await?;
    *proxy.origin.lock().unwrap() = origin.trim_end_matches('/').to_string();
    *proxy.referer.lock().unwrap() = referer.to_string();
    local_url(proxy.port, master).ok_or_else(|| "Странная ссылка на поток".to_string())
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
        origin: Mutex::new(String::new()),
        referer: Mutex::new(String::new()),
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
    let response = match fetch_upstream(&proxy, &upstream, range.as_deref(), &mut reader).await {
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
    upstream: &Url,
    range: Option<&str>,
    reader: &mut OwnedReadHalf,
) -> Fetch {
    for attempt in 0..2 {
        let origin = proxy.origin.lock().unwrap().clone();
        let referer = proxy.referer.lock().unwrap().clone();
        let mut req = proxy
            .client
            .get(upstream.clone())
            .header("Origin", origin)
            .header("Referer", referer)
            .header("Accept-Encoding", "identity");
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
    let host = url.host_str()?;
    if url.scheme() != "https" && url.scheme() != "http" {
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
    Url::parse(&format!("{scheme}://{rest}")).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wraps_alloha_stream_into_local_url() {
        let url = Url::parse("https://cdn.example/1/abc/master.m3u8?x=1").unwrap();
        assert_eq!(
            local_url(34567, &url).as_deref(),
            Some("http://127.0.0.1:34567/alloha/https/cdn.example/1/abc/master.m3u8?x=1")
        );
        let local = local_url(34567, &url).unwrap();
        let path = local.split("34567").nth(1).unwrap();
        assert_eq!(
            upstream_url(path).unwrap().as_str(),
            "https://cdn.example/1/abc/master.m3u8?x=1"
        );
    }
}
