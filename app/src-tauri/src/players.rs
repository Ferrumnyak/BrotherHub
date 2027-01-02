//! Плееры киносайтов, кроме семейства Collaps (`api.<имя>/embed/…`).
//!
//! На одной странице часто стоят несколько iframe. Collaps уже умеем
//! разбирать в `sites.rs`. Здесь узнаём остальные найденные семьи и,
//! если поток можно получить обычным запросом, достаём HLS.
//!
//! HDVB кладёт в страницу `playerConfigs` с путём плейлиста и ключом.
//! POST на этот путь с заголовком `X-Csrf-Token` отдаёт список серий,
//! второй такой же запрос — ссылку на `index.m3u8`.
//!
//! Alloha кладёт список серий в `fileList`. Страницу плеера нужно
//! открыть как iframe, иначе поток не выдаётся. Запрос
//! `POST /bnsi/movies/{id}` требует заголовок `Borth`: это отпечаток
//! и переставленное значение `meta[name=viewporti]`. CDN отдаёт
//! плейлист только с `Origin` страницы плеера, поэтому ссылку
//! заворачиваем в локальный прокси.
//!
//! Kodik кладёт на страницу одноразовые подписи `urlParams` и `vInfo`.
//! POST на скрытый путь из скрипта плеера отдаёт ссылки: буквы сдвинуты
//! шифром Цезаря, потом обычный base64. Страница find-player сама
//! спрашивает ссылку у `v1.kod-api.com/get-player`.
//!
//! VeoVeo открывает iframe `/balancer-api/iframe?movie_id=…&token=…`.
//! Список серий и ссылки на `.m3u8` отдаёт
//! `/balancer-api/proxy/playlists/catalog-api/episodes` с заголовком
//! `DLE-API-TOKEN`. Vibix, Lumex и Videoseed узнаём по адресу iframe.
//! Если страница плеера сама содержит `.m3u8`, берём его.
//!
//! Turbo открывает `*.obrut.show/embed/…/content/…`. Сначала сайт
//! просит подтвердить браузер, потом кладёт настройки в `new Player("…")`.
//! Ссылка серии ведёт на `/stream/…` и после переадресации открывает HLS.

use reqwest::Url;
use serde_json::Value;

const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) \
    AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Family {
    Collaps,
    Hdvb,
    Alloha,
    Kodik,
    Vibix,
    Lumex,
    Videoseed,
    Veoveo,
    Turbo,
}

impl Family {
    pub fn label(self) -> &'static str {
        match self {
            Family::Collaps => "Collaps",
            Family::Hdvb => "HDVB",
            Family::Alloha => "Alloha",
            Family::Kodik => "Kodik",
            Family::Vibix => "Vibix",
            Family::Lumex => "Lumex",
            Family::Videoseed => "Videoseed",
            Family::Veoveo => "VeoVeo",
            Family::Turbo => "Turbo",
        }
    }

    /// Сначала семьи, у которых поток уже получается.
    pub fn rank(self) -> u8 {
        match self {
            Family::Collaps => 0,
            Family::Hdvb => 1,
            Family::Kodik => 2,
            Family::Veoveo => 3,
            Family::Alloha => 4,
            Family::Turbo => 5,
            Family::Vibix => 6,
            Family::Lumex => 7,
            Family::Videoseed => 8,
        }
    }
}

pub struct ExtraSeason {
    pub season: u32,
    pub episodes: Vec<ExtraEpisode>,
}

pub struct ExtraEpisode {
    pub episode: String,
    pub title: Option<String>,
}

pub fn family_of(url: &Url) -> Option<Family> {
    if is_collaps_player(url) {
        return Some(Family::Collaps);
    }
    let host = url.host_str()?.to_ascii_lowercase();
    let path = url.path().to_ascii_lowercase();
    if is_hdvb_url(&host, &path) {
        return Some(Family::Hdvb);
    }
    if is_alloha_url(url, &host) {
        return Some(Family::Alloha);
    }
    if is_kodik_url(&host, &path) {
        return Some(Family::Kodik);
    }
    if is_vibix_url(&host, &path) {
        return Some(Family::Vibix);
    }
    if host.contains("lumex") {
        return Some(Family::Lumex);
    }
    if host.contains("videoseed") {
        return Some(Family::Videoseed);
    }
    if is_veoveo_url(url, &path) {
        return Some(Family::Veoveo);
    }
    if is_turbo_url(&host, &path) {
        return Some(Family::Turbo);
    }
    None
}

pub fn is_extra_player(url: &Url) -> bool {
    matches!(
        family_of(url),
        Some(family) if family != Family::Collaps
    )
}

/// Ссылки на найденные плееры в HTML страницы, без YouTube и Collaps.
pub fn extra_players_in(html: &str) -> Vec<Url> {
    let html = html.replace("&amp;", "&");
    let mut found = Vec::new();
    let mut from = 0;
    while from < html.len() {
        let rest = &html[from..];
        let Some(rel) = next_url_start(rest) else {
            break;
        };
        let start = from + rel;
        let raw = take_url(&html[start..]);
        from = start + raw.len().max(1);
        let raw = if raw.starts_with("//") {
            format!("https:{raw}")
        } else {
            raw.to_string()
        };
        let Ok(url) = Url::parse(&raw) else {
            continue;
        };
        if is_extra_player(&url) && !found.iter().any(|item: &Url| item.as_str() == url.as_str()) {
            found.push(url);
        }
    }
    found
}

pub async fn resolve(
    client: &reqwest::Client,
    embed: &Url,
    referer: Option<&str>,
    season: Option<u32>,
    episode: Option<&str>,
) -> Result<String, String> {
    match family_of(embed) {
        Some(Family::Hdvb) => resolve_hdvb(client, embed, referer, season, episode).await,
        Some(Family::Kodik) => resolve_kodik(client, embed, referer, season, episode).await,
        Some(Family::Veoveo) => resolve_veoveo(client, embed, referer, season, episode).await,
        Some(Family::Alloha) => resolve_alloha(client, embed, referer, season, episode).await,
        Some(Family::Turbo) => resolve_turbo(client, embed, referer, season, episode).await,
        Some(_) => resolve_plain(client, embed, referer).await,
        None => Err("Этот плеер пока не разбирается".into()),
    }
}

pub async fn catalog(
    client: &reqwest::Client,
    embed: &Url,
    referer: Option<&str>,
) -> Vec<ExtraSeason> {
    if family_of(embed) == Some(Family::Veoveo) {
        return veoveo_catalog(client, embed, referer).await;
    }
    if family_of(embed) == Some(Family::Turbo) {
        return turbo_catalog(client, embed, referer).await;
    }
    let Ok(html) = fetch(client, embed, referer).await else {
        return Vec::new();
    };
    match family_of(embed) {
        Some(Family::Hdvb) => hdvb_catalog(client, embed, &html, referer).await,
        Some(Family::Alloha) => alloha_seasons(&html),
        Some(Family::Kodik) => kodik_catalog(client, embed, &html, referer).await,
        _ => Vec::new(),
    }
}

pub fn hdvb_config(html: &str) -> Option<(String, String, String)> {
    let value = json_after(html, "playerConfigs")?;
    let file = value.get("file")?.as_str()?.to_string();
    let key = value.get("key")?.as_str()?.to_string();
    let href = value
        .get("href")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if file.is_empty() || key.is_empty() {
        return None;
    }
    Some((file, key, href))
}

pub fn alloha_seasons(html: &str) -> Vec<ExtraSeason> {
    let Some(json) = quoted_json_after(html, "fileList") else {
        return Vec::new();
    };
    let Some(all) = json.get("all").and_then(Value::as_object) else {
        return Vec::new();
    };
    let mut seasons = Vec::new();
    for (season_key, episodes) in all {
        let Ok(season) = season_key.parse::<u32>() else {
            continue;
        };
        let Some(episodes) = episodes.as_object() else {
            continue;
        };
        let mut list = Vec::new();
        for (episode_key, _) in episodes {
            if episode_key.is_empty() {
                continue;
            }
            list.push(ExtraEpisode {
                episode: episode_key.clone(),
                title: Some(format!("{episode_key} серия")),
            });
        }
        list.sort_by(|a, b| {
            a.episode
                .parse::<u32>()
                .unwrap_or(0)
                .cmp(&b.episode.parse::<u32>().unwrap_or(0))
        });
        if !list.is_empty() {
            seasons.push(ExtraSeason {
                season,
                episodes: list,
            });
        }
    }
    seasons.sort_by_key(|season| season.season);
    seasons
}

fn is_collaps_player(url: &Url) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.to_ascii_lowercase();
    url.path().starts_with("/embed/")
        && host.starts_with("api.")
        && host.bytes().filter(|b| *b == b'.').count() == 2
        && !host.ends_with(".local")
}

fn is_hdvb_url(host: &str, path: &str) -> bool {
    if host.contains("youtube") {
        return false;
    }
    path.ends_with("/iframe")
        && (path.contains("/serial/") || path.contains("/movie/") || path.contains("/video/"))
}

fn is_alloha_url(url: &Url, host: &str) -> bool {
    if url.query_pairs().any(|(key, _)| key == "token_movie") {
        return true;
    }
    host.contains("alloha") || host.ends_with("stravers.live") || host.contains("alloha.")
}

fn is_kodik_url(host: &str, path: &str) -> bool {
    let kodik_host = host.contains("kodik") || host.contains("kodikplayer");
    kodik_host
        && (path.contains("/serial/")
            || path.contains("/seria/")
            || path.contains("/video/")
            || path.contains("/film/")
            || path.contains("find-player")
            || path.contains("/uv/"))
}

