import json
import os
import shutil
import socket
import subprocess
import sys
import threading
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from urllib.parse import urlsplit

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from nanobot.webui import remote_pair_server, remote_pairing, remote_ssh
from nanobot.webui.remote_instances import RemoteInstances
from nanobot.webui.remote_pairing import PairReceipt, PairStore, read_request, seal
from nanobot.webui.remote_ssh import (
    PairedSSHProfile,
    RemoteError,
    ssh_arguments,
    transport_arguments,
)


def ssh_public():
    return Ed25519PrivateKey.generate().public_key().public_bytes(serialization.Encoding.OpenSSH, serialization.PublicFormat.OpenSSH).decode()


def receipt(request, **updates):
    return PairReceipt(**dict(id=request.id, ssh_key=request.ssh_key, host="203.0.113.1", user="ubuntu",
                             ssh_port=22, host_key=ssh_public(), hostname="team", config_path="/srv/nanobot/config.json",
                             port=8765, secret="private-webui-credential", authorized_until=int(time.time()) + 86400,
                             **updates))


def _make_pair(root):
    root.mkdir(parents=True, exist_ok=True)
    store = PairStore(root)
    start = store.start()
    request = read_request(start["command"].split()[-1])
    value = receipt(request)
    return store, start, request, value, seal(request, value)


def test_pair_store_round_trip_wrapping_expiry_tampering_and_cancel(tmp_path, monkeypatch):
    # Round-trip preview hides secrets, persists across restart, sets strict permissions, and encrypts receipt
    store, start, request, value, code = _make_pair(tmp_path / "round_trip")
    assert "secret" not in json.dumps(start)
    assert "private-webui-credential" not in code
    preview = store.preview(request.id, code)
    assert preview["host"] == "ubuntu@203.0.113.1"
    assert "secret" not in json.dumps(preview)
    store.finish(request.id, code)
    assert PairStore(store.root.parent).connection(request.id)["secret"] == value.secret
    assert store.finish(request.id, code) == value
    if os.name != "nt":
        for path in store.path(request.id).iterdir():
            assert path.stat().st_mode & 0o777 == 0o600
        assert store.path(request.id).stat().st_mode & 0o777 == 0o700
    assert value.secret not in (store.path(request.id) / "receipt").read_text()

    # Legacy request without return origin falls back to empty return link
    assert remote_pairing.return_link(request, code) == ""

    # Wrapped console code is accepted
    store, _, request, _, code = _make_pair(tmp_path / "wrapped")
    wrapped = "\n".join(code[i:i + 80] for i in range(0, len(code), 80))
    assert store.preview(request.id, wrapped)["id"] == request.id

    # Request expiry and reconnect authorization have distinct lifetimes
    store, _, request, _, code = _make_pair(tmp_path / "expiry")
    store.finish(request.id, code)
    with monkeypatch.context() as mp:
        mp.setattr(remote_pairing.time, "time", lambda: request.expires + 1)
        with pytest.raises(RemoteError, match="pair_expired"):
            store.preview(request.id, code)
        assert store.connection(request.id)["secret"]

    # Wrong request, tampering, and SSH key option injection fail closed
    store, start, request, _, code = _make_pair(tmp_path / "tamper")
    another = store.start()
    for invalid in [code[:-20] + "AAAAAAAAAAAAAAAAAAAA", "garbage", "nbpc1." + "A" * 32769]:
        with pytest.raises(RemoteError, match="pair_invalid"):
            store.preview(request.id, invalid)
    with pytest.raises(RemoteError, match="pair_invalid"):
        store.preview(another["id"], code)
    assert not (store.path(request.id) / "receipt").exists()
    raw = remote_pairing.unpack("nbpr1.", start["command"].split()[-1])
    raw["ssh_key"] = 'command="sh" ' + raw["ssh_key"]
    with pytest.raises(RemoteError, match="pair_invalid"):
        read_request(remote_pairing.pack("nbpr1.", raw))

    # Cancel only deletes pending pair files and rejects path traversal
    store, _, request, _, code = _make_pair(tmp_path / "cancel")
    pending = store.start()
    store.cancel(pending["id"])
    assert not store.path(pending["id"]).exists()
    store.finish(request.id, code)
    store.cancel(request.id)
    assert store.connection(request.id)["secret"]
    with pytest.raises(RemoteError):
        store.cancel("../../outside")


