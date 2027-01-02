//! Сайты, которые yt-dlp открыть не может, но поток у них обычный.
//!
//! Ссылку на страницу превращаем в прямую ссылку на поток, а её плеер
//! играет сам, без yt-dlp. В комнату по-прежнему уходит ссылка на
//! страницу — каждый участник разбирает её у себя.
//!
//! Поддерживаются телеканал «Ю» (u-tv.ru), Lordfilm (lordfilm.ru, lordfilm.md
//! и зеркала, в имени которых есть `lordfilm`, `lordserial` или `filmlord`)
//! и Zona (`zona.movie` и зеркала). На странице также узнаём HDVB, Alloha,
//! Kodik, Vibix, Lumex и Videoseed: поток берём у того плеера, который его отдал.
//!
//! У «Ю» плеер EdgePlayer отдаёт обычный HLS без шифрования:
//! - на странице серии есть
//!   `data-edge-player="https://media.u-tv.ru/videos/<id>?..."`;
//! - сам поток лежит в `https://media.u-tv.ru/videos/<id>/master.m3u8`.
//!
//! У Lordfilm:
//! - в атрибуте `data-player` лежит список роликов в base64 (JSON):
//!   `[{"name": …, "players": [{"name": …, "url": …}, …]}]`. На странице
//!   фильма первыми часто стоят обзоры с YouTube, а сам фильм ниже.
//!   Берём плееры того же семейства: `api.embf.net`, `api.namy.ws`,
//!   `api.datavex.ws` и другие `api.<имя>.<зона>` с путём `/embed/…`.
//!   Ссылка может быть без `https:`, вида `//api.datavex.ws/embed/…`.
//!   Остальные плееры пропускаем;
//! - на зеркалах вроде lordserials и lordfilm.md списка `data-player` нет:
//!   ссылка на плеер стоит в iframe и в кнопках серий;
//! - такой плеер кладёт в HTML ссылку на `master.m3u8`.
//!   У сериала в плейлисте первой может быть нулевая серия, а текущая
//!   указана отдельно — берём HLS текущей серии. Перед запуском скрипт
//!   дописывает к ссылке параметр-токен. Имя переменной меняется, рядом
//!   в строке лежит ложное значение, а в другом месте страницы есть
//!   похожая склейка `'&'+k` для статистики — их брать нельзя;
//! - master-плейлист отдаём плееру целиком: у отдельного видеоварианта
//!   (`index-v1.m3u8`) нет звука — дорожки идут отдельно в группе `audio0`,
//!   и плеер подхватывает их только из master-плейлиста. Поэтому качество
//!   для Lordfilm выбирает сам плеер;
//! - сегменты CDN (`*.interkh.com`) проверяют User-Agent: на `mpv`/`Lavf`
//!   отвечают `410 Gone`. Поэтому поток играется мимо yt-dlp с браузерным
//!   `user-agent` (см. `player.rs`, `load_site` и `stream_user_agent`).
//! - прямые ссылки CDN после нескольких запросов начинают отдавать рекламу.
//!   Страница плеера ходит по кодированным ссылкам `/x-en-x/…` — плеер
//!   приложения делает так же через локальный прокси (`lordfilm_cdn.rs`).

use std::time::Duration;

use reqwest::Url;
use serde::Serialize;

const TIMEOUT: Duration = Duration::from_secs(15);
const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) \
    AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

fn http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .timeout(TIMEOUT)
        .cookie_provider(crate::captcha::cookie_jar())
        .build()
        .map_err(|e| format!("Не удалось подготовить загрузку: {e}"))
}

/// Нужно ли разбирать ссылку здесь, а не отдавать её yt-dlp.
pub fn handles(url: &str) -> bool {
    Url::parse(url.trim())
        .ok()
        .and_then(|u| {
            u.host_str().map(|h| {
                is_utv_host(h)
                    || is_lordfilm_url(&u)
                    || is_zona_host(h)
                    || crate::players::is_extra_player(&u)
            })
        })
        .unwrap_or(false)
}

/// Зеркало с незнакомым доменом: страница сама содержит известный плеер.
pub async fn page_handles(url: &str) -> bool {
    let Ok(url) = Url::parse(url.trim()) else {
        return false;
    };
    if handles(url.as_str()) || !can_probe_page(&url) {
        return false;
    }
    let Ok(client) = http_client() else {
        return false;
    };
    let Ok(page) = fetch_page(&client, &clean_page_url(&url), None).await else {
        return false;
    };
    crate::captcha::looks_like_challenge(&page) || page_has_stream_player(&page)
}

/// Прямая ссылка на поток для плеера. `quality` — высота кадра
/// (`None` — авто, до 1080p); для Lordfilm учитывается только у плеера
/// (мы отдаём master-плейлист, иначе пропадёт звук).
pub async fn resolve(url: &str, quality: Option<u32>) -> Result<String, String> {
    let url = Url::parse(url.trim()).map_err(|_| "Не получилось разобрать ссылку".to_string())?;
    let client = http_client()?;

    if url.host_str().is_some_and(is_utv_host) {
        resolve_utv(&client, &url, quality).await
    } else {
        resolve_lordfilm(&client, &url).await
    }
}

/// User-Agent, с которым плееру нужно открывать прямой поток этого сайта
/// (`None` — хватит стандартного плеера). CDN плеера embf требует браузерный.
pub fn stream_user_agent(url: &str) -> Option<&'static str> {
    let host = Url::parse(url).ok()?.host_str()?.to_ascii_lowercase();
    if host == "127.0.0.1" || is_utv_host(&host) {
        return None;
    }
    Some(USER_AGENT)
}

async fn resolve_utv(
    client: &reqwest::Client,
    url: &Url,
    quality: Option<u32>,
) -> Result<String, String> {
    // Ссылка прямо на плеер — страницу качать не нужно.
    let player = match video_dir(url) {
        Some(_) => url.clone(),
        None => {
            let page = fetch(client, url).await?;
            let found = edge_player_url(&page).ok_or(
                "На этой странице нет видео. Открой страницу конкретной серии \
                 (…/episodes/…), а не всей передачи",
            )?;
            url.join(&found)
                .map_err(|_| "На странице странная ссылка на видео".to_string())?
        }
    };
    let dir = video_dir(&player).ok_or("На странице странная ссылка на видео")?;
    let master = dir
        .join("master.m3u8")
        .map_err(|_| "Не получилось собрать ссылку на поток".to_string())?;

    let playlist = fetch(client, &master).await?;
    if !playlist.starts_with("#EXTM3U") {
        return Err("Сайт отдал не видеопоток — возможно, видео сняли".into());
    }
    match pick_variant(&playlist, quality) {
        Some(uri) => master
            .join(&uri)
            .map(String::from)
            .map_err(|_| "В потоке странная ссылка на качество".to_string()),
        // Список без вариантов качества — это уже сам поток.
        None => Ok(master.into()),
    }
}