fn is_vibix_url(host: &str, path: &str) -> bool {
    host.contains("vibix")
        || host.contains("videoframe")
        || path.contains("/embed-kp/")
        || path.contains("/embed-imdb/")
}

fn is_veoveo_url(url: &Url, path: &str) -> bool {
    path.contains("/balancer-api/iframe")
        && url.query_pairs().any(|(key, value)| key == "movie_id" && !value.is_empty())
        && url.query_pairs().any(|(key, value)| key == "token" && !value.is_empty())
}

fn is_turbo_url(host: &str, path: &str) -> bool {
    host.ends_with(".obrut.show") && path.contains("/embed/") && path.contains("/content/")
}

fn next_url_start(html: &str) -> Option<usize> {
    let https = html.find("https://");
    let http = html.find("http://");
    let proto = html.find("//");
    [https, http, proto].into_iter().flatten().min()
}

fn take_url(text: &str) -> &str {
    let end = text
        .find(|c: char| {
            c == '"' || c == '\'' || c == '<' || c == '>' || c == ' ' || c == '\\' || c == ')'
        })
        .unwrap_or(text.len());
    &text[..end]
}

async fn resolve_hdvb(
    client: &reqwest::Client,
    embed: &Url,
    referer: Option<&str>,
    season: Option<u32>,
    episode: Option<&str>,
) -> Result<String, String> {
    let html = fetch(client, embed, referer).await?;
    let (file, key, href) = hdvb_config(&html).ok_or("Плеер HDVB не отдал настройки")?;
    let playlist = hdvb_playlist_url(embed, &href, &file)?;
    let body = post_hdvb(client, &playlist, embed, &key).await?;
    if let Some(stream) = stream_from_hdvb_body(&body) {
        return confirm_stream(client, &stream, embed).await;
    }
    let tree: Value = serde_json::from_str(&body)
        .map_err(|_| "Плеер HDVB отдал непонятный список серий".to_string())?;
    let file = hdvb_episode_file(&tree, season, episode)
        .ok_or("В плеере HDVB нет выбранной серии")?;
    if let Some(stream) = stream_from_hdvb_body(&file) {
        return confirm_stream(client, &stream, embed).await;
    }
    let next = hdvb_file_url(embed, &href, &file)?;
    let body = post_hdvb(client, &next, embed, &key).await?;
    let stream = stream_from_hdvb_body(&body).ok_or("Плеер HDVB не отдал видеопоток")?;
    confirm_stream(client, &stream, embed).await
}

async fn hdvb_catalog(
    client: &reqwest::Client,
    embed: &Url,
    html: &str,
    _referer: Option<&str>,
) -> Vec<ExtraSeason> {
    let Some((file, key, href)) = hdvb_config(html) else {
        return Vec::new();
    };
    let Ok(playlist) = hdvb_playlist_url(embed, &href, &file) else {
        return Vec::new();
    };
    let Ok(body) = post_hdvb(client, &playlist, embed, &key).await else {
        return Vec::new();
    };
    let Ok(tree) = serde_json::from_str::<Value>(&body) else {
        return Vec::new();
    };
    hdvb_seasons(&tree)
}

fn hdvb_seasons(tree: &Value) -> Vec<ExtraSeason> {
    let Some(list) = tree.as_array() else {
        return Vec::new();
    };
    let mut seasons = Vec::new();
    for (index, season) in list.iter().enumerate() {
        let number = season
            .get("id")
            .and_then(json_u32)
            .or_else(|| season_number(season.get("title").and_then(Value::as_str)))
            .unwrap_or((index as u32) + 1);
        let Some(folder) = season.get("folder").and_then(Value::as_array) else {
            continue;
        };
        let mut episodes = Vec::new();
        for item in folder {
            let Some(episode) = item
                .get("episode")
                .and_then(json_text)
                .or_else(|| item.get("id").and_then(json_text))
            else {
                continue;
            };
            episodes.push(ExtraEpisode {
                title: item.get("title").and_then(Value::as_str).map(str::to_string),
                episode,
            });
        }
        if !episodes.is_empty() {
            seasons.push(ExtraSeason {
                season: number,
                episodes,
            });
        }
    }
    seasons
}

fn hdvb_episode_file(tree: &Value, season: Option<u32>, episode: Option<&str>) -> Option<String> {
    let seasons = hdvb_seasons(tree);
    let list = tree.as_array()?;
    let season_no = season.or_else(|| seasons.first().map(|item| item.season))?;
    let season_json = list.iter().find(|item| {
        item.get("id").and_then(json_u32) == Some(season_no)
            || season_number(item.get("title").and_then(Value::as_str)) == Some(season_no)
    })?;
    let folder = season_json.get("folder")?.as_array()?;
    let episode_json = if let Some(episode) = episode {
        folder.iter().find(|item| {
            item.get("episode").and_then(json_text).as_deref() == Some(episode)
                || item.get("id").and_then(json_text).as_deref() == Some(episode)
        })?
    } else {
        folder.first()?
    };
    first_file(episode_json)
}

fn first_file(value: &Value) -> Option<String> {
    if let Some(file) = value.get("file").and_then(Value::as_str) {
        if !file.is_empty() {
            return Some(file.to_string());
        }
    }
    let folder = value.get("folder")?.as_array()?;
    for item in folder {
        if let Some(file) = first_file(item) {
            return Some(file);
        }
    }
    None
}

fn hdvb_playlist_url(embed: &Url, href: &str, file: &str) -> Result<Url, String> {
    if file.starts_with("http://") || file.starts_with("https://") {
        return Url::parse(file).map_err(|_| "У плеера HDVB странный адрес плейлиста".to_string());
    }
    let path = if file.starts_with('/') {
        file.to_string()
    } else {
        format!("/{file}")
    };
    if !href.is_empty() {
        return Url::parse(&format!("https://vid11.{href}{path}"))
            .map_err(|_| "У плеера HDVB странный адрес плейлиста".to_string());
    }
    embed
        .join(&path)
        .map_err(|_| "У плеера HDVB странный адрес плейлиста".to_string())
}

fn hdvb_file_url(embed: &Url, href: &str, file: &str) -> Result<Url, String> {
    if file.starts_with("http://") || file.starts_with("https://") {
        return Url::parse(file).map_err(|_| "У серии HDVB странная ссылка".to_string());
    }
    let token = file.trim_start_matches('~').trim_start_matches('#');
    let path = if file.starts_with('/') {
        file.to_string()
    } else if token.ends_with(".txt") {
        format!("/playlist/{token}")
    } else {
        format!("/playlist/{token}.txt")
    };
    hdvb_playlist_url(embed, href, &path).map_err(|_| "У серии HDVB странная ссылка".to_string())
}

fn stream_from_hdvb_body(body: &str) -> Option<String> {
    let text = body.trim().trim_matches('"');
    if text.starts_with("http://") || text.starts_with("https://") {
        if text.contains(".m3u8") || text.contains("/stream") {
            return Some(text.to_string());
        }
    }
    find_m3u8(body)
}

async fn resolve_kodik(
    client: &reqwest::Client,
    embed: &Url,
    referer: Option<&str>,
    season: Option<u32>,
    episode: Option<&str>,
) -> Result<String, String> {
    if embed.path().contains("find-player") {
        let found = kodik_find_embed(client, embed, referer).await?;
        return Box::pin(resolve_kodik(
            client,
            &found,
            Some(embed.as_str()),
            season,
            episode,
        ))
        .await;
    }
    let html = fetch(client, embed, referer).await?;
    if let Some(stream) = find_m3u8(&html) {
        return confirm_stream(client, &stream, embed).await;
    }
    if let Some(seria) = kodik_episode_embed(embed, &html, season, episode) {
        return resolve_kodik_embed(client, &seria, Some(embed.as_str())).await;
    }
    if let Some(nested) = kodik_embed_in(&html) {
        if nested.as_str() != embed.as_str() {
            let nested_html = fetch(client, &nested, Some(embed.as_str())).await?;
            if let Some(seria) = kodik_episode_embed(&nested, &nested_html, season, episode) {
                return resolve_kodik_embed(client, &seria, Some(nested.as_str())).await;
            }
            return resolve_kodik_embed(client, &nested, Some(embed.as_str())).await;
        }
    }
    if html.contains("urlParams") && html.contains("vInfo") {
        return resolve_kodik_embed(client, embed, referer).await;
    }
    Err("Плеер Kodik не отдал видеопоток".into())
}

async fn resolve_kodik_embed(
    client: &reqwest::Client,
    embed: &Url,
    referer: Option<&str>,
) -> Result<String, String> {
    let html = fetch(client, embed, referer).await?;
    let params = kodik_url_params(&html).ok_or("На странице Kodik нет подписей")?;
    let (vtype, vhash, vid) = kodik_vinfo(&html).ok_or("На странице Kodik нет данных ролика")?;
    let endpoint = kodik_endpoint(client, embed, &html).await;
    let mut api = embed.clone();
    api.set_path(&endpoint);
    api.set_query(None);
    let body = format!(
        "d={}&d_sign={}&pd={}&pd_sign={}&ref={}&ref_sign={}&bad_user=false&cdn_is_working=true&type={}&hash={}&id={}&info=%7B%7D",
        form_encode(params.get("d").map(String::as_str).unwrap_or("")),
        form_encode(params.get("d_sign").map(String::as_str).unwrap_or("")),
        form_encode(params.get("pd").map(String::as_str).unwrap_or("")),
        form_encode(params.get("pd_sign").map(String::as_str).unwrap_or("")),
        form_encode(&percent_decode(params.get("ref").map(String::as_str).unwrap_or(""))),
        form_encode(params.get("ref_sign").map(String::as_str).unwrap_or("")),
        form_encode(&vtype),
        form_encode(&vhash),
        form_encode(&vid),
    );
    let origin = player_referer(embed);
    let response = client
        .post(api)
        .header("User-Agent", USER_AGENT)
        .header("Referer", embed.as_str())
        .header("Origin", origin.trim_end_matches('/'))
        .header("Content-Type", "application/x-www-form-urlencoded; charset=UTF-8")
        .header("X-Requested-With", "XMLHttpRequest")
        .body(body)
        .send()
        .await
        .map_err(|e| format!("Плеер Kodik не отвечает: {e}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "Плеер Kodik ответил ошибкой {}",
            response.status().as_u16()
        ));
    }
    let text = response
        .text()
        .await
        .map_err(|e| format!("Не удалось прочитать ответ Kodik: {e}"))?;
    let json: Value =
        serde_json::from_str(&text).map_err(|_| "Плеер Kodik отдал непонятный ответ".to_string())?;
    let stream = kodik_best_link(&json).ok_or("Плеер Kodik не отдал видеопоток")?;
    confirm_stream(client, &stream, embed).await
}