def test_return_link_loopback_validation_and_rejection(tmp_path):
    loopback_origins = ["http://127.0.0.1:8870", "http://localhost:5173", "http://[::1]:8765"]
    for idx, origin in enumerate(loopback_origins):
        case_dir = tmp_path / f"valid_{idx}"
        case_dir.mkdir()
        store = PairStore(case_dir)
        started = store.start(origin)
        request = read_request(started["command"].split()[-1])
        value = receipt(request)
        code = seal(request, value)
        link = remote_pairing.return_link(request, code)
        assert link == origin + "/#/remote?pairing=" + code, origin
        assert not urlsplit(link).query, origin
        assert "private-webui-credential" not in link, origin
        assert PairStore(case_dir).preview(request.id, code)["host"] == "ubuntu@203.0.113.1", origin

    invalid_origins = [
        "https://example.com", "http://127.0.0.1.evil.test", "http://127.0.0.1@evil.test",
        "http://127.0.0.1:0", "http://127.0.0.1:65536", "http://127.0.0.1/path",
        "http://127.0.0.1?redirect=bad", "http://127.0.0.1#bad", "http://127.0.0.1\n",
        "http://2130706433", "file:///tmp",
    ]
    for idx, origin in enumerate(invalid_origins):
        case_dir = tmp_path / f"invalid_{idx}"
        case_dir.mkdir()
        store = PairStore(case_dir)
        with pytest.raises(RemoteError, match="pair_invalid"):
            store.start(origin)
        assert not store.root.exists(), origin


async def test_authorization_expiry_and_corrupt_receipt_handling(tmp_path, monkeypatch):
    # Expired device cannot connect, while authorization_until still reports expiry timestamp
    store, _, request, value, code = _make_pair(tmp_path / "expired")
    store.finish(request.id, code)
    with monkeypatch.context() as mp:
        mp.setattr(remote_pairing.time, "time", lambda: value.authorized_until + 1)
        with pytest.raises(RemoteError, match="pair_authorization_expired"):
            store.connection(request.id)
        assert store.authorization_until(request.id) == value.authorized_until

    # Corrupt receipt returns None for authorization_until and fails closed on connection
    store, _, request, _, code = _make_pair(tmp_path / "corrupt")
    store.finish(request.id, code)
    (store.path(request.id) / "receipt").write_text("invalid")
    assert store.authorization_until(request.id) is None
    with pytest.raises(RemoteError, match="pair_invalid"):
        store.connection(request.id)

    # Saved pair snapshot exposes only expiry and public metadata, and blocks connect when expired
    store, _, request, value, code = _make_pair(tmp_path / "snapshot")
    manager = RemoteInstances(store.root.parent)
    await manager.action("pair_finish", {"id": request.id, "code": code})
    with monkeypatch.context() as mp:
        mp.setattr(remote_pairing.time, "time", lambda: value.authorized_until + 1)
        profile = manager.snapshot()["profiles"][0]
        assert profile["authorized_until"] == value.authorized_until
        assert value.secret not in json.dumps(profile)
        assert "receipt" not in profile and "exchange_key" not in profile
        with pytest.raises(RemoteError, match="pair_authorization_expired"):
            await manager.action("connect", {"id": request.id})