async fn resolve_lordfilm(client: &reqwest::Client, url: &Url) -> Result<String, String> {
    let choice = choice_from(url);
    let parts = lordfilm_parts(client, url).await?;
    let selected = select_part(&parts, choice.part.as_deref())?;
    let candidates: Vec<&Part> = if choice.part.is_some() {
        vec![selected]
    } else {
        parts.iter().take(8).collect()
    };

    // Если часть не выбрана, переберём несколько первых: вдруг первая без потока.
    for part in candidates {
        let embed = embed_for(&part.embed, choice.season, choice.episode.as_deref());
        if crate::players::is_extra_player(&embed) {
            if let Ok(stream) = crate::players::resolve(
                client,
                &embed,
                Some(url.as_str()),
                choice.season,
                choice.episode.as_deref(),
            )
            .await
            {
                return Ok(stream);
            }
            continue;
        }
        let Ok((embed, html)) = fetch_player_html(client, &embed).await else {
            continue;
        };
        let Some(m3u8) = stream_url_for(&html, choice.season, choice.episode.as_deref()) else {
            continue;
        };
        // Скрипт плеера дописывает токен к ссылке перед запуском.
        let m3u8 = match player_token(&html) {
            Some(token) => append_query_flag(&m3u8, &token),
            None => m3u8,
        };
        let Ok(master) = Url::parse(&m3u8) else {
            continue;
        };
        let Some(unix_time) = crate::lordfilm_cdn::unix_time(&html) else {
            continue;
        };
        let Some(encoded) = crate::lordfilm_cdn::encode_cdn_url(&master, unix_time)
            .and_then(|url| Url::parse(&url).ok())
        else {
            continue;
        };
        let referer = player_referer(&embed);
        if let Ok(playlist) = fetch_cdn(client, &encoded, &referer).await {
            if playlist.starts_with("#EXTM3U") {
                return crate::lordfilm_cdn::playback_url(&master, unix_time, &referer).await;
            }
        }
    }
    Err("Плееры не отдали видеопоток — возможно, видео недоступно".into())
}

/// Список частей, сезонов и серий для ведущего.
#[derive(Clone, Serialize)]
pub struct LordfilmCatalog {
    pub parts: Vec<LordfilmPart>,
    pub part: Option<String>,
    pub season: Option<u32>,
    pub episode: Option<String>,
    pub title: Option<String>,
}

#[derive(Clone, Serialize)]
pub struct LordfilmPart {
    pub id: String,
    pub name: String,
    pub seasons: Vec<LordfilmSeason>,
}

#[derive(Clone, Serialize)]
pub struct LordfilmSeason {
    pub season: u32,
    pub episodes: Vec<LordfilmEpisode>,
}

#[derive(Clone, Serialize)]
pub struct LordfilmEpisode {
    pub episode: String,
    pub title: Option<String>,
}

#[tauri::command]
pub async fn lordfilm_catalog(url: String) -> Result<LordfilmCatalog, String> {
    let url = Url::parse(url.trim()).map_err(|_| "Не получилось разобрать ссылку".to_string())?;
    if url.host_str().is_some_and(is_utv_host)
        || !can_probe_page(&url)
            && !is_lordfilm_url(&url)
            && !url.host_str().is_some_and(is_zona_host)
            && !crate::players::is_extra_player(&url)
    {
        return Err("Это не страница Lordfilm".into());
    }
    let client = http_client()?;
    let choice = choice_from(&url);
    let parts = lordfilm_parts(&client, &url).await?;
    let selected = select_part(&parts, choice.part.as_deref())?;
    let selected_id = selected.id.clone();
    let selected_name = selected.name.clone();
    let embed = embed_for(&selected.embed, choice.season, choice.episode.as_deref());
    let extra = crate::players::is_extra_player(&embed);
    let html = if extra {
        String::new()
    } else {
        fetch_player_html(&client, &embed)
            .await
            .map(|(_, html)| html)
            .unwrap_or_default()
    };
    let mut seasons = if extra {
        crate::players::catalog(&client, &embed, Some(url.as_str()))
            .await
            .into_iter()
            .map(|season| LordfilmSeason {
                season: season.season,
                episodes: season
                    .episodes
                    .into_iter()
                    .map(|episode| LordfilmEpisode {
                        episode: episode.episode,
                        title: episode.title,
                    })
                    .collect(),
            })
            .collect()
    } else {
        catalog_seasons(&html)
    };
    if seasons.is_empty() && !is_stream_player(&url) && !extra {
        if let Ok(page) = fetch(&client, &clean_page_url(&url)).await {
            seasons = seasons_from_page(&page);
        }
    }
    let (season, episode, episode_title) = playing_episode(&html, &seasons, &choice);
    let title = episode_title.or(Some(selected_name));
    Ok(LordfilmCatalog {
        parts: parts
            .into_iter()
            .map(|part| LordfilmPart {
                seasons: if part.id == selected_id {
                    seasons.clone()
                } else {
                    Vec::new()
                },
                id: part.id,
                name: part.name,
            })
            .collect(),
        part: Some(selected_id),
        season,
        episode,
        title,
    })
}

fn is_stream_player(url: &Url) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.to_ascii_lowercase();
    url.path().starts_with("/embed/")
        && host.starts_with("api.")
        && host.bytes().filter(|b| *b == b'.').count() == 2
        && !host.ends_with(".local")
}

fn player_referer(url: &Url) -> String {
    match url.host_str() {
        Some(host) => format!("https://{host}/"),
        None => "https://api.embf.net/".into(),
    }
}

/// Если плеер на странице не отвечает, берём тот же ролик у соседнего плеера того же семейства.
async fn fetch_player_html(
    client: &reqwest::Client,
    embed: &Url,
) -> Result<(Url, String), String> {
    let mut last = "Плеер не отвечает".to_string();
    for candidate in embed_fallbacks(embed) {
        match fetch(client, &candidate).await {
            Ok(html)
                if crate::lordfilm_cdn::unix_time(&html).is_some()
                    || html.contains("playlist:")
                    || html.contains("source:") =>
            {
                return Ok((candidate, html));
            }
            Ok(_) => last = "Плеер отдал пустую страницу".into(),
            Err(error) => last = error,
        }
    }
    Err(last)
}

fn embed_fallbacks(embed: &Url) -> Vec<Url> {
    let mut urls = vec![embed.clone()];
    if !is_stream_player(embed) {
        return urls;
    }
    for host in [
        "api.namy.ws",
        "api.datavex.ws",
        "api.nextembed.ws",
        "api.embf.net",
        "api.variyt.ws",
        "api.delivembd.ws",
        "api.bhcesh.me",
        "api.kinogram.best",
        "api.luxembd.ws",
    ] {
        if embed.host_str() == Some(host) {
            continue;
        }
        let mut alt = embed.clone();
        if alt.set_host(Some(host)).is_ok() {
            urls.push(alt);
        }
    }
    urls
}

struct Part {
    id: String,
    name: String,
    embed: Url,
}

struct Choice {
    part: Option<String>,
    season: Option<u32>,
    episode: Option<String>,
}

/// Части страницы, у которых есть плеер embf. Обзоры без такого плеера пропускаем.
fn parts_from_films(films: &[serde_json::Value]) -> Vec<Part> {
    let mut parts = Vec::new();
    for film in films {
        let Some(embed) = film_embed(film) else {
            continue;
        };
        let id = film
            .get("id")
            .map(|id| match id {
                serde_json::Value::Number(n) => n.to_string(),
                serde_json::Value::String(s) => s.clone(),
                _ => String::new(),
            })
            .filter(|id| !id.is_empty())
            .unwrap_or_else(|| embed.as_str().to_string());
        if parts.iter().any(|part: &Part| part.id == id) {
            continue;
        }
        let name = film
            .get("name")
            .and_then(|name| name.as_str())
            .unwrap_or("Без названия")
            .to_string();
        parts.push(Part { id, name, embed });
    }
    parts
}