async fn resolve_veoveo(
    client: &reqwest::Client,
    embed: &Url,
    referer: Option<&str>,
    season: Option<u32>,
    episode: Option<&str>,
) -> Result<String, String> {
    let episodes = veoveo_episodes(client, embed, referer).await?;
    let stream = veoveo_stream(&episodes, season, episode)
        .ok_or("В плеере VeoVeo нет выбранной серии")?;
    confirm_stream(client, &stream, embed).await
}

async fn veoveo_catalog(
    client: &reqwest::Client,
    embed: &Url,
    referer: Option<&str>,
) -> Vec<ExtraSeason> {
    let Ok(episodes) = veoveo_episodes(client, embed, referer).await else {
        return Vec::new();
    };
    veoveo_seasons(&episodes)
}

async fn veoveo_episodes(
    client: &reqwest::Client,
    embed: &Url,
    referer: Option<&str>,
) -> Result<Value, String> {
    let (movie_id, token) = veoveo_ids(embed).ok_or("В ссылке VeoVeo нет номера фильма")?;
    let origin = player_referer(embed);
    let url = Url::parse(&format!(
        "{origin}balancer-api/proxy/playlists/catalog-api/episodes?content-id={movie_id}"
    ))
    .map_err(|_| "Не получилось собрать адрес VeoVeo".to_string())?;
    let mut request = client
        .get(url)
        .header("User-Agent", USER_AGENT)
        .header("Accept", "application/json")
        .header("Accept-Encoding", "identity")
        .header("DLE-API-TOKEN", token)
        .header("Referer", embed.as_str());
    if let Some(referer) = referer {
        request = request.header("X-Parent-Referrer", referer);
    }
    let response = request
        .send()
        .await
        .map_err(|e| format!("Плеер VeoVeo не отвечает: {e}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "Плеер VeoVeo ответил ошибкой {}",
            response.status().as_u16()
        ));
    }
    let text = response
        .text()
        .await
        .map_err(|e| format!("Не удалось прочитать ответ VeoVeo: {e}"))?;
    serde_json::from_str(&text).map_err(|_| "Плеер VeoVeo отдал непонятный список серий".into())
}

fn veoveo_ids(url: &Url) -> Option<(String, String)> {
    let mut movie_id = None;
    let mut token = None;
    for (key, value) in url.query_pairs() {
        if key == "movie_id" && !value.is_empty() {
            movie_id = Some(value.into_owned());
        } else if key == "token" && !value.is_empty() {
            token = Some(value.into_owned());
        }
    }
    Some((movie_id?, token?))
}

fn veoveo_stream(episodes: &Value, season: Option<u32>, episode: Option<&str>) -> Option<String> {
    let list = episodes.as_array()?;
    let wanted_episode = episode.and_then(|value| value.parse::<u32>().ok());
    let mut fallback = None;
    for item in list {
        let season_order = item
            .get("season")
            .and_then(|season| season.get("order"))
            .and_then(Value::as_u64)
            .unwrap_or(0) as u32;
        let episode_order = item.get("order").and_then(Value::as_u64).unwrap_or(0) as u32;
        let Some(stream) = veoveo_item_stream(item) else {
            continue;
        };
        if fallback.is_none() {
            fallback = Some(stream.clone());
        }
        let season_ok = season.map(|wanted| wanted == season_order).unwrap_or(true);
        let episode_ok = wanted_episode
            .map(|wanted| wanted == episode_order)
            .unwrap_or(true);
        if season_ok && episode_ok {
            return Some(stream);
        }
    }
    if season.is_some() || wanted_episode.is_some() {
        None
    } else {
        fallback
    }
}

fn veoveo_item_stream(item: &Value) -> Option<String> {
    if let Some(path) = item.get("m3u8MasterFilePath").and_then(Value::as_str) {
        if path.contains(".m3u8") {
            return Some(path.to_string());
        }
    }
    let variants = item.get("episodeVariants")?.as_array()?;
    for variant in variants {
        if let Some(path) = variant.get("filepath").and_then(Value::as_str) {
            if path.contains(".m3u8") {
                return Some(path.to_string());
            }
        }
    }
    None
}

fn veoveo_seasons(episodes: &Value) -> Vec<ExtraSeason> {
    let Some(list) = episodes.as_array() else {
        return Vec::new();
    };
    let mut seasons: Vec<ExtraSeason> = Vec::new();
    for item in list {
        let season_order = item
            .get("season")
            .and_then(|season| season.get("order"))
            .and_then(Value::as_u64)
            .unwrap_or(0) as u32;
        if season_order == 0 {
            continue;
        }
        let episode_order = item.get("order").and_then(Value::as_u64).unwrap_or(0);
        if episode_order == 0 {
            continue;
        }
        let title = item
            .get("title")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .or_else(|| Some(format!("{episode_order} серия")));
        if let Some(season) = seasons.iter_mut().find(|season| season.season == season_order) {
            if season
                .episodes
                .iter()
                .any(|episode| episode.episode == episode_order.to_string())
            {
                continue;
            }
            season.episodes.push(ExtraEpisode {
                episode: episode_order.to_string(),
                title,
            });
        } else {
            seasons.push(ExtraSeason {
                season: season_order,
                episodes: vec![ExtraEpisode {
                    episode: episode_order.to_string(),
                    title,
                }],
            });
        }
    }
    for season in &mut seasons {
        season.episodes.sort_by(|a, b| {
            a.episode
                .parse::<u32>()
                .unwrap_or(0)
                .cmp(&b.episode.parse::<u32>().unwrap_or(0))
        });
    }
    seasons.sort_by_key(|season| season.season);
    seasons
}

async fn kodik_catalog(
    client: &reqwest::Client,
    embed: &Url,
    html: &str,
    referer: Option<&str>,
) -> Vec<ExtraSeason> {
    if embed.path().contains("find-player") {
        let Ok(found) = kodik_find_embed(client, embed, referer).await else {
            return Vec::new();
        };
        let Ok(found_html) = fetch(client, &found, Some(embed.as_str())).await else {
            return Vec::new();
        };
        return kodik_seasons(&found_html);
    }
    let seasons = kodik_seasons(html);
    if !seasons.is_empty() {
        return seasons;
    }
    let Some(nested) = kodik_embed_in(html) else {
        return Vec::new();
    };
    if nested.as_str() == embed.as_str() {
        return Vec::new();
    }
    let Ok(nested_html) = fetch(client, &nested, referer.or(Some(embed.as_str()))).await else {
        return Vec::new();
    };
    kodik_seasons(&nested_html)
}

fn kodik_seasons(html: &str) -> Vec<ExtraSeason> {
    let season = kodik_options(html, "serial-seasons-box")
        .into_iter()
        .find(|item| item.selected)
        .and_then(|item| item.value.parse().ok())
        .or_else(|| {
            kodik_options(html, "serial-seasons-box")
                .first()
                .and_then(|item| item.value.parse().ok())
        })
        .unwrap_or(1);
    let episodes = kodik_options(html, "serial-series-box")
        .into_iter()
        .filter(|item| !item.value.is_empty())
        .map(|item| ExtraEpisode {
            title: item.title.or_else(|| Some(format!("{} серия", item.value))),
            episode: item.value,
        })
        .collect::<Vec<_>>();
    if episodes.is_empty() {
        Vec::new()
    } else {
        vec![ExtraSeason { season, episodes }]
    }
}

struct KodikOption {
    value: String,
    id: Option<String>,
    hash: Option<String>,
    title: Option<String>,
    selected: bool,
}

fn kodik_options(html: &str, box_class: &str) -> Vec<KodikOption> {
    let Some(start) = html.find(&format!("class=\"{box_class}\"")) else {
        return Vec::new();
    };
    let rest = &html[start..];
    let end = rest.find("</select>").unwrap_or(rest.len());
    let block = &rest[..end];
    let mut options = Vec::new();
    let mut from = 0;
    while let Some(rel) = block[from..].find("<option") {
        let opt_start = from + rel;
        let Some(opt_end) = block[opt_start..].find("</option>") else {
            break;
        };
        let option = &block[opt_start..opt_start + opt_end];
        options.push(KodikOption {
            value: attr_in(option, "value").unwrap_or_default(),
            id: attr_in(option, "data-id"),
            hash: attr_in(option, "data-hash"),
            title: attr_in(option, "data-title"),
            selected: option.contains("selected"),
        });
        from = opt_start + opt_end;
    }
    options
}

