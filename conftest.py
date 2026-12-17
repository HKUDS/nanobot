from __future__ import annotations

import os
import ssl
import sys
from collections.abc import Callable, Iterator
from pathlib import Path
from uuid import uuid4

import certifi
import pytest
import tiktoken
from loguru import logger


@pytest.fixture(scope="session")
def byte_encoding() -> tiktoken.Encoding:
    """Give budget tests a predictable one-token-per-byte encoding."""
    return tiktoken.Encoding(
        name="test-bytes",
        pat_str=r"(?s).",
        mergeable_ranks={bytes([value]): value for value in range(256)},
        special_tokens={"<|endoftext|>": 256},
    )


@pytest.fixture(scope="session")
def cl100k_encoding() -> tiktoken.Encoding:
    from nanobot.utils.token_encoding import _build_encoding

    return _build_encoding()


@pytest.fixture(autouse=True)
def _isolate_tokenizer(monkeypatch: pytest.MonkeyPatch, byte_encoding: tiktoken.Encoding) -> None:
    monkeypatch.setattr("nanobot.utils.token_encoding._encoding", byte_encoding)


@pytest.fixture(autouse=True)
def _isolate_tool_entry_points(monkeypatch: pytest.MonkeyPatch) -> None:
    """Only load external tool plugins explicitly provided by the test."""
    monkeypatch.setattr("nanobot.agent.tools.loader.entry_points", lambda **_kwargs: ())


@pytest.fixture(autouse=True)
def _isolate_nanobot_log_activation() -> Iterator[None]:
    """Keep CLI log settings from leaking into later tests in the same process."""
    logger.enable("nanobot")
    try:
        yield
    finally:
        logger.enable("nanobot")


@pytest.fixture(autouse=True)
def _isolate_runtime_stores(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch,
) -> Iterator[None]:
    """Isolate writable stores without making a directory for pure tests."""
    import nanobot.config.paths as config_paths
    import nanobot.llm_usage.service as llm_usage
    import nanobot.pairing.store as pairing_store
    import nanobot.session.location as session_location
    from nanobot.webui import sidebar_state, star_prompt, workspaces

    # Keep lazy per-test stores outside the test workspace.
    data_root = tmp_path_factory.getbasetemp() / "runtime-data" / uuid4().hex

    def data_dir() -> Path:
        data_root.mkdir(parents=True, exist_ok=True)
        return data_root

    def runtime_subdir(name: str) -> Path:
        path = data_root / name
        path.mkdir(parents=True, exist_ok=True)
        return path

    original_get_data_dir = config_paths.get_data_dir
    default_data_dir = config_paths.resolve_data_dir()

    def webui_dir() -> Path:
        if config_paths.get_data_dir is original_get_data_dir and config_paths.resolve_data_dir() == default_data_dir:
            return runtime_subdir("webui")
        return config_paths.get_webui_dir()

    monkeypatch.setattr("nanobot.config.paths.get_shared_skills_dir", lambda: data_root / ".agents" / "skills")
    monkeypatch.setattr(session_location, "get_runtime_subdir", runtime_subdir)
    monkeypatch.setattr("nanobot.utils.image_dimensions._index_path", lambda: data_root / "image-dimensions.sqlite3")
    monkeypatch.setattr("nanobot.session.image_attachments.get_data_dir", data_dir)
    monkeypatch.setattr(sidebar_state, "get_webui_dir", webui_dir)
    monkeypatch.setattr(workspaces, "get_webui_dir", webui_dir)
    monkeypatch.setattr(star_prompt, "get_webui_dir", lambda: runtime_subdir("webui"))
    monkeypatch.setattr(pairing_store, "_store_path", lambda: data_dir() / "pairing.json")
    monkeypatch.setattr(llm_usage, "get_data_dir", data_dir)
    stores: dict[Path, llm_usage.LLMUsageStore] = {}
    monkeypatch.setattr(llm_usage, "_STORES", stores)
    try:
        yield
    finally:
        for store in stores.values():
            store.close()


@pytest.fixture(scope="session", autouse=True)
def _use_windows_system_ca_for_default_http_clients() -> Iterator[None]:
    """Avoid reparsing certifi's CA bundle for every offline HTTP client.

    Loading certifi takes roughly 0.7 seconds per client on Windows. The test
    suite constructs hundreds of clients while mocking their I/O. System roots
    preserve certificate verification for accidental local requests; explicit
    ``cafile``, ``capath``, and ``cadata`` arguments still use the real loader.
    """
    if sys.platform != "win32":
        yield
        return

    original = ssl.create_default_context
    certifi_path = os.path.normcase(os.path.abspath(certifi.where()))

    def create_default_context(
        purpose: ssl.Purpose = ssl.Purpose.SERVER_AUTH,
        *,
        cafile: str | None = None,
        capath: str | None = None,
        cadata: str | bytes | None = None,
    ) -> ssl.SSLContext:
        requested_path = os.path.normcase(os.path.abspath(cafile)) if cafile else None
        if requested_path == certifi_path and capath is None and cadata is None:
            return original(purpose)
        return original(
            purpose,
            cafile=cafile,
            capath=capath,
            cadata=cadata,
        )

    ssl.create_default_context = create_default_context
    try:
        yield
    finally:
        ssl.create_default_context = original