fn film_embed(film: &serde_json::Value) -> Option<Url> {
    let players = film.get("players")?.as_array()?;
    let mut extra = None;
    for player in players {
        let raw = player.get("url").and_then(|url| url.as_str())?;
        let raw = if raw.starts_with("//") {
            format!("https:{raw}")
        } else {
            raw.to_string()
        };
        let Ok(url) = Url::parse(&raw) else {
            continue;
        };
        if is_stream_player(&url) {
            return Some(url);
        }
        if extra.is_none() && crate::players::is_extra_player(&url) {
            extra = Some(url);
        }
    }
    extra
}

async fn lordfilm_parts(client: &reqwest::Client, url: &Url) -> Result<Vec<Part>, String> {
    if is_stream_player(url) || crate::players::is_extra_player(url) {
        return Ok(vec![Part {
            id: player_part_id(url),
            name: crate::players::family_of(url)
                .map(|family| family.label().to_string())
                .unwrap_or_else(|| "Плеер".into()),
            embed: clean_page_url(url),
        }]);
    }
    let page = fetch(client, &clean_page_url(url)).await?;
    let mut parts = Vec::new();
    if let Some(data) = attr_value(&page, "data-player") {
        if let Some(json) = base64_decode(&data).and_then(|bytes| String::from_utf8(bytes).ok()) {
            if let Ok(films) = serde_json::from_str::<Vec<serde_json::Value>>(&json) {
                parts = parts_from_films(&films);
            }
        }
    }
    if parts.is_empty() {
        parts = parts_from_markup(&page);
    } else {
        append_extra_parts(&mut parts, &page);
    }
    parts.sort_by_key(|part| {
        crate::players::family_of(&part.embed)
            .map(|family| family.rank())
            .unwrap_or(9)
    });
    if parts.is_empty() {
        return Err("На этой странице нет плеера — открой страницу фильма".into());
    }
    Ok(parts)
}

fn select_part<'a>(parts: &'a [Part], id: Option<&str>) -> Result<&'a Part, String> {
    if let Some(id) = id {
        return parts
            .iter()
            .find(|part| part.id == id)
            .ok_or_else(|| "Такой части на странице нет".to_string());
    }
    parts
        .first()
        .ok_or_else(|| "В списке плееров нет ссылок на плееры".to_string())
}

fn choice_from(url: &Url) -> Choice {
    let mut choice = Choice {
        part: None,
        season: None,
        episode: None,
    };
    if let Some(segments) = url.path_segments() {
        for segment in segments {
            if let Some(season) = segment.strip_prefix("season-") {
                choice.season = season.parse().ok();
            }
            if let Some(season) = segment.strip_suffix("-season") {
                choice.season = season.parse().ok();
            }
            if let Some(episode) = segment.strip_prefix("episode-") {
                if !episode.is_empty() {
                    choice.episode = Some(episode.to_string());
                }
            }
            if let Some(episode) = segment.strip_suffix("-episode") {
                if !episode.is_empty() {
                    choice.episode = Some(episode.to_string());
                }
            }
        }
    }
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "bh_part" if !value.is_empty() => choice.part = Some(value.into_owned()),
            "bh_season" => choice.season = value.parse().ok(),
            "bh_episode" if !value.is_empty() => choice.episode = Some(value.into_owned()),
            _ => {}
        }
    }
    choice
}

fn clean_page_url(url: &Url) -> Url {
    let mut clean = url.clone();
    clean.set_fragment(None);
    let kept: Vec<(String, String)> = clean
        .query_pairs()
        .filter(|(key, _)| key != "bh_part" && key != "bh_season" && key != "bh_episode")
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect();
    clean.set_query(None);
    if !kept.is_empty() {
        let mut pairs = clean.query_pairs_mut();
        for (key, value) in kept {
            pairs.append_pair(&key, &value);
        }
    }
    clean
}

fn embed_for(embed: &Url, season: Option<u32>, episode: Option<&str>) -> Url {
    let mut url = embed.clone();
    if season.is_none() && episode.is_none() {
        return url;
    }
    let kept: Vec<(String, String)> = url
        .query_pairs()
        .filter(|(key, _)| key != "season" && key != "episode")
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect();
    url.set_query(None);
    {
        let mut pairs = url.query_pairs_mut();
        for (key, value) in kept {
            pairs.append_pair(&key, &value);
        }
        if let Some(season) = season {
            pairs.append_pair("season", &season.to_string());
        }
        if let Some(episode) = episode {
            pairs.append_pair("episode", episode);
        }
    }
    url
}

/// HLS выбранной серии, иначе текущей, иначе HLS фильма.
fn stream_url_for(html: &str, season: Option<u32>, episode: Option<&str>) -> Option<String> {
    let seasons = playlist_seasons(html);
    if !seasons.is_empty() {
        let (season, episode) = requested_episode(html, &seasons, season, episode)?;
        return seasons
            .iter()
            .find(|item| item.season == season)
            .and_then(|item| item.episodes.iter().find(|item| item.episode == episode))
            .and_then(|item| item.hls.clone());
    }
    // У части плееров в HTML только текущая серия: сезон уже выбран в ссылке плеера.
    source_hls(html).or_else(|| find_m3u8(html))
}

fn stream_url(html: &str) -> Option<String> {
    stream_url_for(html, None, None)
}

fn requested_episode(
    html: &str,
    seasons: &[SeasonPlay],
    season: Option<u32>,
    episode: Option<&str>,
) -> Option<(u32, String)> {
    if let (Some(season), Some(episode)) = (season, episode) {
        return Some((season, episode.to_string()));
    }
    if let Some(season) = season {
        let item = seasons.iter().find(|item| item.season == season)?;
        let episode = item
            .episodes
            .iter()
            .find(|item| item.episode != "0")
            .or_else(|| item.episodes.first())?;
        return Some((season, episode.episode.clone()));
    }
    current_choice(html).or_else(|| {
        let season = seasons.first()?;
        let episode = season
            .episodes
            .iter()
            .find(|item| item.episode != "0")
            .or_else(|| season.episodes.first())?;
        Some((season.season, episode.episode.clone()))
    })
}

fn playing_episode(
    html: &str,
    seasons: &[LordfilmSeason],
    choice: &Choice,
) -> (Option<u32>, Option<String>, Option<String>) {
    if seasons.is_empty() {
        return (None, None, None);
    }
    let play: Vec<SeasonPlay> = seasons
        .iter()
        .map(|season| SeasonPlay {
            season: season.season,
            episodes: season
                .episodes
                .iter()
                .map(|episode| EpisodePlay {
                    episode: episode.episode.clone(),
                    title: episode.title.clone(),
                    hls: None,
                })
                .collect(),
        })
        .collect();
    let Some((season, episode)) =
        requested_episode(html, &play, choice.season, choice.episode.as_deref())
    else {
        return (None, None, None);
    };
    let title = seasons
        .iter()
        .find(|item| item.season == season)
        .and_then(|item| item.episodes.iter().find(|item| item.episode == episode))
        .and_then(|item| item.title.clone());
    (Some(season), Some(episode), title)
}

#[derive(Clone)]
struct SeasonPlay {
    season: u32,
    episodes: Vec<EpisodePlay>,
}