@pytest.mark.skipif(sys.platform == "win32", reason="Linux server authorization uses POSIX ownership and flock")
def test_server_authorization_restricted_key_revoke_and_symlink_rejection(tmp_path):
    # Appends restricted key, rejects duplicate authorization, and revoke preserves existing keys
    _, _, request, _, _ = _make_pair(tmp_path / "grant_pair")
    home = tmp_path / "server-home"
    home.mkdir()
    (home / ".ssh").mkdir(mode=0o700)
    original = ssh_public() + " existing-admin\n"
    keys = home / ".ssh/authorized_keys"
    keys.write_text(original)
    remote_pair_server.write_authorization(home, request, 8765, int(time.time()) + 86400)
    lines = keys.read_text().splitlines()
    assert lines[0] + "\n" == original
    assert lines[1].startswith('restrict,expiry-time="')
    assert "port-forwarding" not in lines[1]
    assert request.ssh_key in lines[1]
    assert "private-webui" not in (home / ".ssh/nanobot-remote" / request.id / "bridge.py").read_text()
    with pytest.raises(RemoteError, match="pair_used"):
        remote_pair_server.write_authorization(home, request, 8765, int(time.time()) + 86400)
    remote_pair_server.remove_authorization(home, request.id)
    assert keys.read_text() == original
    remote_pair_server.remove_authorization(home, request.id)
    assert keys.read_text() == original

    # Refuses symlinked authorized_keys without touching target
    _, _, symlink_request, _, _ = _make_pair(tmp_path / "symlink_pair")
    symlink_home = tmp_path / "server"
    (symlink_home / ".ssh").mkdir(parents=True, mode=0o700)
    outside = tmp_path / "important"
    outside.write_text("untouched")
    (symlink_home / ".ssh/authorized_keys").symlink_to(outside)
    with pytest.raises(OSError):
        remote_pair_server.write_authorization(symlink_home, symlink_request, 8765, int(time.time()) + 86400)
    assert outside.read_text() == "untouched"


def test_server_authorize_public_ws_requirements_and_failure_safety(tmp_path, monkeypatch):
    # Public WebSocket config keeps only the private gateway target and leaves config file untouched
    for idx, field in enumerate(["publicWsUrl", "public_ws_url"]):
        case_dir = tmp_path / f"public_ws_{idx}"
        store, _, request, original, _ = _make_pair(case_dir / "pair")
        path = case_dir / "config.json"
        before = json.dumps({
            "providers": {"deepseek": {"apiKey": "not-exported"}},
            "channels": {"websocket": {"enabled": True, "port": 8865, "tokenIssueSecret": "webui-only",
                                        field: "wss://example.test/chat", "path": "/chat"}},
        })
        path.write_text(before)
        install = Mock()
        with monkeypatch.context() as mp:
            mp.setattr(remote_pair_server, "as_account", install)
            code = remote_pair_server.authorize(request, host=original.host, user=original.user, ssh_port=22,
                                                config=path, host_key=original.host_key, until=original.authorized_until)

        saved = store.finish(request.id, code)
        assert saved.port == 8865 and saved.secret == "webui-only", field
        assert saved.config_path == str(path.resolve()), field
        assert "wss://" not in saved.model_dump_json() and "not-exported" not in saved.model_dump_json(), field
        install.assert_called_once_with(
            original.user, "install", {"request": request.model_dump(), "port": 8865, "until": original.authorized_until},
        )
        assert path.read_text() == before, field

    # Public WebSocket does not override SSH pairing requirements
    incompatible_cases = [
        ({"trustedProxyAuth": {"assertionHeader": "X-User", "trustedPeerCidrs": ["127.0.0.1/32"]}},
         "incompatible_gateway"),
        ({"trusted_proxy_auth": {"assertion_header": "X-User", "trusted_peer_cidrs": ["127.0.0.1/32"]}},
         "incompatible_gateway"),
        ({"sslCertfile": "/etc/nanobot/cert.pem", "sslKeyfile": "/etc/nanobot/key.pem"}, "incompatible_gateway"),
        ({"tokenIssueSecret": ""}, "webui_auth_required"),
    ]
    for idx, (settings, error) in enumerate(incompatible_cases):
        case_dir = tmp_path / f"incompatible_{idx}"
        _, _, request, original, _ = _make_pair(case_dir / "pair")
        path = case_dir / "config.json"
        path.write_text(json.dumps({"channels": {"websocket": {
            "enabled": True, "tokenIssueSecret": "webui-only", "publicWsUrl": "wss://example.test/chat",
            "path": "/chat", **settings,
        }}}))
        install = Mock()
        with monkeypatch.context() as mp:
            mp.setattr(remote_pair_server, "as_account", install)
            with pytest.raises(RemoteError, match=f"^{error}$"):
                remote_pair_server.authorize(request, host=original.host, user=original.user, ssh_port=22,
                                             config=path, host_key=original.host_key, until=original.authorized_until)
        install.assert_not_called()

    # Missing config failure before authorizing does not invoke key installation
    _, _, request, value, _ = _make_pair(tmp_path / "missing_config")
    install = Mock()
    with monkeypatch.context() as mp:
        mp.setattr(remote_pair_server, "as_account", install)
        with pytest.raises(RemoteError):
            remote_pair_server.authorize(request, host=value.host, user=value.user, ssh_port=22,
                                         config=tmp_path / "missing", host_key=value.host_key,
                                         until=value.authorized_until)
    install.assert_not_called()