@pytest.fixture(scope="session")
def create_integration_env(tmp_path_factory: pytest.TempPathFactory) -> Callable[[Path], Path]:
    """Seed each stdlib-created prefix from private, offline pip images."""
    import ensurepip
    import venv
    from importlib.resources import files

    from virtualenv import session_via_cli

    seed = tmp_path_factory.mktemp("integration-env-seed")
    wheels = seed / "wheels"
    wheels.mkdir()
    versions = {}
    # Keep the stdlib seed versions, including setuptools on Python 3.11,
    # rather than silently selecting virtualenv's newer bundled pip.
    for wheel in files("ensurepip").joinpath("_bundled").iterdir():
        if wheel.name.endswith(".whl"):
            name, version, _ = wheel.name.split("-", 2)
            versions[name] = version
            (wheels / wheel.name).write_bytes(wheel.read_bytes())
    assert versions["pip"] == ensurepip.version()

    env = {key: value for key, value in os.environ.items() if not key.startswith(("VIRTUALENV_", "PIP_"))}
    env.update({
        "VIRTUALENV_CONFIG_FILE": os.devnull,
        "VIRTUALENV_OVERRIDE_APP_DATA": str(seed / "app-data"),
        "PIP_CONFIG_FILE": os.devnull,
        "PIP_NO_INDEX": "1",
    })
    options = [
        "--python", sys.executable,
        "--creator", "venv",
        "--seeder", "app-data",
        "--no-download",
        "--no-periodic-update",
        "--pip", versions["pip"],
        "--setuptools", versions.get("setuptools", "none"),
        "--extra-search-dir", str(wheels),
    ]

    def create(environment: Path) -> Path:
        # Keep stdlib creation semantics; use virtualenv only for copied seed
        # packages and prefix-specific launchers, not its runtime import hooks.
        # Do not request creator --copies: Homebrew disallows copying its Python,
        # and this creator is never run. The app-data seeder copies by default.
        venv.EnvBuilder(with_pip=False).create(environment)
        with session_via_cli([str(environment), *options], setup_logging=False, env=env) as session:
            session.seeder.run(session.creator)
        return environment / ("Scripts/python.exe" if os.name == "nt" else "bin/python")

    return create


@pytest.fixture
def create_symlink():
    """Create real symlinks, skipping only Windows' missing-privilege error."""
    def create(link: Path, target: Path, *, target_is_directory: bool = False) -> None:
        try:
            link.symlink_to(target, target_is_directory=target_is_directory)
        except OSError as exc:
            if sys.platform == "win32" and getattr(exc, "winerror", None) == 1314:
                pytest.skip("Windows symlink creation requires Developer Mode or privilege")
            raise

    return create


class DisplayHistoryFixture:
    """Explicit offline setup plus snapshot reads for history projection tests."""

    def __init__(self, workspace: Path) -> None:
        from nanobot.session.manager import SessionManager

        self.sessions = SessionManager(workspace)
        # Keep one worker connection open for the duration of the fixture so
        # loops of synchronous appends do not trigger a full WAL checkpoint and
        # -wal/-shm unlink on every single write (especially slow on Windows NTFS).
        self._conn = self.sessions._store.worker_connection()

    def close(self) -> None:
        if getattr(self.sessions._store._local, "worker_connection", None) is self._conn:
            self.sessions._store._local.worker_connection = None
        self._conn.close()

    async def metadata(self, chat_id, metadata=None):
        from nanobot.session.display_history import HISTORY_GENERATION_METADATA_KEY

        session = await self.sessions.state.get_header(f"websocket:{chat_id}")
        return {**(metadata or {}), HISTORY_GENERATION_METADATA_KEY: session.generation}

    async def message(self, **kwargs):
        from nanobot.bus.events import OutboundMessage

        kwargs["metadata"] = await self.metadata(kwargs["chat_id"], kwargs.get("metadata"))
        return OutboundMessage(**kwargs)

    async def stream(self, channel, method, chat_id, *args, **kwargs):
        kwargs["metadata"] = await self.metadata(chat_id, kwargs.get("metadata"))
        await getattr(channel, method)(chat_id, *args, **kwargs)

    def append(self, key, record):
        from agent.session_helpers import append_transcript_object

        append_transcript_object(key, record, sessions=self.sessions)

    def _project(self, name, key, *args, **kwargs):
        from nanobot.webui import transcript

        return self.sessions._store.project_history(key, lambda snapshot: getattr(transcript, name)(
            key, *args, history=snapshot, **kwargs,
        ))

    def read(self, key):
        from nanobot.session.display_history import record_from_fact

        return self.sessions._store.project_history(
            key, lambda snapshot: [record_from_fact(fact, key) for fact in snapshot.all_facts()],
        )

    def build(self, key, **kwargs):
        return self._project("build_webui_thread_response", key, **kwargs)

    def trace(self, key, detail_ref):
        from nanobot.webui.transcript import build_webui_trace_detail_response

        return self.sessions._store.project_history(
            key, lambda snapshot: build_webui_trace_detail_response(detail_ref, history=snapshot),
        )

    def revision(self, key, **kwargs):
        from nanobot.webui.transcript import webui_transcript_revision

        return self.sessions._store.project_history(
            key, lambda snapshot: webui_transcript_revision(history=snapshot, **kwargs),
        )

    def prompts(self, key, **kwargs):
        return list(self.prompt_response(key, None, **kwargs)["prompts"])

    def prompt_response(self, key, previous_revision, **kwargs):
        return self._project("prompt_index_response", key, previous_revision, **kwargs)


@pytest.fixture
async def history(tmp_path: Path):
    fixture = DisplayHistoryFixture(tmp_path)
    try:
        yield fixture
    finally:
        if fixture.sessions._state is not None:
            await fixture.sessions.state.aclose()
        fixture.close()