#[derive(Clone)]
struct EpisodePlay {
    episode: String,
    title: Option<String>,
    hls: Option<String>,
}

fn playlist_seasons(html: &str) -> Vec<SeasonPlay> {
    let Some(value) = json_after(html, "seasons:") else {
        return Vec::new();
    };
    let Some(list) = value.as_array() else {
        return Vec::new();
    };
    list.iter()
        .filter_map(|season| {
            let number = season.get("season")?.as_u64()? as u32;
            let episodes = season.get("episodes")?.as_array()?;
            Some(SeasonPlay {
                season: number,
                episodes: episodes
                    .iter()
                    .filter_map(|episode| {
                        Some(EpisodePlay {
                            episode: json_text(episode.get("episode")?)?,
                            title: episode
                                .get("title")
                                .and_then(|title| title.as_str())
                                .map(str::to_string),
                            hls: episode
                                .get("hls")
                                .and_then(|hls| hls.as_str())
                                .map(|hls| hls.replace("\\/", "/")),
                        })
                    })
                    .collect(),
            })
        })
        .collect()
}

fn seasons_from_page(html: &str) -> Vec<LordfilmSeason> {
    let mut seasons: Vec<LordfilmSeason> = Vec::new();
    let mut from = 0;
    while let Some(pos) = html[from..].find("-episode") {
        let end = from + pos;
        let start = html[..end]
            .rfind(|c: char| !c.is_ascii_digit())
            .map(|index| index + 1)
            .unwrap_or(0);
        let episode = html[start..end].to_string();
        from = end + "-episode".len();
        if episode.is_empty() {
            continue;
        }
        let before = &html[..start];
        let Some(season_at) = before.rfind("-season") else {
            continue;
        };
        let season_digits = before[..season_at]
            .rsplit(|c: char| !c.is_ascii_digit())
            .next()
            .unwrap_or("");
        let Ok(season) = season_digits.parse::<u32>() else {
            continue;
        };
        if let Some(item) = seasons.iter_mut().find(|item| item.season == season) {
            if !item.episodes.iter().any(|item| item.episode == episode) {
                item.episodes.push(LordfilmEpisode {
                    episode,
                    title: None,
                });
            }
        } else {
            seasons.push(LordfilmSeason {
                season,
                episodes: vec![LordfilmEpisode {
                    episode,
                    title: None,
                }],
            });
        }
    }
    seasons.sort_by_key(|season| season.season);
    for season in &mut seasons {
        season.episodes.sort_by(|left, right| {
            left.episode
                .parse::<u32>()
                .unwrap_or(0)
                .cmp(&right.episode.parse::<u32>().unwrap_or(0))
        });
    }
    seasons
}

fn catalog_seasons(html: &str) -> Vec<LordfilmSeason> {
    playlist_seasons(html)
        .into_iter()
        .map(|season| LordfilmSeason {
            season: season.season,
            episodes: season
                .episodes
                .into_iter()
                .map(|episode| LordfilmEpisode {
                    episode: episode.episode,
                    title: episode.title,
                })
                .collect(),
        })
        .collect()
}

fn json_after(html: &str, key: &str) -> Option<serde_json::Value> {
    let start = html.find(key)? + key.len();
    let rest = html[start..].trim_start();
    serde_json::Deserializer::from_str(rest)
        .into_iter::<serde_json::Value>()
        .next()?
        .ok()
}

fn json_text(value: &serde_json::Value) -> Option<String> {
    match value {
        serde_json::Value::String(text) if !text.is_empty() => Some(text.clone()),
        serde_json::Value::Number(number) => Some(number.to_string()),
        _ => None,
    }
}

fn current_choice(html: &str) -> Option<(u32, String)> {
    let start = html.find("current:")?;
    let rest = &html[start..];
    let season_at = rest.find("season:")?;
    let season: String = rest[season_at + "season:".len()..]
        .trim_start()
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    let season = season.parse().ok()?;
    let episode = current_episode(html)?;
    Some((season, episode))
}

fn current_episode(html: &str) -> Option<String> {
    let start = html.find("current:")?;
    let rest = &html[start..];
    let key = rest.find("episode:")?;
    let value = rest[key + "episode:".len()..].trim_start();
    if let Some(quoted) = value.strip_prefix('"') {
        let end = quoted.find('"')?;
        let episode = quoted[..end].trim();
        return (!episode.is_empty()).then(|| episode.to_string());
    }
    let episode: String = value
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    (!episode.is_empty()).then_some(episode)
}

fn source_hls(html: &str) -> Option<String> {
    let start = html.find("source:")?;
    hls_in(&html[start..])
}

fn hls_in(block: &str) -> Option<String> {
    let key = block.find("\"hls\":").or_else(|| block.find("hls:"))?;
    let after_key = if block[key..].starts_with("\"hls\":") {
        key + "\"hls\":".len()
    } else {
        key + "hls:".len()
    };
    let value = block[after_key..].trim_start();
    let quoted = value.strip_prefix('"')?;
    let end = quoted.find('"')?;
    let url = quoted[..end].replace("\\/", "/");
    url.contains(".m3u8").then_some(url)
}

async fn fetch(client: &reqwest::Client, url: &Url) -> Result<String, String> {
    fetch_with_referer(client, url, None).await
}

/// Плейлист CDN открываем с Referer страницы плеера — так же ходит браузер.
async fn fetch_cdn(client: &reqwest::Client, url: &Url, referer: &str) -> Result<String, String> {
    fetch_with_referer(client, url, Some(referer)).await
}

async fn fetch_with_referer(
    client: &reqwest::Client,
    url: &Url,
    referer: Option<&str>,
) -> Result<String, String> {
    match fetch_page(client, url, referer).await {
        Ok(html) if crate::captcha::looks_like_challenge(&html) => {
            crate::captcha::ask_user(url).await?;
            let html = fetch_page(client, url, referer)
                .await
                .map_err(|error| error.message)?;
            if crate::captcha::looks_like_challenge(&html) {
                Err("Проверка сайта не пройдена".into())
            } else {
                Ok(html)
            }
        }
        Err(error) if error.challenge => {
            crate::captcha::ask_user(url).await?;
            let html = fetch_page(client, url, referer)
                .await
                .map_err(|error| error.message)?;
            if crate::captcha::looks_like_challenge(&html) {
                Err("Проверка сайта не пройдена".into())
            } else {
                Ok(html)
            }
        }
        Ok(html) => Ok(html),
        Err(error) => Err(error.message),
    }
}

struct FetchPageError {
    message: String,
    challenge: bool,
}

async fn fetch_page(
    client: &reqwest::Client,
    url: &Url,
    referer: Option<&str>,
) -> Result<String, FetchPageError> {
    let mut request = client.get(url.clone());
    if let Some(referer) = referer {
        request = request.header("Referer", referer);
    }
    let response = request.send().await.map_err(|e| FetchPageError {
        message: format!("Сайт не отвечает: {e}"),
        challenge: false,
    })?;
    let status = response.status();
    let html = response.text().await.map_err(|e| FetchPageError {
        message: format!("Не удалось загрузить страницу: {e}"),
        challenge: false,
    })?;
    if !status.is_success() {
        return Err(FetchPageError {
            challenge: crate::captcha::looks_like_challenge(&html),
            message: format!("Сайт ответил ошибкой {}", status.as_u16()),
        });
    }
    Ok(html)
}

