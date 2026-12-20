"""Standalone, dependency-free result page for browser authorization flows."""

from html import escape


def oauth_result_page(title: str, message: str, *, close_window: bool = False) -> str:
    title = escape(title)
    close = "<script>setTimeout(() => window.close(), 700)</script>" if close_window else ""
    return (
        '<!doctype html><html lang="en"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width,initial-scale=1">'
        f'<title>{title}</title><style>'
        ':root{color-scheme:light dark}body{margin:0;min-height:100dvh;display:grid;place-items:center;'
        'font:1rem/1.5 system-ui,sans-serif;color:CanvasText;background:Canvas}'
        'main{max-width:34rem;margin:1.5rem}h1{font-size:1.5rem}p{overflow-wrap:break-word}'
        f'</style></head><body><main><h1>{title}</h1><p>{escape(message)}</p></main>{close}</body></html>'
    )