async def test_ssh_transport_arguments_route_import_and_non_posix_import(tmp_path, monkeypatch):
    # Paired transport cannot fall back to generic probe or forwarding
    store, _, request, value, _ = _make_pair(tmp_path / "transport")
    with monkeypatch.context() as mp:
        mp.setattr(remote_ssh.shutil, "which", lambda _: "/usr/bin/ssh")
        profile = PairedSSHProfile(**store.profile(value).model_dump())
        args = ssh_arguments(profile)
        assert "IdentityAgent=none" in args and "IdentitiesOnly=yes" in args
        assert args[1:3] == ["-F", os.devnull]
        transport = transport_arguments(profile, value.port, store.path(request.id) / "known_hosts")
        assert "-W" not in transport
        assert transport[-1] == "nanobot-remote-bridge-v2"
        assert "sudo" not in " ".join(transport)

    # Route import copies only network options and rejects mismatched hostname
    config = tmp_path / "ssh_config"
    config.write_text("")
    process = SimpleNamespace(returncode=0, communicate=AsyncMock(return_value=(
        b"hostname 203.0.113.1\nuser ubuntu\nport 22\nidentityfile /private/admin-key\nproxycommand nc -b en0 %h %p\nbindaddress none\nbindinterface none\nproxyjump none\n", b"")))
    with monkeypatch.context() as mp:
        mp.setattr(remote_ssh.asyncio, "create_subprocess_exec", AsyncMock(return_value=process))
        mp.setattr(remote_ssh, "stop_process", AsyncMock())
        ssh_profile = remote_ssh.RemoteProfile(name="existing", host="alias", ssh_config=str(config))
        route = await remote_ssh.pairing_route(ssh_profile, "203.0.113.1")
        assert route == "Host *\n    proxycommand nc -b en0 %h %p\n"
        assert "identity" not in route and "admin" not in route
        with pytest.raises(RemoteError, match="pair_route_mismatch"):
            await remote_ssh.pairing_route(ssh_profile, "different.example")

    # Windows clients still exercise encryption, import, reconnect and metadata without fcntl/pwd
    script = """
import sys
sys.modules['fcntl'] = None
sys.modules['pwd'] = None
from nanobot.webui import remote_pair_server, remote_pairing
from nanobot.cli import remote
assert remote_pair_server.metadata
assert remote_pairing.PairStore
"""
    result = subprocess.run([sys.executable, "-c", script], capture_output=True, timeout=15)
    assert result.returncode == 0, result.stderr.decode()