fn is_utv_host(host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    host == "u-tv.ru" || host.ends_with(".u-tv.ru")
}

fn site_label(host: &str) -> Option<&str> {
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
        || matches!(
            tld,
            "localhost" | "local" | "internal" | "home" | "lan" | "arpa" | "invalid" | "test" | "example"
        )
    {
        return None;
    }
    Some(if labels.len() >= 3 && tld.len() == 2 && matches!(labels[labels.len() - 2], "co" | "com" | "net" | "org" | "pp") {
        labels[labels.len() - 3]
    } else {
        labels[labels.len() - 2]
    })
}

fn is_zona_host(host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    let Some(sld) = site_label(&host) else {
        return false;
    };
    sld.split('-').any(|part| {
        part.strip_prefix("zona").is_some_and(|rest| {
            rest.is_empty()
                || rest.bytes().all(|b| b.is_ascii_digit())
                || matches!(rest, "tv" | "film" | "films" | "kino" | "plus" | "hd")
        })
    })
}

fn is_lordfilm_host(host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    if host == "filmlord.tv" || host.ends_with(".filmlord.tv") {
        return false;
    }
    let Some(sld) = site_label(&host) else {
        return false;
    };
    sld.contains("lordfilm") || sld.contains("lordserial") || sld.contains("filmlord")
}

fn is_lordfilm_url(url: &Url) -> bool {
    match url.host_str() {
        Some(_) if is_stream_player(url) || crate::players::is_extra_player(url) => true,
        Some(host) => is_lordfilm_host(host),
        None => false,
    }
}

fn can_probe_page(url: &Url) -> bool {
    if url.scheme() != "https" && url.scheme() != "http" {
        return false;
    }
    if url.port().is_some() || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.to_ascii_lowercase();
    if host.parse::<std::net::IpAddr>().is_ok() || host == "localhost" || host.ends_with(".localhost")
    {
        return false;
    }
    if is_utv_host(&host)
        || host == "youtu.be"
        || host == "youtube.com"
        || host.ends_with(".youtube.com")
        || host == "youtube-nocookie.com"
        || host.ends_with(".youtube-nocookie.com")
    {
        return false;
    }
    true
}

fn page_has_stream_player(html: &str) -> bool {
    if !parts_from_markup(html).is_empty() {
        return true;
    }
    let Some(data) = attr_value(html, "data-player") else {
        return false;
    };
    let Some(json) = base64_decode(&data).and_then(|bytes| String::from_utf8(bytes).ok()) else {
        return false;
    };
    serde_json::from_str::<Vec<serde_json::Value>>(&json)
        .ok()
        .is_some_and(|films| !parts_from_films(&films).is_empty())
}

fn player_part_id(url: &Url) -> String {
    let id = url.path().trim_matches('/');
    if id.is_empty() {
        url.as_str().to_string()
    } else {
        id.to_string()
    }
}

fn parts_from_markup(html: &str) -> Vec<Part> {
    let html = html_unescape(html);
    let title = page_title(&html).unwrap_or_else(|| "Плеер".into());
    let mut parts = Vec::new();
    for embed in stream_players_in(&html) {
        let id = player_part_id(&embed);
        if parts.iter().any(|part: &Part| part.id == id) {
            continue;
        }
        parts.push(Part {
            id,
            name: title.clone(),
            embed,
        });
    }
    append_extra_parts(&mut parts, &html);
    parts
}

fn append_extra_parts(parts: &mut Vec<Part>, html: &str) {
    for embed in crate::players::extra_players_in(html) {
        let id = player_part_id(&embed);
        if parts.iter().any(|part: &Part| part.id == id || part.embed.as_str() == embed.as_str()) {
            continue;
        }
        let name = crate::players::family_of(&embed)
            .map(|family| family.label().to_string())
            .unwrap_or_else(|| "Плеер".into());
        parts.push(Part { id, name, embed });
    }
}

fn stream_players_in(html: &str) -> Vec<Url> {
    let mut found = Vec::new();
    let mut from = 0;
    while let Some(pos) = html[from..].find("api.") {
        let start = from + pos;
        let prefix = if html[..start].ends_with("https://") {
            "https://"
        } else if html[..start].ends_with("http://") {
            "http://"
        } else if html[..start].ends_with("//") {
            "https://"
        } else {
            from = start + "api.".len();
            continue;
        };
        let rest = &html[start..];
        let end = rest
            .find(|c: char| c == '"' || c == '\'' || c == '<' || c == '>' || c == ' ' || c == '\\')
            .unwrap_or(rest.len());
        let raw = format!("{prefix}{}", &rest[..end]);
        if let Ok(url) = Url::parse(&raw) {
            if is_stream_player(&url) {
                found.push(url);
            }
        }
        from = start + "api.".len();
    }
    found
}

fn page_title(html: &str) -> Option<String> {
    let start = html.find("<title>")? + "<title>".len();
    let end = html[start..].find("</title>")?;
    let title = html[start..start + end].split_whitespace().collect::<Vec<_>>().join(" ");
    (!title.is_empty()).then_some(title)
}

fn html_unescape(text: &str) -> String {
    text.replace("&amp;", "&")
        .replace("&#038;", "&")
        .replace("&#39;", "'")
        .replace("&#039;", "'")
        .replace("&quot;", "\"")
}

/// Папка видео на сервере плеера: `https://<домен>/videos/<id>/`.
fn video_dir(url: &Url) -> Option<Url> {
    if !url.host_str().is_some_and(is_utv_host) {
        return None;
    }
    let mut segments = url.path_segments()?;
    if segments.next()? != "videos" {
        return None;
    }
    let id = segments.next().filter(|id| !id.is_empty())?;
    let ok = id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if !ok {
        return None;
    }
    let mut dir = url.clone();
    dir.set_path(&format!("/videos/{id}/"));
    dir.set_query(None);
    dir.set_fragment(None);
    Some(dir)
}

/// Значение `data-edge-player="…"` со страницы.
fn edge_player_url(html: &str) -> Option<String> {
    attr_value(html, "data-edge-player")
}

/// Значение атрибута `name="…"` или `name='…'` в HTML.
fn attr_value(html: &str, name: &str) -> Option<String> {
    let attr = format!("{name}=");
    let rest = &html[html.find(&attr)? + attr.len()..];
    let quote = rest.chars().next().filter(|c| *c == '"' || *c == '\'')?;
    let value = &rest[1..];
    let value = &value[..value.find(quote)?];
    let value = value.trim().replace("&amp;", "&");
    (!value.is_empty()).then_some(value)
}