fn attr_in(tag: &str, name: &str) -> Option<String> {
    let key = format!("{name}=\"");
    let start = tag.find(&key)? + key.len();
    let end = tag[start..].find('"')?;
    Some(tag[start..start + end].to_string())
}

fn kodik_episode_embed(
    embed: &Url,
    html: &str,
    season: Option<u32>,
    episode: Option<&str>,
) -> Option<Url> {
    let episode = episode?;
    if let Some(season) = season {
        let current = kodik_seasons(html).first().map(|item| item.season);
        if current.is_some_and(|current| current != season) {
            return None;
        }
    }
    let option = kodik_options(html, "serial-series-box")
        .into_iter()
        .find(|item| item.value == episode)?;
    let id = option.id?;
    let hash = option.hash?;
    let mut url = embed.clone();
    url.set_path(&format!("/seria/{id}/{hash}/720p"));
    url.set_query(None);
    Some(url)
}

async fn kodik_find_embed(
    client: &reqwest::Client,
    embed: &Url,
    referer: Option<&str>,
) -> Result<Url, String> {
    let token = kodik_public_token(client, embed).await?;
    let mut api = Url::parse("https://v1.kod-api.com/get-player")
        .map_err(|_| "Не удалось собрать запрос Kodik".to_string())?;
    {
        let mut query = api.query_pairs_mut();
        query.append_pair("token", &token);
        query.append_pair("url", embed.as_str());
        query.append_pair("title", "Player");
        query.append_pair("hasPlayer", "false");
        for key in ["kinopoiskID", "shikimoriID", "imdbID"] {
            if let Some((_, value)) = embed.query_pairs().find(|(name, _)| name == key) {
                query.append_pair(key, &value);
            }
        }
    }
    let body = fetch(client, &api, referer.or(Some(embed.as_str()))).await?;
    let json: Value =
        serde_json::from_str(&body).map_err(|_| "Kodik не отдал ссылку на плеер".to_string())?;
    if json.get("found").and_then(Value::as_bool) != Some(true) {
        return Err("В Kodik нет этого видео".into());
    }
    let link = json
        .get("link")
        .and_then(Value::as_str)
        .ok_or("Kodik не отдал ссылку на плеер")?;
    let link = if link.starts_with("//") {
        format!("https:{link}")
    } else {
        link.to_string()
    };
    Url::parse(&link).map_err(|_| "Kodik отдал странную ссылку на плеер".to_string())
}

async fn kodik_public_token(client: &reqwest::Client, embed: &Url) -> Result<String, String> {
    let script = Url::parse("https://kodik-add.com/add-players.min.js?v=2")
        .map_err(|_| "Не удалось открыть скрипт Kodik".to_string())?;
    let js = fetch(client, &script, Some(embed.as_str())).await?;
    kodik_token_in(&js).ok_or("В скрипте Kodik нет ключа поиска".into())
}

fn kodik_token_in(js: &str) -> Option<String> {
    let start = js.find("token=\"")? + "token=\"".len();
    let end = js[start..].find('"')?;
    let token = &js[start..start + end];
    if token.len() >= 16 && token.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(token.to_string())
    } else {
        None
    }
}

fn kodik_embed_in(html: &str) -> Option<Url> {
    extra_players_in(html).into_iter().find(|url| {
        family_of(url) == Some(Family::Kodik)
            && (url.path().contains("/serial/")
                || url.path().contains("/seria/")
                || url.path().contains("/video/")
                || url.path().contains("/film/"))
    })
}

fn kodik_url_params(html: &str) -> Option<std::collections::HashMap<String, String>> {
    let start = html.find("urlParams")?;
    let rest = &html[start..];
    let brace = rest.find('{')?;
    let value: Value = serde_json::Deserializer::from_str(&rest[brace..])
        .into_iter()
        .next()?
        .ok()?;
    let object = value.as_object()?;
    let mut map = std::collections::HashMap::new();
    for (key, item) in object {
        if let Some(text) = item.as_str() {
            map.insert(key.clone(), text.to_string());
        }
    }
    Some(map)
}

fn kodik_vinfo(html: &str) -> Option<(String, String, String)> {
    Some((
        quoted_after(html, "vInfo.type")?,
        quoted_after(html, "vInfo.hash")?,
        quoted_after(html, "vInfo.id")?,
    ))
}

fn quoted_after(html: &str, key: &str) -> Option<String> {
    let start = html.find(key)? + key.len();
    let rest = html[start..].trim_start().trim_start_matches('=').trim_start();
    let quote = rest.chars().next()?;
    if quote != '\'' && quote != '"' {
        return None;
    }
    let body = &rest[quote.len_utf8()..];
    let end = body.find(quote)?;
    Some(body[..end].to_string())
}

async fn kodik_endpoint(client: &reqwest::Client, embed: &Url, html: &str) -> String {
    let script = html.split("src=").find_map(|part| {
        let src = part
            .trim_start_matches(['"', '\''])
            .split(['"', '\''])
            .next()?;
        (src.contains("app.player") || src.contains("app.serial") || src.contains("player_single"))
            .then_some(src.to_string())
    });
    if let Some(script) = script {
        let url = if script.starts_with("http") {
            Url::parse(&script).ok()
        } else if script.starts_with("//") {
            Url::parse(&format!("https:{script}")).ok()
        } else {
            embed.join(&script).ok()
        };
        if let Some(url) = url {
            if let Ok(js) = fetch(client, &url, Some(embed.as_str())).await {
                if let Some(path) = kodik_atob_path(&js) {
                    return path;
                }
            }
        }
    }
    "/ftor".into()
}

fn kodik_atob_path(js: &str) -> Option<String> {
    let mut from = 0;
    while let Some(rel) = js[from..].find("atob(\"") {
        let start = from + rel + "atob(\"".len();
        let end = js[start..].find('"')?;
        let encoded = &js[start..start + end];
        if let Some(bytes) = decode_base64(encoded) {
            if let Ok(path) = String::from_utf8(bytes) {
                if path.starts_with('/') && path.len() < 32 && !path.contains('.') {
                    return Some(path);
                }
            }
        }
        from = start + end;
    }
    None
}

fn kodik_best_link(json: &Value) -> Option<String> {
    let links = json.get("links")?.as_object()?;
    let mut best: Option<(u32, String)> = None;
    for (quality, items) in links {
        let height = quality.trim_end_matches('p').parse::<u32>().unwrap_or(0);
        if height == 0 || height > 1080 {
            continue;
        }
        let Some(src) = items
            .as_array()
            .and_then(|list| list.first())
            .and_then(|item| item.get("src"))
            .and_then(Value::as_str)
        else {
            continue;
        };
        let Some(decoded) = decode_kodik_url(src) else {
            continue;
        };
        if best.as_ref().is_none_or(|(best_height, _)| height > *best_height) {
            best = Some((height, decoded));
        }
    }
    best.map(|(_, url)| url)
}

fn decode_kodik_url(value: &str) -> Option<String> {
    for shift in 0..26 {
        let rotated: String = value
            .chars()
            .map(|c| {
                if c.is_ascii_alphabetic() {
                    let base = if c.is_ascii_uppercase() { b'A' } else { b'a' };
                    (base + (c as u8 - base + shift) % 26) as char
                } else {
                    c
                }
            })
            .collect();
        let Some(bytes) = decode_base64(&rotated) else {
            continue;
        };
        let Ok(text) = String::from_utf8(bytes) else {
            continue;
        };
        if text.starts_with("//") {
            return Some(format!("https:{text}"));
        }
        if text.starts_with("http://") || text.starts_with("https://") {
            return Some(text);
        }
    }
    None
}