def test_bridge_streaming_and_guard_rejections(tmp_path):
    # Fixed bridge streams only to baked-in loopback port regardless of SSH_ORIGINAL_COMMAND
    for idx, command in enumerate(["echo MUST-NOT-EXECUTE", "nanobot-remote-bridge-v2"]):
        case_dir = tmp_path / f"stream_{idx}"
        listener = socket.socket()
        listener.bind(("127.0.0.1", 0))
        listener.listen(1)
        port = listener.getsockname()[1]

        def serve(sock=listener):
            with sock:
                connection, _ = sock.accept()
                with connection:
                    data = bytearray()
                    while chunk := connection.recv(8192):
                        data.extend(chunk)
                    connection.sendall(b"received:" + data)

        worker = threading.Thread(target=serve, daemon=True)
        worker.start()
        target = case_dir / ".ssh" / "nanobot-remote" / "device"
        target.mkdir(parents=True)
        line = "restrict fixture-key nanobot-remote:device\n"
        (target / "authorization").write_text(line)
        (case_dir / ".ssh" / "authorized_keys").write_text(line)
        bridge = target / "bridge.py"
        bridge.write_text(remote_pair_server.bridge_source(port, int(time.time()) + 60))
        result = subprocess.run([sys.executable, "-I", "-S", str(bridge)],
                                input=b"hello-webui", capture_output=True, timeout=5,
                                env={**os.environ, "SSH_ORIGINAL_COMMAND": command})
        worker.join(2)
        assert result.returncode == 0, command
        prefix = remote_ssh._BRIDGE_READY if command == "nanobot-remote-bridge-v2" else b""
        assert result.stdout == prefix + b"received:hello-webui", command

    # Guarded bridge rejects expired, revoked, missing, or mismatched authorizations without connecting
    for reason in ["expired", "revoked", "missing", "another-device"]:
        case_dir = tmp_path / f"guard_{reason}"
        target = case_dir / ".ssh" / "nanobot-remote" / "device"
        target.mkdir(parents=True)
        line = "restrict fixture-key nanobot-remote:device\n"
        (target / "authorization").write_text(line)
        keys = case_dir / ".ssh" / "authorized_keys"
        keys.write_text(
            line if reason == "expired"
            else line.replace(":device", ":other") if reason == "another-device"
            else ""
        )
        if reason == "missing":
            keys.unlink()
        bridge = target / "bridge.py"
        bridge.write_text(remote_pair_server.bridge_source(1, int(time.time()) + (-1 if reason == "expired" else 60)))
        result = subprocess.run([sys.executable, "-I", "-S", str(bridge)], capture_output=True, timeout=5,
                                env={**os.environ, "SSH_ORIGINAL_COMMAND": "nanobot-remote-bridge-v2"})
        assert result.returncode == 1, reason
        assert not result.stdout, reason
        assert b"Permission denied" in result.stderr, reason


async def test_api_pair_lifecycle_and_failed_forget_recovery(tmp_path, monkeypatch):
    # API pair finalization pins host, hides credentials, blocks manual save, ignores cancel, and removes cleanly
    api_dir = tmp_path / "api_lifecycle"
    api_dir.mkdir()
    manager = RemoteInstances(api_dir)
    started = await manager.action("pair_start", {})
    request = read_request(started["command"].split()[-1])
    value = receipt(request)
    code = seal(request, value)
    preview = await manager.action("pair_preview", {"id": request.id, "code": code})
    assert "secret" not in preview
    result = await manager.action("pair_finish", {"id": request.id, "code": code})
    assert result["profiles"][0]["paired"] is True
    assert "private-webui" not in json.dumps(result)
    assert "private-webui" not in manager.path.read_text()
    assert manager._known_hosts(request.id).read_text() == "nanobot-remote " + value.host_key + "\n"
    again = await manager.action("pair_finish", {"id": request.id, "code": code})
    assert again["id"] == request.id and len(again["profiles"]) == 1
    with pytest.raises(RemoteError, match="pair_managed"):
        await manager.action("save", {"id": request.id, "profile": manager.pairing.profile(value).model_dump()})
    await manager.action("pair_cancel", {"id": request.id})
    assert manager.pairing.connection(request.id)["secret"]
    await manager.action("remove", {"id": request.id})
    assert not manager.pairing.path(request.id).exists()
    assert manager.snapshot()["profiles"] == []

    # Failed forget preserves saved pair files across restart and allows subsequent rename/remove retry
    forget_dir = tmp_path / "failed_forget"
    forget_dir.mkdir()
    manager = RemoteInstances(forget_dir)
    request = read_request((await manager.action("pair_start", {}))["command"].split()[-1])
    value = receipt(request)
    await manager.action("pair_finish", {"id": request.id, "code": seal(request, value)})
    directory_before = manager.path.read_bytes()
    identity_path = manager.pairing.path(request.id) / "identity"
    identity_before = identity_path.read_bytes()

    def fail_save(_profiles):
        raise OSError("disk full")

    with monkeypatch.context() as mp:
        mp.setattr(manager, "_write", fail_save)
        with pytest.raises(OSError, match="disk full"):
            await manager.action("remove", {"id": request.id})

    restarted = RemoteInstances(forget_dir)
    assert restarted.path.read_bytes() == directory_before
    assert restarted.snapshot()["profiles"][0]["id"] == request.id
    assert identity_path.read_bytes() == identity_before
    assert restarted.pairing.connection(request.id)["secret"] == value.secret
    assert restarted._known_hosts(request.id).exists()
    await restarted.action("rename", {"id": request.id, "name": "Still usable"})
    await restarted.action("remove", {"id": request.id})
    assert restarted.snapshot()["profiles"] == []
    assert not identity_path.exists()


