from __future__ import annotations

import asyncio
import subprocess
import sys
import threading
from typing import Any
from unittest.mock import ANY, AsyncMock, MagicMock

import pytest

from nanobot.bus.queue import MessageBus
from nanobot.channels.contracts import ChannelValidationContext
from nanobot.channels.feishu import runtime as feishu
from nanobot.channels.feishu.connect import FeishuConnectStore
from nanobot.channels.feishu.runtime import FeishuChannel, FeishuConfig
from nanobot.channels.feishu.validation import validate
from nanobot.channels.feishu.websocket import FeishuWsRunner


@pytest.mark.asyncio
@pytest.mark.parametrize("shutdown", [False, True])
async def test_feishu_cancel_wins_over_inflight_confirmation(
    monkeypatch: pytest.MonkeyPatch,
    shutdown: bool,
) -> None:
    poll_started = threading.Event()
    release_poll = threading.Event()
    saved_results: list[dict[str, Any]] = []

    monkeypatch.setattr(feishu, "_init_registration", lambda _domain: None)
    monkeypatch.setattr(
        feishu,
        "_begin_registration",
        lambda _domain: {
            "device_code": "device-cancel",
            "qr_url": "https://qr.example/cancel",
            "expire_in": 600,
            "interval": 2,
        },
    )

    def fake_poll_registration_once(**_kwargs: Any) -> dict[str, str]:
        poll_started.set()
        assert release_poll.wait(timeout=5)
        return {
            "status": "succeeded",
            "domain": "feishu",
            "app_id": "late-app",
            "app_secret": "late-secret",
        }

    def fake_save_registration_result(
        result: dict[str, Any],
        **_kwargs: Any,
    ) -> str:
        saved_results.append(result)
        return "default"

    monkeypatch.setattr(feishu, "poll_registration_once", fake_poll_registration_once)
    monkeypatch.setattr(feishu, "save_registration_result", fake_save_registration_result)

    store = FeishuConnectStore()
    started = await store.handle("start", {})
    assert store.has_pending_work is True
    query = {"session_id": [started["session_id"]]}
    poll_task = asyncio.create_task(store.handle("poll", query))
    assert await asyncio.to_thread(poll_started.wait, 5)

    if shutdown:
        await store.close()
    else:
        cancelled = await store.handle("cancel", query)
        assert cancelled["status"] == "cancelled"
    release_poll.set()
    completed = await poll_task

    assert store.has_pending_work is False
    assert completed["status"] == "cancelled"
    assert saved_results == []


