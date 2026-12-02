use axum::{
    body::Body,
    extract::Request,
    http::{header, Method, StatusCode},
    response::{IntoResponse, Response},
};

include!(concat!(env!("OUT_DIR"), "/ui_assets.rs"));

pub(crate) async fn serve(request: Request) -> Response {
    if !matches!(*request.method(), Method::GET | Method::HEAD) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let path = request.uri().path().strip_prefix('/').unwrap_or_default();
    let file = match ASSETS.binary_search_by_key(&path, |(path, _)| *path) {
        Ok(_) => path,
        // The console routes in the browser: any address that is not a file is one of its pages.
        // A missing asset (a dotted name, or anything under `assets/`) stays a 404 rather than
        // answering a script request with HTML.
        Err(_) if !path.starts_with("assets/") && !path.rsplit('/').next().unwrap_or_default().contains('.') => {
            "index.html"
        }
        Err(_) => return StatusCode::NOT_FOUND.into_response(),
    };
    let Ok(index) = ASSETS.binary_search_by_key(&file, |(path, _)| *path) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let bytes = ASSETS[index].1;
    let content_type = match file.rsplit('.').next().unwrap_or_default() {
        "html" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "woff2" => "font/woff2",
        _ => "application/octet-stream",
    };
    let cache_control = if file.starts_with("assets/") {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    };
    Response::builder()
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CACHE_CONTROL, cache_control)
        .header(header::CONTENT_LENGTH, bytes.len())
        .body(if request.method() == Method::HEAD {
            Body::empty()
        } else {
            Body::from(bytes)
        })
        .unwrap()
}