async def test_repeated_pairing_grouping_isolation_and_rename(tmp_path, monkeypatch):
    # Repeated pairing groups one instance without deleting existing authorizations
    group_dir = tmp_path / "group"
    group_dir.mkdir()
    manager = RemoteInstances(group_dir)
    first = read_request((await manager.action("pair_start", {}))["command"].split()[-1])
    original = receipt(first)
    await manager.action("pair_finish", {"id": first.id, "code": seal(first, original)})
    profiles = manager._read()
    profiles[first.id].name = "My team"
    manager._write(profiles)
    before = manager.pairing.path(first.id).joinpath("identity").read_bytes()
    second = read_request((await manager.action("pair_start", {}))["command"].split()[-1])
    renewed = original.model_copy(update={"id": second.id, "ssh_key": second.ssh_key})
    code = seal(second, renewed)
    preview = await manager.action("pair_preview", {"id": second.id, "code": code})
    assert preview["existing_connection"] == {"id": first.id, "name": "My team", "connected": False}
    assert len(manager.snapshot()["profiles"]) == 1
    result = await manager.action("pair_finish", {"id": second.id, "code": code})
    assert result["id"] == second.id
    assert len(result["profiles"]) == 2
    assert {item["instance_id"] for item in result["profiles"]} == {first.id}
    assert {item["name"] for item in result["profiles"]} == {"My team"}
    assert manager.pairing.path(first.id).joinpath("identity").read_bytes() == before
    assert manager.pairing.connection(second.id)["secret"] == original.secret
    assert original.secret not in json.dumps(result)
    assert original.host_key not in json.dumps(result)
    assert (await manager.action("pair_finish", {"id": second.id, "code": code}))["id"] == second.id
    assert len({item["instance_id"] for item in RemoteInstances(group_dir).snapshot()["profiles"]}) == 1
    await manager.action("remove", {"id": second.id})
    assert manager.pairing.path(first.id).joinpath("identity").read_bytes() == before
    assert len(manager.snapshot()["profiles"]) == 1

    # Different pairing destinations are never grouped even with same name or IP
    changes = [
        {"host": "203.0.113.2"}, {"user": "other"}, {"ssh_port": 2222},
        {"config_path": "/srv/other/config.json"}, {"port": 9876},
        {"secret": "another-private-credential"}, {"token_issue_path": "/different-issuer"},
        {"host_key": ssh_public()},
    ]
    for idx, change in enumerate(changes):
        case_dir = tmp_path / f"distinct_{idx}"
        case_dir.mkdir()
        case_mgr = RemoteInstances(case_dir)
        req1 = read_request((await case_mgr.action("pair_start", {}))["command"].split()[-1])
        orig = receipt(req1)
        await case_mgr.action("pair_finish", {"id": req1.id, "code": seal(req1, orig)})
        req2 = read_request((await case_mgr.action("pair_start", {}))["command"].split()[-1])
        other = orig.model_copy(update={"id": req2.id, "ssh_key": req2.ssh_key, **change})
        other_code = seal(req2, other)
        other_preview = await case_mgr.action("pair_preview", {"id": req2.id, "code": other_code})
        assert "existing_connection" not in other_preview, change
        other_result = await case_mgr.action("pair_finish", {"id": req2.id, "code": other_code})
        assert len({item["instance_id"] for item in other_result["profiles"]}) == 2, change

    # Rename updates only verified sibling grants without touching receipts or pausing live proxy
    rename_dir = tmp_path / "rename"
    rename_dir.mkdir()
    rename_mgr = RemoteInstances(rename_dir)
    first = read_request((await rename_mgr.action("pair_start", {}))["command"].split()[-1])
    original = receipt(first)
    await rename_mgr.action("pair_finish", {"id": first.id, "code": seal(first, original)})
    requests = [first]
    for path in [original.config_path, "/srv/different/config.json"]:
        request = read_request((await rename_mgr.action("pair_start", {}))["command"].split()[-1])
        value = original.model_copy(update={"id": request.id, "ssh_key": request.ssh_key, "config_path": path})
        await rename_mgr.action("pair_finish", {"id": request.id, "code": seal(request, value)})
        requests.append(request)
    before_profiles = rename_mgr._read()
    receipts = {item.id: rename_mgr.pairing.path(item.id).joinpath("receipt").read_bytes() for item in requests}
    live = SimpleNamespace(tunnel=SimpleNamespace(active=True), error="", gateway_id="live-session",
                           health_check=None, health_checked_at=0, proxy=SimpleNamespace(pause=AsyncMock()))
    rename_mgr.connections[first.id] = live
    result = await rename_mgr.action("rename", {"id": requests[1].id, "name": "My cloud"})
    assert [p["name"] for p in result["profiles"]] == ["My cloud", "My cloud", original.hostname]
    for item in requests:
        assert rename_mgr.pairing.path(item.id).joinpath("receipt").read_bytes() == receipts[item.id]
        assert rename_mgr._read()[item.id].model_dump(exclude={"name"}) == before_profiles[item.id].model_dump(exclude={"name"})
    live.proxy.pause.assert_not_awaited()

    # Grouping old receipts is read-only and tolerates expired or missing grants
    readonly_dir = tmp_path / "readonly_group"
    readonly_dir.mkdir()
    ro_mgr = RemoteInstances(readonly_dir)
    first = read_request((await ro_mgr.action("pair_start", {}))["command"].split()[-1])
    original = receipt(first)
    await ro_mgr.action("pair_finish", {"id": first.id, "code": seal(first, original)})
    second = read_request((await ro_mgr.action("pair_start", {}))["command"].split()[-1])
    other = original.model_copy(update={"id": second.id, "ssh_key": second.ssh_key})
    await ro_mgr.action("pair_finish", {"id": second.id, "code": seal(second, other)})
    saved = ro_mgr.path.read_bytes()
    with monkeypatch.context() as mp:
        mp.setattr(time, "time", lambda: original.authorized_until + 10)
        assert len({item["instance_id"] for item in ro_mgr.snapshot()["profiles"]}) == 1
        assert ro_mgr.path.read_bytes() == saved
        with pytest.raises(RemoteError, match="pair_authorization_expired"):
            ro_mgr.pairing.connection(first.id)
        ro_mgr.pairing.path(second.id).joinpath("receipt").unlink()
        ro_result = ro_mgr.snapshot()["profiles"]
        assert len(ro_result) == 2
        assert "instance_id" not in ro_result[1]
        assert ro_mgr.path.read_bytes() == saved