/// Стандартный и URL-safe base64 (`-` и `_` тоже принимаем, пробелы пропускаем).
fn base64_decode(input: &str) -> Option<Vec<u8>> {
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
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            break;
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

/// Токен, который скрипт плеера дописывает к ссылке потока (`&значение`).
///
/// Имя переменной берём из `'&'+имя`. На странице есть и служебная склейка
/// `'&'+k` для статистики — у неё нет hex-значения, её пропускаем.
/// Настоящее значение — последнее присваивание этой переменной вне строк.
/// Присваивание внутри строки (ловушка для разбора сырого HTML) пропускаем.
fn player_token(html: &str) -> Option<String> {
    for name in token_vars(html) {
        if let Some(token) = last_string_assignment(html, name) {
            return Some(token);
        }
    }
    None
}

/// Имена переменных после `'&'+имя`.
/// Так плеер дописывает токен: `ссылка += '&' + имя` и `параметр + '&' + имя`.
fn token_vars(html: &str) -> Vec<&str> {
    let marker = "'&'+";
    let mut names = Vec::new();
    let mut from = 0;
    while let Some(pos) = html[from..].find(marker) {
        let start = from + pos + marker.len();
        let rest = html[start..].as_bytes();
        let end = rest
            .iter()
            .position(|b| !b.is_ascii_alphanumeric() && *b != b'_' && *b != b'$')
            .unwrap_or(rest.len());
        let name = &html[start..start + end];
        if name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_' || c == '$')
            && !names.contains(&name)
        {
            names.push(name);
        }
        from = start;
    }
    names
}

/// Последнее `имя = "значение"` вне строковых литералов.
fn last_string_assignment(js: &str, name: &str) -> Option<String> {
    let bytes = js.as_bytes();
    let name_b = name.as_bytes();
    let mut in_str: Option<u8> = None;
    let mut escape = false;
    let mut found = None;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if let Some(quote) = in_str {
            if escape {
                escape = false;
            } else if b == b'\\' {
                escape = true;
            } else if b == quote {
                in_str = None;
            }
            i += 1;
            continue;
        }
        if b == b'"' || b == b'\'' {
            in_str = Some(b);
            i += 1;
            continue;
        }
        let after = i + name_b.len();
        let boundary_before = i == 0 || !is_ident(bytes[i - 1]);
        let boundary_after = after >= bytes.len() || !is_ident(bytes[after]);
        if boundary_before && boundary_after && bytes[i..].starts_with(name_b) {
            let rest = js[after..].trim_start();
            if let Some(rest) = rest.strip_prefix('=') {
                let rest = rest.trim_start();
                if let Some(val) = rest.strip_prefix('"') {
                    if let Some(end) = val.find('"') {
                        let val = &val[..end];
                        if !val.is_empty() && val.bytes().all(|c| c.is_ascii_hexdigit()) {
                            found = Some(val.to_string());
                        }
                    }
                }
            }
            i = after;
            continue;
        }
        i += 1;
    }
    found
}

fn is_ident(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
}

/// Дописать к ссылке параметр без значения: `?токен` или `&токен`.
fn append_query_flag(url: &str, token: &str) -> String {
    let flag = format!("&{token}");
    if url.contains(&flag) || url.contains(&format!("?{token}")) {
        return url.to_string();
    }
    let sep = if url.contains('?') { '&' } else { '?' };
    format!("{url}{sep}{token}")
}

/// Первая ссылка на `.m3u8` в тексте HTML/JS плеера.
fn find_m3u8(html: &str) -> Option<String> {
    let html = html.replace("\\/", "/");
    let mut from = 0;
    while let Some(pos) = html[from..].find("https://") {
        let start = from + pos;
        let rest = &html[start..];
        let end = rest
            .find(|c: char| c == '"' || c == '\'' || c == '\\' || c == '<' || c == '>' || c.is_whitespace())
            .unwrap_or(rest.len());
        let candidate = &rest[..end];
        if candidate.contains(".m3u8") {
            return Some(candidate.to_string());
        }
        from = start + "https://".len();
    }
    None
}

/// Выбрать вариант качества из master-плейлиста HLS: самый чёткий не выше
/// `quality` строк (по умолчанию 1080), а если таких нет — самый низкий.
fn pick_variant(playlist: &str, quality: Option<u32>) -> Option<String> {
    let limit = quality.unwrap_or(1080);
    let mut variants: Vec<(u32, u64, String)> = Vec::new();
    let mut pending: Option<(u32, u64)> = None;
    for line in playlist.lines().map(str::trim) {
        if let Some(attrs) = line.strip_prefix("#EXT-X-STREAM-INF:") {
            let height = attr(attrs, "RESOLUTION")
                .and_then(|r| r.split('x').nth(1)?.parse().ok())
                .unwrap_or(0);
            let bandwidth = attr(attrs, "BANDWIDTH")
                .and_then(|b| b.parse().ok())
                .unwrap_or(0);
            pending = Some((height, bandwidth));
        } else if !line.is_empty() && !line.starts_with('#') {
            if let Some((height, bandwidth)) = pending.take() {
                variants.push((height, bandwidth, line.to_string()));
            }
        }
    }
    let fitting = variants
        .iter()
        .filter(|(h, _, _)| *h <= limit)
        .max_by_key(|(h, b, _)| (*h, *b));
    fitting
        .or_else(|| variants.iter().min_by_key(|(h, b, _)| (*h, *b)))
        .map(|(_, _, uri)| uri.clone())
}