fn decode_base64(input: &str) -> Option<Vec<u8>> {
    fn val(b: u8) -> Option<u32> {
        match b {
            b'A'..=b'Z' => Some((b - b'A') as u32),
            b'a'..=b'z' => Some((b - b'a' + 26) as u32),
            b'0'..=b'9' => Some((b - b'0' + 52) as u32),
            b'+' | b'-' => Some(62),
            b'/' | b'_' => Some(63),
            _ => None,
        }
    }
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut acc = 0u32;
    let mut bits = 0u32;
    for b in input.bytes() {
        if b.is_ascii_whitespace() || b == b'=' {
            continue;
        }
        acc = (acc << 6) | val(b)?;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    (!out.is_empty()).then_some(out)
}

fn form_encode(value: &str) -> String {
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

fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (from_hex(bytes[i + 1]), from_hex(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn from_hex(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

const ALLOHA_FINGERPRINT: &str =
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

async fn resolve_alloha(
    client: &reqwest::Client,
    embed: &Url,
    referer: Option<&str>,
    season: Option<u32>,
    episode: Option<&str>,
) -> Result<String, String> {
    let html = fetch_alloha_page(client, embed, referer).await?;
    if let Some(stream) = find_m3u8(&html) {
        return confirm_alloha_stream(client, &stream, embed).await;
    }
    let viewport = alloha_viewport(&html).ok_or("На странице Alloha нет подписи потока")?;
    let token = alloha_token(&html).ok_or("На странице Alloha нет ключа")?;
    let lid = alloha_load_id(&html).ok_or("На странице Alloha нет номера загрузки")?;
    let file_id = alloha_file_id(&html, season, episode).ok_or("В плеере Alloha нет выбранной серии")?;
    let payload = alloha_borth_payload(&viewport);
    let origin = player_referer(embed);
    let json = post_alloha_bnsi(client, embed, &origin, &token, &lid, file_id, &payload).await?;
    let stream = alloha_best_stream(&json).ok_or("Плеер Alloha не отдал видеопоток")?;
    confirm_alloha_stream(client, &stream, embed).await
}

async fn fetch_alloha_page(
    client: &reqwest::Client,
    embed: &Url,
    referer: Option<&str>,
) -> Result<String, String> {
    let parent = referer.unwrap_or(embed.as_str());
    let response = client
        .get(embed.clone())
        .header("User-Agent", USER_AGENT)
        .header("Referer", parent)
        .header("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
        .header("Accept-Encoding", "identity")
        .header("Sec-Fetch-Dest", "iframe")
        .header("Sec-Fetch-Mode", "navigate")
        .header("Sec-Fetch-Site", "cross-site")
        .send()
        .await
        .map_err(|e| format!("Плеер Alloha не отвечает: {e}"))?;
    let status = response.status();
    let html = response
        .text()
        .await
        .map_err(|e| format!("Не удалось загрузить плеер Alloha: {e}"))?;
    if crate::captcha::looks_like_challenge(&html) {
        crate::captcha::ask_user(embed).await?;
        let retry = client
            .get(embed.clone())
            .header("User-Agent", USER_AGENT)
            .header("Referer", parent)
            .header("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
            .header("Accept-Encoding", "identity")
            .header("Sec-Fetch-Dest", "iframe")
            .header("Sec-Fetch-Mode", "navigate")
            .header("Sec-Fetch-Site", "cross-site")
            .send()
            .await
            .map_err(|e| format!("Плеер Alloha не отвечает: {e}"))?;
        if !retry.status().is_success() {
            return Err(format!(
                "Плеер Alloha ответил ошибкой {}",
                retry.status().as_u16()
            ));
        }
        let html = retry
            .text()
            .await
            .map_err(|e| format!("Не удалось загрузить плеер Alloha: {e}"))?;
        if crate::captcha::looks_like_challenge(&html) {
            return Err("Проверка сайта не пройдена".into());
        }
        return Ok(html);
    }
    if !status.is_success() {
        return Err(format!("Плеер Alloha ответил ошибкой {}", status.as_u16()));
    }
    Ok(html)
}

async fn post_alloha_bnsi(
    client: &reqwest::Client,
    embed: &Url,
    origin: &str,
    token: &str,
    lid: &str,
    file_id: u64,
    payload: &str,
) -> Result<Value, String> {
    let body = format!(
        "token={}&av1=true&autoplay=0&lid={}&audio=&subtitle=",
        form_encode(token),
        form_encode(lid)
    );
    let paths = ["/bnsi/movies/", "/bnsi/trailers/"];
    let mut last = "Плеер Alloha не отдал видеопоток".to_string();
    for path in paths {
        let mut url = embed.clone();
        url.set_path(&format!("{path}{file_id}"));
        url.set_query(None);
        let response = client
            .post(url)
            .header("User-Agent", USER_AGENT)
            .header("Referer", embed.as_str())
            .header("Origin", origin.trim_end_matches('/'))
            .header("X-Requested-With", "XMLHttpRequest")
            .header("Accept", "*/*")
            .header(
                "Content-Type",
                "application/x-www-form-urlencoded; charset=UTF-8",
            )
            .header("Accept-Encoding", "identity")
            .header("Sec-Fetch-Dest", "empty")
            .header("Sec-Fetch-Mode", "cors")
            .header("Sec-Fetch-Site", "same-origin")
            .header("Borth", format!("{ALLOHA_FINGERPRINT}|{payload}"))
            .body(body.clone())
            .send()
            .await
            .map_err(|e| format!("Плеер Alloha не отвечает: {e}"))?;
        if !response.status().is_success() {
            last = format!("Плеер Alloha ответил ошибкой {}", response.status().as_u16());
            continue;
        }
        let text = response
            .text()
            .await
            .map_err(|e| format!("Не удалось прочитать ответ Alloha: {e}"))?;
        match serde_json::from_str::<Value>(&text) {
            Ok(json) if json.get("hlsSource").is_some() => return Ok(json),
            Ok(_) => last = "Плеер Alloha отдал непонятный ответ".into(),
            Err(_) => last = "Плеер Alloha отдал непонятный ответ".into(),
        }
    }
    Err(last)
}

async fn confirm_alloha_stream(
    client: &reqwest::Client,
    stream: &str,
    embed: &Url,
) -> Result<String, String> {
    let url = Url::parse(stream).map_err(|_| "Плеер отдал странную ссылку на поток".to_string())?;
    let origin = player_referer(embed);
    let response = client
        .get(url.clone())
        .header("User-Agent", USER_AGENT)
        .header("Origin", origin.trim_end_matches('/'))
        .header("Referer", embed.as_str())
        .header("Accept-Encoding", "identity")
        .send()
        .await
        .map_err(|e| format!("Поток Alloha не отвечает: {e}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "Поток Alloha ответил ошибкой {}",
            response.status().as_u16()
        ));
    }
    let playlist = response
        .text()
        .await
        .map_err(|e| format!("Не удалось прочитать поток Alloha: {e}"))?;
    if !playlist.starts_with("#EXTM3U") {
        return Err("Плеер отдал не видеопоток".into());
    }
    crate::alloha_cdn::playback_url(&url, origin.trim_end_matches('/'), embed.as_str()).await
}

fn alloha_viewport(html: &str) -> Option<String> {
    html_attr_after(html, "viewporti", "content")
}

fn alloha_token(html: &str) -> Option<String> {
    quoted_after(html, "token:")
        .or_else(|| quoted_after(html, "token"))
        .filter(|value| value.len() >= 8)
}

fn alloha_load_id(html: &str) -> Option<String> {
    quoted_after(html, "loadId:")
        .or_else(|| quoted_after(html, "loadId"))
        .filter(|value| !value.is_empty())
}

fn html_attr_after(html: &str, marker: &str, attr: &str) -> Option<String> {
    let start = html.find(marker)?;
    let rest = &html[start..];
    let key = format!("{attr}=\"");
    let from = rest.find(&key)? + key.len();
    let end = rest[from..].find('"')?;
    let value = rest[from..from + end].trim();
    (!value.is_empty()).then(|| value.to_string())
}

pub fn alloha_file_id(html: &str, season: Option<u32>, episode: Option<&str>) -> Option<u64> {
    let json = quoted_json_after(html, "fileList")?;
    if let (Some(season), Some(episode)) = (season, episode) {
        let translations = json
            .get("all")?
            .get(season.to_string())?
            .get(episode)?
            .as_object()?;
        let preferred = json
            .get("active")
            .and_then(|active| active.get("id_translation"))
            .and_then(Value::as_u64)
            .map(|id| format!("t{id}"));
        if let Some(key) = preferred {
            if let Some(id) = translations.get(&key).and_then(|item| json_u64(item.get("id")?)) {
                return Some(id);
            }
        }
        return translations
            .values()
            .find_map(|item| item.get("id").and_then(json_u64));
    }
    json.get("active")
        .and_then(|active| active.get("id"))
        .and_then(json_u64)
}

fn json_u64(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .or_else(|| value.as_str().and_then(|text| text.parse().ok()))
}

fn alloha_best_stream(json: &Value) -> Option<String> {
    let sources = json.get("hlsSource")?.as_array()?;
    let mut best: Option<(u32, String)> = None;
    for source in sources {
        let Some(quality) = source.get("quality").and_then(Value::as_object) else {
            continue;
        };
        for (label, value) in quality {
            let Some(raw) = value.as_str() else {
                continue;
            };
            let url = raw.split(" or ").next().unwrap_or(raw).trim();
            if !url.contains(".m3u8") {
                continue;
            }
            let height = label.parse::<u32>().unwrap_or(0);
            if best.as_ref().map(|(best_h, _)| height > *best_h).unwrap_or(true) {
                best = Some((height, url.to_string()));
            }
        }
    }
    best.map(|(_, url)| url)
}

pub fn alloha_borth_payload(viewport: &str) -> String {
    alloha_gz(&alloha_gg(&alloha_ge(viewport, false), false), false)
}

fn alloha_ge(input: &str, flag: bool) -> String {
    let chars: Vec<char> = input.chars().collect();
    let n = chars.len();
    if n <= 1 {
        return input.to_string();
    }
    let mut bits = 0usize;
    while (1usize << bits) < n {
        bits += 1;
    }
    let mut counts = vec![0usize; bits + 1];
    for i in 0..n {
        counts[alloha_bit_len(i)] += 1;
    }
    let mut buckets = vec![Vec::new(); bits + 1];
    let mut offset = 0usize;
    for bit in (0..=bits).rev() {
        buckets[bit] = chars[offset..offset + counts[bit]].to_vec();
        offset += counts[bit];
    }
    let mut used = vec![0usize; bits + 1];
    let mut out = String::with_capacity(n);
    for i in 0..n {
        let bit = alloha_bit_len(i);
        out.push(buckets[bit][used[bit]]);
        used[bit] += 1;
    }
    if flag {
        alloha_rotate_left(&out)
    } else {
        out
    }
}

fn alloha_gg(input: &str, flag: bool) -> String {
    let chars: Vec<char> = input.chars().collect();
    let n = chars.len();
    if n <= 1 {
        return input.to_string();
    }
    let mut bits = 0usize;
    while (1usize << bits) < n {
        bits += 1;
    }
    let mut counts = vec![0usize; bits + 1];
    for i in 0..n {
        counts[alloha_trailing(i, bits)] += 1;
    }
    let mut buckets = vec![Vec::new(); bits + 1];
    let mut offset = 0usize;
    for bit in 0..=bits {
        buckets[bit] = chars[offset..offset + counts[bit]].to_vec();
        offset += counts[bit];
    }
    let mut used = vec![0usize; bits + 1];
    let mut out = String::with_capacity(n);
    for i in 0..n {
        let bit = alloha_trailing(i, bits);
        out.push(buckets[bit][used[bit]]);
        used[bit] += 1;
    }
    if flag {
        alloha_rotate_right(&out)
    } else {
        out
    }
}

fn alloha_gz(input: &str, flag: bool) -> String {
    let chars: Vec<char> = input.chars().collect();
    let n = chars.len();
    if n <= 1 {
        return input.to_string();
    }
    let prime = alloha_next_prime(n + 1);
    let mut used = vec![false; n];
    let mut order = Vec::with_capacity(n);
    let mut index = 0usize;
    while order.len() < n {
        index = (index + 2) % prime;
        if index < n && !used[index] {
            order.push(index);
            used[index] = true;
        }
    }
    let mut out = vec!['\0'; n];
    for (from, to) in order.into_iter().enumerate() {
        out[to] = chars[from];
    }
    let joined: String = out.into_iter().collect();
    if flag {
        alloha_rotate_left(&joined)
    } else {
        joined
    }
}

fn alloha_bit_len(value: usize) -> usize {
    if value == 0 {
        0
    } else {
        (usize::BITS - value.leading_zeros()) as usize
    }
}

fn alloha_trailing(value: usize, bits: usize) -> usize {
    if value == 0 {
        bits
    } else {
        value.trailing_zeros() as usize
    }
}

fn alloha_next_prime(mut value: usize) -> usize {
    if value < 2 {
        return 2;
    }
    loop {
        if alloha_is_prime(value) {
            return value;
        }
        value += 1;
    }
}

fn alloha_is_prime(value: usize) -> bool {
    if value < 2 {
        return false;
    }
    if value % 2 == 0 {
        return value == 2;
    }
    let mut div = 3usize;
    while div * div <= value {
        if value % div == 0 {
            return false;
        }
        div += 2;
    }
    true
}

fn alloha_rotate_left(value: &str) -> String {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return String::new();
    };
    chars.chain(std::iter::once(first)).collect()
}

fn alloha_rotate_right(value: &str) -> String {
    let mut chars: Vec<char> = value.chars().collect();
    if chars.len() <= 1 {
        return value.to_string();
    }
    let last = chars.pop().unwrap();
    std::iter::once(last).chain(chars).collect()
}

async fn resolve_turbo(
    client: &reqwest::Client,
    embed: &Url,
    referer: Option<&str>,
    season: Option<u32>,
    episode: Option<&str>,
) -> Result<String, String> {
    let html = turbo_html(client, embed, referer).await?;
    let json = turbo_player_json(&html).ok_or("На странице Turbo нет настроек плеера")?;
    let file = turbo_episode_file(&json, season, episode).ok_or("В плеере Turbo нет выбранной серии")?;
    let link = turbo_best_link(&file).ok_or("Плеер Turbo не отдал ссылку на поток")?;
    follow_turbo_stream(client, &link, embed).await
}

async fn turbo_catalog(
    client: &reqwest::Client,
    embed: &Url,
    referer: Option<&str>,
) -> Vec<ExtraSeason> {
    let Ok(html) = turbo_html(client, embed, referer).await else {
        return Vec::new();
    };
    let Some(json) = turbo_player_json(&html) else {
        return Vec::new();
    };
    turbo_seasons(&json)
}

fn turbo_cookie_cache() -> &'static std::sync::Mutex<Option<String>> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<Option<String>>> = std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(None))
}

async fn turbo_html(
    client: &reqwest::Client,
    embed: &Url,
    referer: Option<&str>,
) -> Result<String, String> {
    let cached = turbo_cookie_cache()
        .lock()
        .ok()
        .and_then(|guard| guard.clone());
    if let Some(cookie) = cached.as_deref() {
        if let Ok(html) = fetch_turbo_page(client, embed, referer, Some(cookie)).await {
            if html.contains("new Player(") {
                return Ok(html);
            }
        }
    }
    if let Ok(html) = fetch_turbo_page(client, embed, referer, None).await {
        if html.contains("new Player(") {
            return Ok(html);
        }
    }
    #[cfg(desktop)]
    {
        let cookie = match crate::turbo_confirm::approval_cookie(embed.as_str()).await {
            Ok(cookie) => cookie,
            Err(_) => crate::captcha::ask_turbo(embed).await?,
        };
        if let Ok(mut guard) = turbo_cookie_cache().lock() {
            *guard = Some(cookie.clone());
        }
        let html = fetch_turbo_page(client, embed, referer, Some(&cookie)).await?;
        if html.contains("new Player(") {
            return Ok(html);
        }
        Err("Плеер Turbo не отдал настройки после проверки браузера".into())
    }
    #[cfg(not(desktop))]
    {
        Err("Плеер Turbo просит проверку браузера".into())
    }
}

async fn fetch_turbo_page(
    client: &reqwest::Client,
    embed: &Url,
    referer: Option<&str>,
    cookie: Option<&str>,
) -> Result<String, String> {
    let parent = referer.unwrap_or(embed.as_str());
    let mut request = client
        .get(embed.clone())
        .header("User-Agent", USER_AGENT)
        .header("Referer", parent)
        .header("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
        .header("Accept-Encoding", "identity")
        .header("Sec-Fetch-Dest", "iframe")
        .header("Sec-Fetch-Mode", "navigate")
        .header("Sec-Fetch-Site", "cross-site");
    if let Some(cookie) = cookie {
        request = request.header("Cookie", cookie);
    }
    let response = request
        .send()
        .await
        .map_err(|e| format!("Плеер Turbo не отвечает: {e}"))?;
    response
        .text()
        .await
        .map_err(|e| format!("Не удалось загрузить плеер Turbo: {e}"))
}

pub fn turbo_player_json(html: &str) -> Option<Value> {
    let start = html.find("new Player(\"")? + "new Player(\"".len();
    let end = html[start..].find("\");")?;
    let mut raw = html[start..start + end].to_string();
    if raw.len() <= 73 {
        return None;
    }
    raw = raw[73..].to_string();
    raw = strip_turbo_noise(&raw);
    let bytes = decode_base64(&raw)?;
    let text = String::from_utf8(bytes).ok()?;
    serde_json::from_str(&text).ok()
}

fn strip_turbo_noise(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
            if let Some(eq) = raw[i + 2..].find('=') {
                let chunk = &raw[i + 2..i + 2 + eq];
                if !chunk.is_empty() && chunk.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/') {
                    i += 2 + eq + 1;
                    continue;
                }
            }
        }
        out.push(bytes[i] as char);
        i += 1;
    }
    out
}

fn turbo_seasons(json: &Value) -> Vec<ExtraSeason> {
    let Some(files) = json.get("file").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut seasons = Vec::new();
    for (index, season) in files.iter().enumerate() {
        let Some(episodes) = season.get("folder").and_then(Value::as_array) else {
            continue;
        };
        let season_no = season_number(season.get("title").and_then(Value::as_str))
            .unwrap_or((index as u32) + 1);
        let mut list = Vec::new();
        for (ep_index, episode) in episodes.iter().enumerate() {
            let episode_no = season_number(episode.get("title").and_then(Value::as_str))
                .map(|n| n.to_string())
                .unwrap_or_else(|| (ep_index + 1).to_string());
            list.push(ExtraEpisode {
                episode: episode_no,
                title: episode
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            });
        }
        if !list.is_empty() {
            seasons.push(ExtraSeason {
                season: season_no,
                episodes: list,
            });
        }
    }
    seasons
}

fn turbo_episode_file(json: &Value, season: Option<u32>, episode: Option<&str>) -> Option<String> {
    let files = json.get("file")?.as_array()?;
    if files.iter().all(|item| item.get("folder").is_none()) {
        return turbo_voice_file(files.first()?);
    }
    let season_item = if let Some(season) = season {
        files.iter().find(|item| {
            season_number(item.get("title").and_then(Value::as_str)) == Some(season)
        })?
    } else {
        files.first()?
    };
    let episodes = season_item.get("folder")?.as_array()?;
    let episode_item = if let Some(episode) = episode {
        episodes.iter().find(|item| {
            season_number(item.get("title").and_then(Value::as_str))
                .map(|n| n.to_string())
                .as_deref()
                == Some(episode)
                || item.get("title").and_then(Value::as_str) == Some(episode)
        })?
    } else {
        episodes.first()?
    };
    if let Some(voices) = episode_item.get("folder").and_then(Value::as_array) {
        return turbo_voice_file(voices.first()?);
    }
    turbo_voice_file(episode_item)
}

fn turbo_voice_file(item: &Value) -> Option<String> {
    item.get("file")
        .and_then(Value::as_str)
        .filter(|file| !file.is_empty())
        .map(str::to_string)
}

fn turbo_best_link(file: &str) -> Option<String> {
    let mut best: Option<(u32, String)> = None;
    let mut auto = None;
    for part in file.split(',') {
        let part = part.trim();
        let Some(rest) = part.strip_prefix('[') else {
            continue;
        };
        let Some((label, url)) = rest.split_once(']') else {
            continue;
        };
        let url = url.trim();
        if !(url.starts_with("http://") || url.starts_with("https://")) {
            continue;
        }
        let label_lc = label.to_lowercase();
        if label_lc == "авто" || label_lc == "auto" {
            auto = Some(url.to_string());
            continue;
        }
        let height = label
            .trim_end_matches('p')
            .trim_end_matches('P')
            .parse::<u32>()
            .unwrap_or(0);
        if best.as_ref().map(|(best_h, _)| height > *best_h).unwrap_or(true) {
            best = Some((height, url.to_string()));
        }
    }
    auto.or_else(|| best.map(|(_, url)| url)).or_else(|| {
        file.split(',')
            .map(str::trim)
            .find(|part| part.starts_with("http"))
            .map(str::to_string)
    })
}

async fn follow_turbo_stream(
    client: &reqwest::Client,
    link: &str,
    embed: &Url,
) -> Result<String, String> {
    let url = Url::parse(link).map_err(|_| "Плеер Turbo отдал странную ссылку на поток".to_string())?;
    let origin = player_referer(embed);
    let response = client
        .get(url)
        .header("User-Agent", USER_AGENT)
        .header("Referer", embed.as_str())
        .header("Origin", origin.trim_end_matches('/'))
        .header("Accept-Encoding", "identity")
        .send()
        .await
        .map_err(|e| format!("Поток Turbo не отвечает: {e}"))?;
    let final_url = response.url().clone();
    let text = response
        .text()
        .await
        .map_err(|e| format!("Не удалось открыть поток Turbo: {e}"))?;
    if text.starts_with("#EXTM3U") {
        Ok(final_url.to_string())
    } else {
        Err("Плеер Turbo отдал не видеопоток".into())
    }
}

async fn resolve_plain(
    client: &reqwest::Client,
    embed: &Url,
    referer: Option<&str>,
) -> Result<String, String> {
    let html = fetch(client, embed, referer).await?;
    if html.contains("ещё не добавлен") || html.contains("еще не добавлен") {
        return Err("В этом плеере нет видео".into());
    }
    if let Some(stream) = find_m3u8(&html) {
        return confirm_stream(client, &stream, embed).await;
    }
    Err("Плеер не отдал видеопоток".into())
}

async fn confirm_stream(
    client: &reqwest::Client,
    stream: &str,
    embed: &Url,
) -> Result<String, String> {
    let url = Url::parse(stream).map_err(|_| "Плеер отдал странную ссылку на поток".to_string())?;
    let referer = player_referer(embed);
    let playlist = fetch(client, &url, Some(&referer)).await?;
    if playlist.starts_with("#EXTM3U") {
        Ok(stream.to_string())
    } else {
        Err("Плеер отдал не видеопоток".into())
    }
}

async fn fetch(
    client: &reqwest::Client,
    url: &Url,
    referer: Option<&str>,
) -> Result<String, String> {
    let mut request = client.get(url.clone()).header("User-Agent", USER_AGENT);
    if let Some(referer) = referer {
        request = request.header("Referer", referer);
    }
    let response = request
        .send()
        .await
        .map_err(|e| format!("Плеер не отвечает: {e}"))?;
    let status = response.status();
    let html = response
        .text()
        .await
        .map_err(|e| format!("Не удалось загрузить плеер: {e}"))?;
    if crate::captcha::looks_like_challenge(&html) {
        crate::captcha::ask_user(url).await?;
        let mut retry = client.get(url.clone()).header("User-Agent", USER_AGENT);
        if let Some(referer) = referer {
            retry = retry.header("Referer", referer);
        }
        let response = retry
            .send()
            .await
            .map_err(|e| format!("Плеер не отвечает: {e}"))?;
        if !response.status().is_success() {
            return Err(format!("Плеер ответил ошибкой {}", response.status().as_u16()));
        }
        let html = response
            .text()
            .await
            .map_err(|e| format!("Не удалось загрузить плеер: {e}"))?;
        if crate::captcha::looks_like_challenge(&html) {
            return Err("Проверка сайта не пройдена".into());
        }
        return Ok(html);
    }
    if !status.is_success() {
        return Err(format!("Плеер ответил ошибкой {}", status.as_u16()));
    }
    Ok(html)
}

async fn post_hdvb(
    client: &reqwest::Client,
    url: &Url,
    embed: &Url,
    key: &str,
) -> Result<String, String> {
    let origin = player_referer(embed);
    let response = client
        .post(url.clone())
        .header("User-Agent", USER_AGENT)
        .header("Referer", embed.as_str())
        .header("Origin", origin.trim_end_matches('/'))
        .header("Content-Type", "application/x-www-form-urlencoded")
        .header("X-CSRF-TOKEN", key)
        .send()
        .await
        .map_err(|e| format!("Плеер HDVB не отвечает: {e}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "Плеер HDVB ответил ошибкой {}",
            response.status().as_u16()
        ));
    }
    response
        .text()
        .await
        .map_err(|e| format!("Не удалось прочитать ответ HDVB: {e}"))
}

fn player_referer(url: &Url) -> String {
    match url.host_str() {
        Some(host) => format!("https://{host}/"),
        None => url.as_str().to_string(),
    }
}

fn json_after(html: &str, key: &str) -> Option<Value> {
    let start = html.find(key)? + key.len();
    let rest = html[start..].trim_start().trim_start_matches('=').trim_start();
    serde_json::Deserializer::from_str(rest)
        .into_iter::<Value>()
        .next()?
        .ok()
}

fn quoted_json_after(html: &str, key: &str) -> Option<Value> {
    let start = html.find(key)?;
    let rest = &html[start..];
    let quote = rest.find('\'')?;
    let body = &rest[quote + 1..];
    let end = body.find('\'')?;
    serde_json::from_str(&body[..end]).ok()
}

fn find_m3u8(html: &str) -> Option<String> {
    let html = html.replace("\\/", "/");
    let mut from = 0;
    while let Some(pos) = html[from..].find("https://") {
        let start = from + pos;
        let rest = &html[start..];
        let end = rest
            .find(|c: char| {
                c == '"' || c == '\'' || c == '\\' || c == '<' || c == '>' || c.is_whitespace()
            })
            .unwrap_or(rest.len());
        let candidate = &rest[..end];
        if candidate.contains(".m3u8") {
            return Some(candidate.to_string());
        }
        from = start + "https://".len();
    }
    None
}

fn json_text(value: &Value) -> Option<String> {
    match value {
        Value::String(text) if !text.is_empty() => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        _ => None,
    }
}

fn json_u32(value: &Value) -> Option<u32> {
    match value {
        Value::Number(number) => number.as_u64().map(|n| n as u32),
        Value::String(text) => text.parse().ok(),
        _ => None,
    }
}

fn season_number(title: Option<&str>) -> Option<u32> {
    let title = title?;
    let digits: String = title.chars().filter(|c| c.is_ascii_digit()).collect();
    digits.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognises_found_player_families() {
        let hdvb = Url::parse(
            "https://vid1709237402.fotpro135alto.com/serial/fe8cb6c476d0d94c83ff34b54286c5971009dafa26f99e71b55131a55837d13d/iframe",
        )
        .unwrap();
        assert_eq!(family_of(&hdvb), Some(Family::Hdvb));

        let alloha = Url::parse(
            "https://cdn.lordfilm64.com/?token_movie=505d3eb02ac1b4fb70954f5001950f&token=ec4acf58bc9bf62f8be18cad95484c",
        )
        .unwrap();
        assert_eq!(family_of(&alloha), Some(Family::Alloha));

        let kodik =
            Url::parse("https://kodikplayer.com/serial/40036/ec2d532f011c0a60f57cd1099dbdf1ac/720p")
                .unwrap();
        assert_eq!(family_of(&kodik), Some(Family::Kodik));
        let kodik_find =
            Url::parse("https://kodikplayer.com/find-player?kinopoiskID=749374").unwrap();
        assert_eq!(family_of(&kodik_find), Some(Family::Kodik));

        let vibix = Url::parse("https://675812196.videoframe2.com/embed-kp/412344").unwrap();
        assert_eq!(family_of(&vibix), Some(Family::Vibix));

        let lumex = Url::parse("https://p.lumex.space/embed/1").unwrap();
        assert_eq!(family_of(&lumex), Some(Family::Lumex));

        let videoseed = Url::parse("https://videoseed.tv/player/412344").unwrap();
        assert_eq!(family_of(&videoseed), Some(Family::Videoseed));

        let veoveo = Url::parse(
            "https://kurolesya.link/balancer-api/iframe?movie_id=2368&token=abc",
        )
        .unwrap();
        assert_eq!(family_of(&veoveo), Some(Family::Veoveo));

        let turbo = Url::parse("https://64650e1b.obrut.show/embed/UTN/content/QN4IjN").unwrap();
        assert_eq!(family_of(&turbo), Some(Family::Turbo));

        let collaps = Url::parse("https://api.datavex.ws/embed/movie/454").unwrap();
        assert_eq!(family_of(&collaps), Some(Family::Collaps));
        assert!(!is_extra_player(&collaps));
    }

    #[test]
    fn finds_extra_players_on_page() {
        let html = r#"
            <iframe src="https://www.youtube.com/embed/abc"></iframe>
            <iframe src="https://cdn.lordfilm64.com/?token_movie=aa&token=bb"></iframe>
            <iframe src="https://vid1.fotpro135alto.com/serial/hash/iframe"></iframe>
            <iframe src="//api.datavex.ws/embed/movie/454"></iframe>
        "#;
        let found = extra_players_in(html);
        assert_eq!(found.len(), 2);
        assert_eq!(family_of(&found[0]), Some(Family::Alloha));
        assert_eq!(family_of(&found[1]), Some(Family::Hdvb));
    }

    #[test]
    fn reads_hdvb_player_configs() {
        let html = r#"var playerConfigs = {"file":"\/playlist\/abc.txt","key":"secret!","title":""};"#;
        let (file, key, href) = hdvb_config(html).unwrap();
        assert_eq!(file, "/playlist/abc.txt");
        assert_eq!(key, "secret!");
        assert!(href.is_empty());
    }

    #[test]
    fn reads_alloha_file_list() {
        let html = r#"const fileList = JSON.parse('{"type":"serial","all":{"1":{"1":{"t66":{}},"2":{"t66":{}}},"2":{"1":{"t66":{}}}}}');"#;
        let seasons = alloha_seasons(html);
        assert_eq!(seasons.len(), 2);
        assert_eq!(seasons[0].season, 1);
        assert_eq!(seasons[0].episodes.len(), 2);
        assert_eq!(seasons[1].episodes[0].episode, "1");
    }

    #[test]
    fn builds_alloha_borth_payload() {
        assert_eq!(alloha_ge("abcdefgh", false), "hgefabcd");
        assert_eq!(alloha_ge("abcdefgh", true), "gefabcdh");
        assert_eq!(alloha_gg("abcdefgh", false), "haebgcfd");
        assert_eq!(alloha_gg("abcdefgh", true), "dhaebgcf");
        assert_eq!(
            alloha_borth_payload(
                "4RNkN11Y5iLoHcF93YhjCZrJCkWyknCk0WkSNlgx91NN1IVZ84hrU0OJUWTaVTVGUTDjX2lkUWbSOZYdONOSeMbW"
            ),
            "STJYWVNZbGNjeUl8MTc5ODg4Njk3OXxhS2hiUl9rWkNrbC1USkFLOWN0Zy1YYkNOdnZoUC1JWk1CT0I4aW9HVkVR"
        );
    }

    #[test]
    fn picks_alloha_episode_file() {
        let html = r#"const fileList = JSON.parse('{"type":"serial","active":{"id":18508,"id_translation":66},"all":{"1":{"2":{"t66":{"id":18100},"t96":{"id":18101}}},"7":{"12":{"t66":{"id":18508}}}}}');"#;
        assert_eq!(alloha_file_id(html, None, None), Some(18508));
        assert_eq!(alloha_file_id(html, Some(1), Some("2")), Some(18100));
        assert_eq!(alloha_file_id(html, Some(7), Some("12")), Some(18508));
    }

    #[test]
    fn picks_best_alloha_stream() {
        let json = serde_json::json!({
            "hlsSource": [{
                "quality": {
                    "360": "https://cdn.example/360.m3u8",
                    "720": "https://cdn.example/720.m3u8 or https://backup.example/720.m3u8"
                }
            }]
        });
        assert_eq!(
            alloha_best_stream(&json).as_deref(),
            Some("https://cdn.example/720.m3u8")
        );
    }

    #[test]
    fn picks_hdvb_episode_file() {
        let tree = serde_json::json!([
            {
                "title": "Сезон 1",
                "id": "1",
                "folder": [
                    {
                        "episode": "1",
                        "title": "1 серия",
                        "folder": [{ "file": "~one", "title": "Дубляж" }]
                    },
                    {
                        "episode": "2",
                        "title": "2 серия",
                        "folder": [{ "file": "~two", "title": "Дубляж" }]
                    }
                ]
            }
        ]);
        assert_eq!(
            hdvb_episode_file(&tree, Some(1), Some("2")).as_deref(),
            Some("~two")
        );
        let embed = Url::parse("https://vid1.example.com/serial/hash/iframe").unwrap();
        assert_eq!(
            hdvb_file_url(&embed, "sevstar933krop.com", "~two")
                .unwrap()
                .as_str(),
            "https://vid11.sevstar933krop.com/playlist/two.txt"
        );
    }

    #[test]
    fn reads_kodik_page_fields() {
        let html = r#"
            var urlParams = '{"d":"shikimori.one","d_sign":"abc:1","pd":"kodikplayer.com","pd_sign":"def:1","ref":"https%3A%2F%2Fshikimori.one%2F","ref_sign":"ghi:1"}';
            vInfo.type = 'seria';
            vInfo.hash = '6b237a493522baeb7b2d4cc2eb8a7376';
            vInfo.id = '984052';
        "#;
        let params = kodik_url_params(html).unwrap();
        assert_eq!(params.get("d").map(String::as_str), Some("shikimori.one"));
        assert_eq!(
            percent_decode(params.get("ref").unwrap()),
            "https://shikimori.one/"
        );
        assert_eq!(
            kodik_vinfo(html).unwrap(),
            (
                "seria".into(),
                "6b237a493522baeb7b2d4cc2eb8a7376".into(),
                "984052".into()
            )
        );
        assert_eq!(
            kodik_atob_path(r#"url:atob("L2Z0b3I="),cache:!1"#).as_deref(),
            Some("/ftor")
        );
    }

    #[test]
    fn decodes_kodik_shifted_link() {
        let plain = "//cloud2.solodcdn.com/useruploads/demo/480.mp4:hls:manifest.m3u8";
        let encoded = encode_base64(plain.as_bytes());
        let shifted: String = encoded
            .chars()
            .map(|c| {
                if c.is_ascii_alphabetic() {
                    let base = if c.is_ascii_uppercase() { b'A' } else { b'a' };
                    (base + (c as u8 - base + 26 - 18) % 26) as char
                } else {
                    c
                }
            })
            .collect();
        assert_eq!(
            decode_kodik_url(&shifted).as_deref(),
            Some("https://cloud2.solodcdn.com/useruploads/demo/480.mp4:hls:manifest.m3u8")
        );
    }

    #[test]
    fn reads_kodik_serial_episodes() {
        let html = r#"
          <div class="serial-seasons-box"><select>
            <option value="4" selected="selected" data-title="4 сезон">4 сезон</option>
          </select></div>
          <div class="serial-series-box"><select>
            <option value="1" data-id="945650" data-hash="aaa" data-title="1 серия">1 серия</option>
            <option value="2" data-id="948288" data-hash="bbb" data-title="2 серия" selected="selected">2 серия</option>
          </select></div>
        "#;
        let seasons = kodik_seasons(html);
        assert_eq!(seasons[0].season, 4);
        assert_eq!(seasons[0].episodes[1].episode, "2");
        let embed = Url::parse("https://kodikplayer.com/serial/40036/hash/720p").unwrap();
        let seria = kodik_episode_embed(&embed, html, Some(4), Some("1")).unwrap();
        assert_eq!(seria.path(), "/seria/945650/aaa/720p");
        assert_eq!(
            kodik_token_in(r#"r.token="447d179e875efe44217f20d1ee2146be",i.year"#).as_deref(),
            Some("447d179e875efe44217f20d1ee2146be")
        );
    }

    #[test]
    fn reads_veoveo_episode_list() {
        let json = serde_json::json!([
            {
                "title": "Пилот",
                "order": 1,
                "season": { "order": 1 },
                "m3u8MasterFilePath": null,
                "episodeVariants": [{ "filepath": "https://cdn.example/one.m3u8?pl=1" }]
            },
            {
                "title": "Вторая",
                "order": 2,
                "season": { "order": 1 },
                "m3u8MasterFilePath": "https://cdn.example/two.m3u8",
                "episodeVariants": []
            },
            {
                "title": null,
                "order": 1,
                "season": { "order": 2 },
                "episodeVariants": [{ "filepath": "https://cdn.example/s2e1.m3u8" }]
            }
        ]);
        let seasons = veoveo_seasons(&json);
        assert_eq!(seasons.len(), 2);
        assert_eq!(seasons[0].episodes.len(), 2);
        assert_eq!(
            veoveo_stream(&json, Some(1), Some("2")).as_deref(),
            Some("https://cdn.example/two.m3u8")
        );
        assert_eq!(
            veoveo_stream(&json, Some(2), Some("1")).as_deref(),
            Some("https://cdn.example/s2e1.m3u8")
        );
        let movie = serde_json::json!([{
            "order": 0,
            "season": { "order": 0 },
            "episodeVariants": [{ "filepath": "https://cdn.example/movie.m3u8" }]
        }]);
        assert!(veoveo_seasons(&movie).is_empty());
        assert_eq!(
            veoveo_stream(&movie, None, None).as_deref(),
            Some("https://cdn.example/movie.m3u8")
        );
    }

    #[test]
    fn reads_turbo_player_playlist() {
        let json = r#"{"file":[{"title":"1 сезон","folder":[{"title":"2 эпизод","folder":[{"title":"DUB | ТВ3","file":"[720p]https://cdn.example/720,[Авто]https://cdn.example/auto"}]}]}]}"#;
        let encoded = encode_base64(json.as_bytes());
        let html = format!("new Player(\"1234567890123456789012345678901234567890123456789012345678901234567890123{encoded}\");");
        let parsed = turbo_player_json(&html).unwrap();
        let seasons = turbo_seasons(&parsed);
        assert_eq!(seasons.len(), 1);
        assert_eq!(seasons[0].season, 1);
        assert_eq!(seasons[0].episodes[0].episode, "2");
        let file = turbo_episode_file(&parsed, Some(1), Some("2")).unwrap();
        assert_eq!(turbo_best_link(&file).as_deref(), Some("https://cdn.example/auto"));
    }

    fn encode_base64(bytes: &[u8]) -> String {
        const TABLE: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut out = String::new();
        for chunk in bytes.chunks(3) {
            let a = chunk[0] as u32;
            let b = chunk.get(1).copied().unwrap_or(0) as u32;
            let c = chunk.get(2).copied().unwrap_or(0) as u32;
            let n = (a << 16) | (b << 8) | c;
            out.push(TABLE[((n >> 18) & 63) as usize] as char);
            out.push(TABLE[((n >> 12) & 63) as usize] as char);
            if chunk.len() > 1 {
                out.push(TABLE[((n >> 6) & 63) as usize] as char);
            }
            if chunk.len() > 2 {
                out.push(TABLE[(n & 63) as usize] as char);
            }
        }
        out
    }
}