async def test_repair_route_retention_and_moved_data_root(tmp_path, monkeypatch):
    # Re-pairing retains route and reuses only a healthy existing connection
    for healthy in (True, False):
        case_dir = tmp_path / f"repair_{healthy}"
        case_dir.mkdir()
        manager = RemoteInstances(case_dir)
        first = read_request((await manager.action("pair_start", {}))["command"].split()[-1])
        original = receipt(first)
        await manager.action("pair_finish", {"id": first.id, "code": seal(first, original)})
        route = manager.pairing.path(first.id) / "ssh_route"
        route.write_text("Host *\n  ProxyCommand /usr/bin/nc -b en0 %h %p\n")
        profiles = manager._read()
        profiles[first.id].ssh_config = str(route)
        profiles[first.id].local_port = 23456
        manager._write(profiles)
        live = SimpleNamespace(tunnel=SimpleNamespace(active=True), error="", gateway_id="live-session",
                               health_check=None, health_checked_at=0, proxy=SimpleNamespace(pause=AsyncMock()))
        manager.connections[first.id] = live

        async def check(connection, is_healthy=healthy):
            connection.error = "" if is_healthy else "remote_auth_failed"

        with monkeypatch.context() as mp:
            mp.setattr(manager, "_check", check)
            second = read_request((await manager.action("pair_start", {}))["command"].split()[-1])
            renewed = original.model_copy(update={"id": second.id, "ssh_key": second.ssh_key})
            code = seal(second, renewed)
            result = await manager.action("pair_finish", {"id": second.id, "code": code})

        assert result["id"] == (first.id if healthy else second.id), healthy
        assert manager.connections[first.id] is live, healthy
        live.proxy.pause.assert_not_awaited()
        assert manager._read()[first.id].local_port == 23456, healthy
        new_route = manager.pairing.path(second.id) / "ssh_route"
        assert new_route.read_text() == route.read_text(), healthy
        if os.name != "nt":
            assert new_route.stat().st_mode & 0o777 == 0o600, healthy
        assert manager._read()[second.id].ssh_config == str(new_route), healthy

    # Paired profile follows a moved data root with or without an imported route
    for with_route in (False, True):
        case_dir = tmp_path / f"moved_{with_route}"
        case_dir.mkdir()
        original_dir = case_dir / "original"
        manager = RemoteInstances(original_dir)
        started = await manager.action("pair_start", {})
        request = read_request(started["command"].split()[-1])
        value = receipt(request)
        await manager.action("pair_finish", {"id": request.id, "code": seal(request, value)})
        external = case_dir / "external-ssh-config"
        external.write_text("Host alias\n    HostName 203.0.113.1\n")
        source = await manager.action("save", {"profile": {
            "name": "Existing route", "host": "alias", "ssh_config": str(external),
        }})
        with monkeypatch.context() as mp:
            if with_route:
                mp.setattr(remote_ssh, "pairing_route", AsyncMock(return_value="Host *\n"))
                await manager.action("pair_route", {"id": request.id, "route_id": source["id"]})
            await manager.close()
            moved = case_dir / "renamed-data-root"
            shutil.move(str(original_dir), moved)
            restarted = RemoteInstances(moved)
            profiles = (await restarted.health())["profiles"]
            paired = next(item for item in profiles if item["id"] == request.id)
            assert paired["identity_file"] == str(restarted.pairing.path(request.id) / "identity"), with_route
            assert paired["ssh_config"] == (
                str(restarted.pairing.path(request.id) / "ssh_route") if with_route else ""
            ), with_route
            assert next(item for item in profiles if item["id"] == source["id"])["ssh_config"] == str(external), with_route

            async def check_transport(profile, port, known_hosts, **kwargs):
                assert profile.identity_file == paired["identity_file"]
                assert profile.ssh_config == paired["ssh_config"]
                args = ssh_arguments(profile, known_hosts)
                assert str(original_dir) not in " ".join(args)
                assert known_hosts.read_text() == "nanobot-remote " + value.host_key + "\n"
                raise RemoteError("ssh_unreachable")

            mp.setattr(remote_ssh, "open_tunnel", check_transport)
            mp.setattr(remote_ssh.shutil, "which", lambda _: "/usr/bin/ssh")
            with pytest.raises(RemoteError, match="ssh_unreachable"):
                await restarted.action("connect", {"id": request.id})
        await restarted.action("remove", {"id": request.id})
        assert not restarted.pairing.path(request.id).exists(), with_route
        assert external.exists(), with_route
        assert len(RemoteInstances(moved).snapshot()["profiles"]) == 1, with_route
