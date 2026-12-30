//! Фильтр запросов только для WebView2, созданного в cinema_open.
//! Установка живёт вместе с этим окном, адреса запросов никуда не записываются.
use std::time::Duration;

use tauri::{Url, WebviewWindow};
use webview2_com::{
    take_pwstr,
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_22, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
        COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
    },
    WebResourceRequestedEventHandler,
};
use windows::core::{w, Interface, PWSTR};
use windows::Win32::UI::Shell::SHCreateMemStream;

#[derive(Debug, PartialEq)]
enum Action {
    Allow,
    Empty,
    EmptyVast,
}

fn classify(address: &str) -> Action {
    let Ok(url) = Url::parse(address) else {
        return Action::Allow;
    };
    if !matches!(url.scheme(), "http" | "https") {
        return Action::Allow;
    }
    let host = url.host_str().unwrap_or_default().trim_end_matches('.');
    let path = url.path().to_ascii_lowercase();
    // Фильтруем только известные адреса и конечные точки рекламных плееров.
    // Слова в названии фильма и в параметрах ссылки не являются признаком рекламы.
    let endpoint = path.trim_end_matches('/').rsplit('/').next().unwrap_or("");
    if matches!(
        endpoint,
        "vast.xml"
            | "vast.php"
            | "getvast"
            | "get_vast"
            | "load-xml"
            | "ad-xml"
            | "preroll.xml"
            | "vast2"
            | "vast3"
            | "vast4"
    ) || matches!(
        path.as_str(),
        "/vast" | "/vast/" | "/api/vast" | "/ads/vast" | "/load-xml" | "/load-xml/" | "/ad-xml" | "/ad-xml/"
    ) || host.starts_with("vast.")
    {
        return Action::EmptyVast;
    }
    const AD_HOSTS: &[&str] = &[
        "doubleclick.net",
        "googlesyndication.com",
        "googleadservices.com",
        "adservice.google.com",
        "an.yandex.ru",
        "an.yandex.net",
        "adfox.ru",
        "ad.mail.ru",
        "admanmedia.com",
        "ads.betweendigital.com",
        "ad.adriver.ru",
        "adskeeper.com",
        "mgid.com",
        "popads.net",
        "popcash.net",
        "adsterra.com",
        "adnxs.com",
        "vastroll.ru",
        "videonow.ru",
        "vidroll.ru",
        "videoroll.net",
        "vuegenesisvue.com",
    ];
    if AD_HOSTS
        .iter()
        .any(|d| host == *d || host.strip_suffix(d).is_some_and(|p| p.ends_with('.')))
        || (matches!(host, "yandex.ru" | "yandex.net" | "yastatic.net")
            && (path.starts_with("/ads/") || path.starts_with("/partner-code/")))
        || matches!(
            endpoint,
            "popunder.js"
                | "clickunder.js"
                | "popads.js"
                | "adsbygoogle.js"
                | "vmap.xml"
                | "vast.json"
        )
    {
        return Action::Empty;
    }
    Action::Allow
}

pub(super) async fn install(view: &WebviewWindow) -> Result<(), String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    view.with_webview(move |platform| {
        let _ = tx.send(register(platform).map_err(|e| e.to_string()));
    })
    .map_err(|e| e.to_string())?;
    tokio::time::timeout(Duration::from_secs(3), rx)
        .await
        .map_err(|_| "истекло время установки фильтра")?
        .map_err(|_| "окно закрыто")?
}

fn register(platform: tauri::webview::PlatformWebview) -> windows::core::Result<()> {
    // Все COM-объекты остаются в потоке WebView2. Обработчик захватывает
    // окружение для ответа, но не сам WebView, чтобы окно могло закрыться.
    unsafe {
        let web = platform.controller().CoreWebView2()?;
        let env = platform.environment();
        let mut token = 0;
        web.add_WebResourceRequested(
            &WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut uri = PWSTR::null();
                args.Request()?.Uri(&mut uri)?;
                let action = classify(&take_pwstr(uri));
                if action == Action::Allow {
                    return Ok(());
                }
                let response = if action == Action::EmptyVast {
                    // Корректный пустой список, чтобы плеер мог перейти к фильму.
                    let xml = SHCreateMemStream(Some(br#"<VAST version="3.0"></VAST>"#));
                    env.CreateWebResourceResponse(xml.as_ref(), 200, w!("OK"),
                        w!("Content-Type: application/xml\r\nAccess-Control-Allow-Origin: *\r\nCache-Control: no-store"))?
                } else {
                    env.CreateWebResourceResponse(None, 204, w!("No Content"),
                        w!("Access-Control-Allow-Origin: *\r\nCache-Control: no-store"))?
                };
                args.SetResponse(&response)
            })),
            &mut token,
        )?;
        let all = COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL;
        if let Ok(v22) = web.cast::<ICoreWebView2_22>() {
            v22.AddWebResourceRequestedFilterWithRequestSourceKinds(
                w!("https://*"),
                all,
                COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
            )?;
        } else {
            web.AddWebResourceRequestedFilter(w!("https://*"), all)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn block_ads_and_return_an_empty_vast() {
        for url in [
            "https://ads.doubleclick.net/banner",
            "https://an.yandex.ru/system/context.js",
            "https://example.test/js/popunder.js?x=5",
            "https://videoroll.net/js/roll.js",
        ] {
            assert_eq!(classify(url), Action::Empty);
        }
        for url in [
            "https://ad.test/VAST.xml?roll=1",
            "https://example.test/api/vast",
            "https://vast.example.test/player?id=22",
            "https://vuegenesisvue.com/load-xml/?id=314411&roll=pre&dcc=1&maximp=2",
            "https://any-ad-domain.test/ad-xml/?id=1",
        ] {
            assert_eq!(classify(url), Action::EmptyVast);
        }
    }

    #[test]
    fn keep_player_film_and_lookalike_urls() {
        for url in [
            "https://filmlord.tv/76642-film.html",
            "https://ru8.zona-tv.link/~bd-11-12",
            "https://nodoubleclick.net/video.mp4",
            "https://doubleclick.net.good.test/video.m3u8",
            "https://video.test/adventure/vast-sky.mp4?next=vast.xml",
            "https://player.test/player.js?url=an.yandex.ru",
            "https://cdn.test/segment-12.ts",
            "blob:https://example.test/id",
        ] {
            assert_eq!(classify(url), Action::Allow);
        }
    }
}