@pytest.mark.asyncio
async def test_feishu_cancel_does_not_interleave_with_registration_save(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    save_started = threading.Event()
    release_save = threading.Event()

    monkeypatch.setattr(feishu, "_init_registration", lambda _domain: None)
    monkeypatch.setattr(
        feishu,
        "_begin_registration",
        lambda _domain: {
            "device_code": "device-lock",
            "qr_url": "https://qr.example/lock",
            "expire_in": 600,
            "interval": 2,
        },
    )
    monkeypatch.setattr(
        feishu,
        "poll_registration_once",
        lambda **_kwargs: {
            "status": "succeeded",
            "domain": "feishu",
            "app_id": "saved-app",
            "app_secret": "saved-secret",
        },
    )

    def fake_save_registration_result(
        _result: dict[str, Any],
        **_kwargs: Any,
    ) -> str:
        save_started.set()
        assert release_save.wait(timeout=5)
        return "default"

    monkeypatch.setattr(feishu, "save_registration_result", fake_save_registration_result)

    store = FeishuConnectStore()
    started = await store.handle("start", {})
    query = {"session_id": [started["session_id"]]}
    poll_task = asyncio.create_task(store.handle("poll", query))
    assert await asyncio.to_thread(save_started.wait, 5)

    cancel_task = asyncio.create_task(store.handle("cancel", query))
    await asyncio.sleep(0)
    assert not cancel_task.done()

    release_save.set()
    completed = await poll_task
    cancelled = await cancel_task

    assert completed["status"] == "succeeded"
    assert cancelled["status"] == "cancelled"


@pytest.mark.asyncio
async def test_feishu_remove_assistant_updates_config_and_clears_pairing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from types import SimpleNamespace

    from nanobot import pairing
    from nanobot.channels.feishu.config import feishu_default_config
    from nanobot.channels.feishu.instances import remove_feishu_instance
    from nanobot.config import loader as config_loader

    defaults = feishu_default_config()
    two_instances = {
        "instances": [
            {"id": "default", "name": "First", "enabled": True, "appId": "cli_1", "appSecret": "sec_1"},
            {"id": "support", "name": "Support", "enabled": False, "appId": "cli_2", "appSecret": "sec_2"},
        ],
    }
    after_second = remove_feishu_instance(two_instances, defaults, "support")
    assert [item["id"] for item in after_second["instances"]] == ["default"]

    after_last = remove_feishu_instance(after_second, defaults, "default")
    assert len(after_last["instances"]) == 1
    assert after_last["instances"][0]["id"] == "default"
    assert after_last["instances"][0]["enabled"] is False
    assert after_last["instances"][0]["appId"] == ""

    with pytest.raises(ValueError, match="unknown Feishu instance id"):
        remove_feishu_instance(two_instances, defaults, "missing")

    fake_config = SimpleNamespace(channels=SimpleNamespace(feishu=two_instances))
    saved_configs: list[Any] = []
    cleared_channels: list[str] = []
    monkeypatch.setattr(config_loader, "load_config", lambda: fake_config)
    monkeypatch.setattr(config_loader, "save_config", lambda cfg: saved_configs.append(cfg.channels.feishu))
    monkeypatch.setattr(pairing, "clear_channel", lambda ch: cleared_channels.append(ch))

    store = FeishuConnectStore()
    removed = await store.handle("start", {"operation": ["remove"], "instance_id": ["support"]})
    assert removed["status"] == "removed"
    assert removed["instance_id"] == "support"
    assert [item["id"] for item in saved_configs[-1]["instances"]] == ["default"]
    assert cleared_channels == ["feishu.support"]


def test_saved_fields_do_not_claim_a_live_connection():
    result = validate(
        {"appId": "cli_not_verified", "appSecret": "not_verified"},
        ChannelValidationContext(),
    )
    assert result["status"] == "configured"
    assert result["can_enable"] is True
    assert "not_verified" not in str(result["checks"])


def test_missing_secret_still_needs_setup():
    result = validate({"appId": "cli_test"}, ChannelValidationContext())
    assert result["status"] == "needs_setup"
    assert result["can_enable"] is False


def _make_domain_channel(domain: str = "feishu") -> FeishuChannel:
    config = FeishuConfig(
        enabled=True,
        app_id="cli_test",
        app_secret="secret",
        allow_from=["*"],
        domain=domain,
    )
    ch = FeishuChannel(config, MessageBus())
    ch._client = MagicMock()
    ch._loop = None
    return ch


class TestFeishuConfigDomain:
    def test_domain_default_is_feishu(self):
        config = FeishuConfig()
        assert config.domain == "feishu"

    def test_default_config_includes_domain(self):
        default_cfg = FeishuChannel.default_config()
        assert "domain" in default_cfg
        assert default_cfg["domain"] == "feishu"


@pytest.mark.asyncio
@pytest.mark.parametrize("domain, expected_domain", [
    ("feishu", "https://open.feishu.cn"),
    ("lark", "https://open.larksuite.com"),
])
async def test_start_selects_domain_for_http_and_websocket_sdk_clients(
    domain, expected_domain, monkeypatch, tmp_path,
):
    lark = pytest.importorskip("lark_oapi")
    monkeypatch.setattr("nanobot.config.loader.get_config_path", lambda: tmp_path / "config.json")
    monkeypatch.setattr(
        "nanobot.channels.feishu.runtime.sync_saved_feishu_identity_boundary",
        lambda **_kwargs: False,
    )
    builder = MagicMock()
    for method in ("app_id", "app_secret", "domain", "log_level"):
        getattr(builder, method).return_value = builder
    monkeypatch.setattr(lark.Client, "builder", lambda: builder)
    ws_client = MagicMock()
    monkeypatch.setattr(lark.ws, "Client", ws_client)
    ch = _make_domain_channel(domain)

    async def started(*_args):
        ch._running = False

    ch._ws_runner = MagicMock(start_client=AsyncMock(side_effect=started), stop_client=AsyncMock())
    monkeypatch.setattr(ch, "_fetch_bot_open_id", lambda: None)
    try:
        await ch.start()
        builder.domain.assert_called_once_with(expected_domain)
        ws_client.assert_called_once_with(
            "cli_test", "secret", domain=expected_domain,
            event_handler=ANY,
            log_level=lark.LogLevel.INFO,
        )
        assert ch._client is builder.build.return_value
        ch._ws_runner.start_client.assert_awaited_once_with(ch.name, ws_client.return_value)
    finally:
        await ch.stop()


class _CleanCloseError(Exception):
    pass


class _SdkLikeClient:
    def __init__(self) -> None:
        self._auto_reconnect = True
        self.connected = asyncio.Event()
        self.reconnected = asyncio.Event()
        self.receive_errors = 0
        self.reconnects = 0
        self._receiving = False
        self._receive_events: asyncio.Queue[Exception] = asyncio.Queue()
        self._receive_task: asyncio.Task[None] | None = None

    async def _connect(self) -> None:
        self.connected.set()
        self._receive_task = asyncio.create_task(self._receive_message_loop())

    async def _receive_message_loop(self) -> None:
        try:
            self._receiving = True
            error = await self._receive_events.get()
            self._receiving = False
            raise error
        except asyncio.CancelledError:
            self._receiving = False
            raise
        except Exception:
            self.receive_errors += 1
            await self._disconnect()
            if self._auto_reconnect:
                self.reconnects += 1
                await self._connect()
                self.reconnected.set()

    async def _disconnect(self) -> None:
        if self._receiving:
            await self._receive_events.put(_CleanCloseError("1000 OK"))

    async def _ping_loop(self) -> None:
        await asyncio.Event().wait()


def test_concurrent_loop_initialization_starts_one_thread(monkeypatch) -> None:
    runner = FeishuWsRunner()
    created_loops: list[asyncio.AbstractEventLoop] = []
    release_start = threading.Event()

    def fake_run_loop() -> None:
        loop = asyncio.new_event_loop()
        created_loops.append(loop)
        assert release_start.wait(timeout=2)
        runner._loop = loop
        runner._ready.set()

    monkeypatch.setattr(runner, "_run_loop", fake_run_loop)
    loops: list[asyncio.AbstractEventLoop] = []
    threads = [threading.Thread(target=lambda: loops.append(runner._ensure_loop())) for _ in range(2)]

    for thread in threads:
        thread.start()
    release_start.set()
    for thread in threads:
        thread.join(timeout=2)

    assert len(created_loops) == 1
    assert loops == [created_loops[0], created_loops[0]]
    created_loops[0].close()


async def test_stop_cancels_sdk_receive_loop_without_reconnecting() -> None:
    runner = FeishuWsRunner()
    client = _SdkLikeClient()
    original_receive_loop: Any = client._receive_message_loop

    await runner._start_client("default", client)
    await asyncio.wait_for(client.connected.wait(), timeout=1)
    await runner._stop_client("default")
    await asyncio.sleep(0)

    assert client.receive_errors == 0
    assert client.reconnects == 0
    assert client._auto_reconnect is True
    assert client._receive_message_loop == original_receive_loop


async def test_network_failure_keeps_sdk_auto_reconnect_behavior() -> None:
    runner = FeishuWsRunner()
    client = _SdkLikeClient()

    await runner._start_client("default", client)
    await asyncio.wait_for(client.connected.wait(), timeout=1)
    await client._receive_events.put(RuntimeError("network dropped"))
    await asyncio.wait_for(client.reconnected.wait(), timeout=1)

    assert client.receive_errors == 1
    assert client.reconnects == 1
    assert client._auto_reconnect is True

    await runner._stop_client("default")
    await asyncio.sleep(0)
    assert client.receive_errors == 1
    assert client.reconnects == 1


def _run_import_probe(source: str) -> str:
    proc = subprocess.run(
        [sys.executable, "-c", source],
        check=True,
        capture_output=True,
        text=True,
    )
    return proc.stdout.strip()


def test_feishu_lazy_import_and_thread_import_clears_sdk_loop():
    out = _run_import_probe(
        "import asyncio\n"
        "import sys\n"
        "import tempfile\n"
        "from pathlib import Path\n"
        "import nanobot.channels.feishu\n"
        "assert 'lark_oapi' not in sys.modules\n"
        "from nanobot.bus.queue import MessageBus\n"
        "from nanobot.channels.feishu.runtime import FeishuChannel, _load_lark_runtime\n"
        "FeishuChannel({'enabled': True}, MessageBus())\n"
        "assert 'lark_oapi' not in sys.modules\n"
        "root = Path(tempfile.mkdtemp())\n"
        "pkg = root / 'lark_oapi'\n"
        "(pkg / 'ws').mkdir(parents=True)\n"
        "(pkg / 'core').mkdir(parents=True)\n"
        "(pkg / '__init__.py').write_text('class LogLevel:\\n    INFO = 20\\n')\n"
        "(pkg / 'ws' / '__init__.py').write_text('')\n"
        "(pkg / 'ws' / 'client.py').write_text('import asyncio\\nloop = asyncio.new_event_loop()\\n')\n"
        "(pkg / 'core' / '__init__.py').write_text('')\n"
        "(pkg / 'core' / 'const.py').write_text(\"FEISHU_DOMAIN = 'feishu'\\nLARK_DOMAIN = 'lark'\\n\")\n"
        "sys.path.insert(0, str(root))\n"
        "async def main():\n"
        "    await asyncio.to_thread(_load_lark_runtime)\n"
        "    import lark_oapi.ws.client as ws\n"
        "    print(getattr(ws, 'loop', 'sentinel') is None)\n"
        "asyncio.run(main())"
    )

    assert out == "True"


def test_lark_runtime_thread_import_is_serialized_for_multiple_instances():
    out = _run_import_probe(
        "import asyncio\n"
        "import sys\n"
        "import tempfile\n"
        "from pathlib import Path\n"
        "from nanobot.channels.feishu.runtime import _load_lark_runtime\n"
        "root = Path(tempfile.mkdtemp())\n"
        "pkg = root / 'lark_oapi'\n"
        "(pkg / 'ws').mkdir(parents=True)\n"
        "(pkg / 'core').mkdir(parents=True)\n"
        "(pkg / '__init__.py').write_text('class LogLevel:\\n    INFO = 20\\n')\n"
        "(pkg / 'ws' / '__init__.py').write_text('')\n"
        "(pkg / 'ws' / 'client.py').write_text(\n"
        "    'import time\\n'\n"
        "    'class ImportLoop:\\n'\n"
        "    '    closed = False\\n'\n"
        "    '    close_calls = 0\\n'\n"
        "    '    def is_running(self): return False\\n'\n"
        "    '    def is_closed(self): return self.closed\\n'\n"
        "    '    def close(self):\\n'\n"
        "    '        self.close_calls += 1\\n'\n"
        "    '        time.sleep(0.05)\\n'\n"
        "    '        if self.close_calls > 1: raise AttributeError(\"closed twice\")\\n'\n"
        "    '        self.closed = True\\n'\n"
        "    'loop = ImportLoop()\\n'\n"
        ")\n"
        "(pkg / 'core' / '__init__.py').write_text('')\n"
        "(pkg / 'core' / 'const.py').write_text(\"FEISHU_DOMAIN = 'feishu'\\nLARK_DOMAIN = 'lark'\\n\")\n"
        "sys.path.insert(0, str(root))\n"
        "async def main():\n"
        "    await asyncio.gather(*[asyncio.to_thread(_load_lark_runtime) for _ in range(8)])\n"
        "    import lark_oapi.ws.client as ws\n"
        "    print(ws.loop is None)\n"
        "asyncio.run(main())"
    )

    assert out == "True"