/// Значение атрибута `NAME=value` в строке `#EXT-X-STREAM-INF`
/// (кавычки не поддерживаем — у RESOLUTION и BANDWIDTH их не бывает).
fn attr<'a>(attrs: &'a str, name: &str) -> Option<&'a str> {
    attrs.split(',').find_map(|part| {
        let (key, value) = part.split_once('=')?;
        (key.trim() == name).then_some(value.trim())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const MASTER: &str = "#EXTM3U
#EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=1358000,RESOLUTION=832x468,FRAME-RATE=25.000,CODECS=\"avc1.4d401e,mp4a.40.2\"
index-s02490-v1-a1.m3u8
#EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=6203000,RESOLUTION=1920x1080,FRAME-RATE=25.000,CODECS=\"avc1.640028,mp4a.40.2\"
index-s02484-v1-a1.m3u8
#EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=2828000,RESOLUTION=1280x720,FRAME-RATE=25.000,CODECS=\"avc1.64001f,mp4a.40.2\"
index-s02487-v1-a1.m3u8
#EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=371000,RESOLUTION=428x240,FRAME-RATE=25.000,CODECS=\"avc1.42c015,mp4a.40.2\"
index-s02496-v1-a1.m3u8

#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=627474,RESOLUTION=1920x1080,CODECS=\"avc1.640028\",URI=\"iframes-s02484-v1-a1.m3u8\"
";

    #[test]
    fn recognises_utv_links() {
        assert!(handles("https://www.u-tv.ru/shows/mama-v-16/episodes/1896636/"));
        assert!(handles("https://media.u-tv.ru/videos/83914_abc?player_id=1"));
        assert!(!handles("https://www.youtube.com/watch?v=x"));
        assert!(!handles("https://notu-tv.ru/videos/1"));
    }

    #[test]
    fn finds_player_on_page() {
        let html = r#"<div id="gplayer" data-edge-player="https://media.u-tv.ru/videos/83914_linhdhApn5ym1vCc?player_id=1241&amp;ad_id=935&amp;extid=1663" data-entity-id="1"></div>"#;
        let found = edge_player_url(html).unwrap();
        assert_eq!(
            found,
            "https://media.u-tv.ru/videos/83914_linhdhApn5ym1vCc?player_id=1241&ad_id=935&extid=1663"
        );
        let dir = video_dir(&Url::parse(&found).unwrap()).unwrap();
        assert_eq!(dir.as_str(), "https://media.u-tv.ru/videos/83914_linhdhApn5ym1vCc/");
        assert!(edge_player_url("<html>нет плеера</html>").is_none());
    }

    #[test]
    fn show_page_is_not_a_video() {
        let show = Url::parse("https://www.u-tv.ru/shows/mama-v-16/").unwrap();
        assert!(video_dir(&show).is_none());
    }

    #[test]
    fn picks_quality() {
        assert_eq!(pick_variant(MASTER, None).unwrap(), "index-s02484-v1-a1.m3u8");
        assert_eq!(pick_variant(MASTER, Some(720)).unwrap(), "index-s02487-v1-a1.m3u8");
        assert_eq!(pick_variant(MASTER, Some(480)).unwrap(), "index-s02490-v1-a1.m3u8");
        // Ниже самого низкого — берём самый низкий.
        assert_eq!(pick_variant(MASTER, Some(144)).unwrap(), "index-s02496-v1-a1.m3u8");
        // Плейлист без вариантов.
        assert!(pick_variant("#EXTM3U\n#EXTINF:2.0,\nsegment-1.ts\n", None).is_none());
    }

    #[test]
    fn recognises_lordfilm_links() {
        assert!(handles("https://harry-potteer-lordfilm.ru/?ysclid=myaksw2rwk175506409"));
        assert!(handles("https://lordfilm.ru/film/123.html"));
        assert!(handles("https://rik-and-morti-lordserials.ru/?ysclid=mydlsawowj9817035"));
        assert!(handles("https://lordserials.ru/"));
        assert!(handles("https://mg.lordfilm.md/serialy/20284-mentalist-2008.html"));
        assert!(handles(
            "https://bibliotekari-lordfilmi.ru/film/bratya-iz-grimsbi-2016/?ysclid=myeinlgogt534722407"
        ));
        assert!(handles("https://mirror-lordfilme.ru/film/123"));
        assert!(handles("https://lordserialz.ru/"));
        assert!(handles("https://mirror-filmlordi.ru/film/123"));
        assert!(!handles("https://filmlord.tv/movie/"));
        assert!(!handles("https://lordfilm.evil.co.uk/"));
        assert!(!handles("https://lordfilm.localhost/"));
        assert!(!handles("https://xn--lordfilm-test.ru/"));
        assert!(handles("https://zona.movie/series/harry-potter-56732/"));
        assert!(handles("https://ru8.zona-tv.link/"));
        assert!(!handles("https://arizona.edu/"));
        assert!(!handles("https://zona.evil.org/"));
        assert!(handles("https://api.embf.net/embed/movie/383"));
        assert!(handles("https://api.namy.ws/embed/movie/301?season=1&episode=1"));
        assert!(handles("https://api.datavex.ws/embed/movie/301?sharing=false"));
        assert!(handles("https://api.variyt.ws/embed/movie/301?season=1"));
        assert!(handles("https://api.bhcesh.me/embed/kp/1"));
        assert!(!handles("https://api.embf.net/other"));
        assert!(!handles("https://api.namy.ws/other"));
        assert!(!handles("https://api.datavex.ws/other"));
        let fallbacks = embed_fallbacks(
            &Url::parse("https://api.variyt.ws/embed/movie/301?season=1").unwrap(),
        );
        assert_eq!(fallbacks[0].host_str(), Some("api.variyt.ws"));
        assert!(fallbacks.iter().any(|url| url.host_str() == Some("api.namy.ws")));
        assert!(fallbacks
            .iter()
            .all(|url| url.path() == "/embed/movie/301" && url.query() == Some("season=1")));
        assert!(handles("https://notlordfilm.ru/film/123"));
        assert!(handles("https://notlordserials.ru/film/123"));
        assert!(!handles("https://www.youtube.com/watch?v=x"));
    }

    #[test]
    fn reads_lordserials_page_players_and_episode_path() {
        let html = r#"
            <title>Рик и Морти</title>
            <iframe src="//api.datavex.ws/embed/movie/301?season=1&amp;episode=2"></iframe>
            <button onclick="setPlayer(this, 'https://looking.as.newplayjj.com:9443/?token=1')">Плеер 2</button>
            <a href="/season-1/episode-2" data-json="[{&#039;src&#039;:&#039;https://api.datavex.ws/embed/movie/301?season=1&amp;episode=2&#039;}]">2 серия</a>
        "#;
        let parts = parts_from_markup(html);
        assert_eq!(parts.len(), 1);
        assert_eq!(parts[0].id, "embed/movie/301");
        assert_eq!(parts[0].name, "Рик и Морти");
        assert!(parts[0].embed.as_str().starts_with("https://api.datavex.ws/embed/movie/301"));
        assert!(page_has_stream_player(html));
        let lazy = r#"
            <title>Братья из Гримсби</title>
            <iframe data-lazy-src="https://api.zenithjs.ws/embed/movie/1354"></iframe>
            <iframe data-lazy-src="https://attorney-as.stloadi.live?token_movie=abc&amp;token=def"></iframe>
        "#;
        let lazy_parts = parts_from_markup(lazy);
        assert_eq!(lazy_parts.len(), 2);
        assert_eq!(lazy_parts[0].embed.as_str(), "https://api.zenithjs.ws/embed/movie/1354");
        assert!(lazy_parts[1].embed.as_str().contains("token_movie=abc"));
        let choice = choice_from(
            &Url::parse("https://rik-and-morti-lordserials.ru/season-1/episode-2?ysclid=1").unwrap(),
        );
        assert_eq!(choice.season, Some(1));
        assert_eq!(choice.episode.as_deref(), Some("2"));
        let zona = choice_from(
            &Url::parse("https://zona.movie/series/harry-potter-56732/1-season/2-episode/").unwrap(),
        );
        assert_eq!(zona.season, Some(1));
        assert_eq!(zona.episode.as_deref(), Some("2"));
        let page = r#"
            <a href="https://zona.movie/series/harry-potter-56732/1-season/1-episode/">1</a>
            <a href="https://zona.movie/series/harry-potter-56732/1-season/2-episode/">2</a>
        "#;
        let seasons = seasons_from_page(page);
        assert_eq!(seasons.len(), 1);
        assert_eq!(seasons[0].season, 1);
        assert_eq!(seasons[0].episodes.len(), 2);
        assert_eq!(seasons[0].episodes[1].episode, "2");
    }

    #[test]
    fn decodes_data_player_with_russian_names() {
        // base64 от [{"name": "Гарри Поттер", "players": [Плеер 2, Плеер 1]}]
        let b64 = "W3sibmFtZSI6ICLQk9Cw0YDRgNC4INCf0L7RgtGC0LXRgCIsICJwbGF5ZXJzIjogW3sibmFtZSI6ICLQn9C70LXQtdGAIDIiLCAidXJsIjogImh0dHBzOi8vb3RoZXIuZXhhbXBsZS9wIn0sIHsibmFtZSI6ICLQn9C70LXQtdGAIDEiLCAidXJsIjogImh0dHBzOi8vYXBpLmVtYmYubmV0L2VtYmVkL21vdmllLzM4MyJ9XX1d";
        let html = format!("<div class=\"kinobalancer\" data-player=\"{b64}\" data-settings=\"{{}}\"></div>");
        let data = attr_value(&html, "data-player").unwrap();
        let json = String::from_utf8(base64_decode(&data).unwrap()).unwrap();
        let films: Vec<serde_json::Value> = serde_json::from_str(&json).unwrap();
        assert_eq!(films.len(), 1);
        assert_eq!(films[0]["name"], "Гарри Поттер");
        let players = films[0]["players"].as_array().unwrap();
        assert_eq!(players[1]["url"], "https://api.embf.net/embed/movie/383");
    }

    #[test]
    fn player_token_skips_decoy_inside_string() {
        let html = r#"
            if(o) for(var k in o){e+='&'+k+'='+o[k]}
            lol = ', bce9e2e5a14f13="fc4328a7"';
            var lok = 1, bce9e2e5a14f13= "a8defdf8";
            else o[k]+='&'+bce9e2e5a14f13;
            hls: "https://cdnr.interkh.com/x/master.m3u8?t=1"
        "#;
        assert_eq!(player_token(html).as_deref(), Some("a8defdf8"));
        let url = find_m3u8(html).unwrap();
        assert_eq!(
            append_query_flag(&url, "a8defdf8"),
            "https://cdnr.interkh.com/x/master.m3u8?t=1&a8defdf8"
        );
    }

    #[test]
    fn collects_embf_players_after_youtube_reviews() {
        let films: Vec<serde_json::Value> = serde_json::from_str(
            r#"[
                {"id":1,"name":"Обзор","players":[{"name":"Плеер 1","url":"https://www.youtube.com/embed/aaa"}]},
                {"id":2,"name":"Фильм","players":[
                    {"name":"Плеер 1","url":"https://api.embf.net/embed/movie/383"},
                    {"name":"Плеер 2","url":"https://example.com/other"}
                ]}
            ]"#,
        )
        .unwrap();
        let parts = parts_from_films(&films);
        assert_eq!(parts.len(), 1);
        assert_eq!(parts[0].id, "2");
        assert_eq!(parts[0].embed.as_str(), "https://api.embf.net/embed/movie/383");
    }

    #[test]
    fn picks_current_series_episode_hls() {
        let html = r#"
            playlist: {
                current: { season: 1, episode: "1" },
                seasons: [{"season":1,"episodes":[
                    {"episode":"0","hls":"https://cdn.example/ep0.mp4/master.m3u8?t=1"},
                    {"episode":"1","hls":"https://cdn.example/ep1.mp4/master.m3u8?t=1"}
                ]}]
            }
        "#;
        assert_eq!(
            stream_url(html).as_deref(),
            Some("https://cdn.example/ep1.mp4/master.m3u8?t=1")
        );
        assert_eq!(
            stream_url_for(html, Some(1), Some("0")).as_deref(),
            Some("https://cdn.example/ep0.mp4/master.m3u8?t=1")
        );
    }

    #[test]
    fn lordfilm_choice_stays_in_the_room_link() {
        let url = Url::parse(
            "https://harry-potteer-lordfilm.ru/?ysclid=1&bh_part=2371&bh_season=1&bh_episode=2",
        )
        .unwrap();
        let choice = choice_from(&url);
        assert_eq!(choice.part.as_deref(), Some("2371"));
        assert_eq!(choice.season, Some(1));
        assert_eq!(choice.episode.as_deref(), Some("2"));
        assert_eq!(
            clean_page_url(&url).as_str(),
            "https://harry-potteer-lordfilm.ru/?ysclid=1"
        );
        let embed = embed_for(
            &Url::parse("https://api.embf.net/embed/kp/4324441?season=1&episode=1").unwrap(),
            Some(1),
            Some("2"),
        );
        assert!(embed.as_str().contains("season=1"));
        assert!(embed.as_str().contains("episode=2"));
        assert!(!embed.as_str().contains("episode=1"));
    }

    #[test]
    fn picks_episode_source_when_playlist_missing() {
        let html = r#"
            title: "Гарри Поттер (1 сезон) - 2 серия",
            source: {
                "hls": "https://cdn.example/ep2.mp4/master.m3u8?t=1"
            }
        "#;
        assert_eq!(
            stream_url_for(html, Some(1), Some("2")).as_deref(),
            Some("https://cdn.example/ep2.mp4/master.m3u8?t=1")
        );
    }

    #[test]
    fn picks_movie_source_hls() {
        let html = r#"
            preview: {src:"https://cdn.example/thumb.webp"},
            source: {
                "dash": "https://cdn.example/movie.mpd",
                "hls": "https://cdn.example/movie.mp4/master.m3u8?t=1"
            }
        "#;
        assert_eq!(
            stream_url(html).as_deref(),
            Some("https://cdn.example/movie.mp4/master.m3u8?t=1")
        );
    }

    #[test]
    fn player_token_reads_namy_assignment() {
        let html = r#"
            if(o) for(var k in o){e+='&'+k+'='+o[k]}
            unixTime= 1798844980 , lol = ', d206c6472b="fdf95ccc"';
            var lok = 1, d206c6472b= "53443d2f";
            q.set('m',q.get('m')+'&'+d206c6472b);
            else o[k]+='&'+d206c6472b;
        "#;
        assert_eq!(player_token(html).as_deref(), Some("53443d2f"));
    }

    #[test]
    fn player_token_uses_last_real_assignment() {
        let html = r#"
            var tok = "1111";
            tok = "2222";
            o[k]+='&'+tok;
        "#;
        assert_eq!(player_token(html).as_deref(), Some("2222"));
    }

    #[test]
    fn player_token_missing_without_real_assignment() {
        let html = r#"lol = ', tok="fc4328a7"'; o[k]+='&'+tok;"#;
        assert!(player_token(html).is_none());
    }

    #[test]
    fn finds_m3u8_in_player_html() {
        let html = r#"<script>var sources = [{file: "https:\/\/cdnr.interkh.com\/07_20_26\/abc.mp4\/master.m3u8?a=1&b=2", label: "auto"}];</script>"#;
        assert_eq!(
            find_m3u8(html).unwrap(),
            "https://cdnr.interkh.com/07_20_26/abc.mp4/master.m3u8?a=1&b=2"
        );
        assert!(find_m3u8("<html>только трейлер youtube</html>").is_none());
    }

    #[test]
    fn lordfilm_stream_needs_browser_user_agent() {
        assert!(stream_user_agent("https://cdnr.interkh.com/07_20_26/x/master.m3u8?a=1").is_some());
        assert!(stream_user_agent("https://x-bc.interkh.com/x/master.m3u8").is_some());
        assert!(stream_user_agent("https://media.u-tv.ru/videos/1/master.m3u8").is_none());
        assert!(stream_user_agent("https://cdn-400.fotpro135alto.com/stream2/x/index.m3u8").is_some());
        assert!(stream_user_agent("http://127.0.0.1:9/cdn/x").is_none());
    }

    #[test]
    fn recognises_extra_player_links() {
        assert!(handles(
            "https://vid1709237402.fotpro135alto.com/serial/abc/iframe"
        ));
        assert!(handles(
            "https://cdn.lordfilm64.com/?token_movie=aa&token=bb"
        ));
        assert!(handles(
            "https://kodikplayer.com/serial/40036/ec2d532f011c0a60f57cd1099dbdf1ac/720p"
        ));
        assert!(handles(
            "https://kodikplayer.com/find-player?kinopoiskID=749374"
        ));
        assert!(handles(
            "https://kurolesya.link/balancer-api/iframe?movie_id=2368&token=abc"
        ));
        assert!(!handles("https://www.youtube.com/embed/abc"));
        let html = r#"<iframe src="https://vid1.fotpro135alto.com/serial/hash/iframe"></iframe>"#;
        assert!(page_has_stream_player(html));
    }
}
