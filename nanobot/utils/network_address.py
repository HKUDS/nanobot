def local_connect_host(bind_host: str) -> str:
    host = bind_host.strip()
    if host.startswith("[") and host.endswith("]") and ":" in host:
        host = host[1:-1]
    if host in {"", "0.0.0.0"}:
        return "127.0.0.1"
    return "::1" if host == "::" else host


def local_url_authority(bind_host: str, port: int) -> str:
    host = local_connect_host(bind_host)
    return f"[{host}]:{port}" if ":" in host else f"{host}:{port}"
