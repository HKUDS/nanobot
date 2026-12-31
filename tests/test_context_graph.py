from pathlib import Path

import pytest
from agent.session_helpers import make_agent_loop

from nanobot.context_graph import graph_from_sources
from nanobot.context_sources import PromptSourcesEvent, capture_sources
from nanobot.file_references import source_receipt


def graph_from_observations(sources):
    return graph_from_sources([source_receipt(source.path, source.content, loaded=source.loaded) for source in sources])


def graph_from_build(build):
    with capture_sources() as sources:
        build()
    return graph_from_observations([*sources.sources, *(sources.system_sources or [])])


def test_source_receipt_markdown_links_tokens_cache_and_webui_boundary(tmp_path: Path, monkeypatch, cl100k_encoding):
    from collections import OrderedDict

    import nanobot.file_references as references
    from nanobot.webui.history import fact_from_record, record_from_fact
    from nanobot.webui.transcript import _client_projection_event

    c1 = tmp_path / "md_links"
    c1.mkdir()
    content = """[Guide](references/guide.md#setup)
[Other][ref]

[ref]: other.md

[Site](https://example.com)
[Anchor](#heading)
`[code](not-a-link.md)`
```
[example](also-not-a-link.md)
```
"""
    source = source_receipt(c1 / "SKILL.md", content)
    assert source["links"] == [str(c1 / "references" / "guide.md"), str(c1 / "other.md")]
    graph = graph_from_sources([source])
    assert [node["state"] for node in graph["nodes"]] == ["loaded", "discovered", "discovered"]

    with monkeypatch.context() as mp:
        token_text = "Hello world <|endoftext|>"
        mp.setattr(references, "get_token_encoding", lambda: cl100k_encoding)
        assert source_receipt(c1 / "source.txt", token_text)["tokens"] == len(cl100k_encoding.encode_ordinary(token_text))

    c2 = tmp_path / "budget"
    c2.mkdir()
    with monkeypatch.context() as mp:
        calls = []

        class Parser:
            def references(self, text):
                calls.append(text)
                yield text.strip() + ".md"

        mp.setattr(references, "_analysis_cache", OrderedDict())
        mp.setattr(references, "_analysis_bytes", 0)
        mp.setattr(references, "_ANALYSIS_SOURCE_BYTES", 120)
        mp.setitem(references.REFERENCE_PARSERS, ".budget", Parser())
        budget_source = c2 / "source.budget"
        first, second, third = (name.ljust(60) for name in ("first", "second", "third"))
        for body in (first, second, first, third, first):
            assert source_receipt(budget_source, body)["links"] == [str(c2 / (body.strip() + ".md"))]
        assert calls == [first, second, third]
        source_receipt(budget_source, second)
        assert calls == [first, second, third, second]

    g = graph_from_sources([source_receipt(c1 / "guide.md", "Read me")])
    event = {"event": "model_request", "request_id": "request", "run_id": "run",
             "sequence": 1, "phase": "completed", "context_graph": g}
    restored = record_from_fact(fact_from_record(event), "websocket:context-test")
    projected = _client_projection_event(restored, augment_user_media=None,
                                         augment_assistant_media=None, augment_assistant_text=None)
    assert projected["context_graph"] == g


def test_repeated_source_analysis_resolves_links_in_the_current_directory(tmp_path: Path):
    content = "[Guide](guide.md)"
    first = tmp_path / "first"
    second = tmp_path / "second"
    first.mkdir()
    second.mkdir()
    link = first / "guide.md"
    try:
        link.symlink_to(tmp_path / "original.md")
    except OSError as exc:
        if getattr(exc, "winerror", None) == 1314:
            pytest.skip("Windows symlink privilege is unavailable")
        raise
    assert source_receipt(first / "SKILL.md", content)["links"] == [str(tmp_path / "original.md")]
    assert source_receipt(second / "SKILL.md", content)["links"] == [str(second / "guide.md")]
    link.unlink()
    link.symlink_to(tmp_path / "replacement.md")
    assert source_receipt(first / "SKILL.md", content)["links"] == [str(tmp_path / "replacement.md")]
    assert source_receipt(first / "SKILL.md", "[New](new.md)")["links"] == [str(first / "new.md")]


def test_context_builder_system_defaults_and_explicit_skill_sources(tmp_path: Path):
    from nanobot.agent.context import ContextBuilder, TranscriptInput
    from nanobot.utils.helpers import load_bundled_template

    c1 = tmp_path / "system"
    c1.mkdir()
    (c1 / "SOUL.md").write_text("Be precise", encoding="utf-8")
    skill1 = c1 / "skills" / "example"
    skill1.mkdir(parents=True)
    (skill1 / "SKILL.md").write_text("---\nname: example\ndescription: Example\n---\n[Reference](ref.md)", encoding="utf-8")
    graph1 = graph_from_build(
        lambda: ContextBuilder(c1).build_transcript(TranscriptInput(history=[], current_message="Hello"))
    )
    by_path = {node["path"]: node for node in graph1["nodes"]}
    assert by_path[str(c1 / "SOUL.md")]["state"] == "loaded"
    assert by_path[str(skill1 / "SKILL.md")]["state"] == "discovered"
    assert str(skill1 / "ref.md") not in by_path

    c2 = tmp_path / "defaults"
    (c2 / "memory").mkdir(parents=True)
    for name in ("AGENTS.md", "USER.md", "memory/MEMORY.md"):
        (c2 / name).write_text(load_bundled_template(name), encoding="utf-8")
    nodes2 = graph_from_build(
        lambda: ContextBuilder(c2).build_transcript(TranscriptInput(history=[], current_message="Hello"))
    )["nodes"]
    for name in ("AGENTS.md", "USER.md", "MEMORY.md"):
        node = next(n for n in nodes2 if n["name"] == name)
        assert node["state"] == "discovered"
        assert node["tokens"] == 0

    c3 = tmp_path / "explicit_skill"
    skill3 = c3 / "skills" / "example"
    skill3.mkdir(parents=True)
    (skill3 / "SKILL.md").write_text("---\nname: example\ndescription: Example\n---\n[Guide](references/guide.md)", encoding="utf-8")
    builder3 = ContextBuilder(c3)
    block = builder3.skills.build_explicit_skill_runtime_context("$example")
    assert block is not None
    graph3 = graph_from_build(lambda: builder3.build_current_message("$example", runtime_context_blocks=[block]))
    nodes3 = {node["path"]: node for node in graph3["nodes"]}
    assert nodes3[str(skill3 / "SKILL.md")]["state"] == "loaded"
    assert nodes3[str(skill3 / "references/guide.md")]["state"] == "discovered"
    assert graph3["edges"] == [{"source": str(skill3 / "SKILL.md"), "target": str(skill3 / "references/guide.md")}]

    c4 = tmp_path / "image_skill"
    skill4 = c4 / "skills" / "example"
    skill4.mkdir(parents=True)
    (skill4 / "SKILL.md").write_text("---\nname: example\ndescription: Example\n---\n[Guide](guide.md)")
    image = c4 / "image.png"
    image.write_bytes(bytes.fromhex("89504e470d0a1a0a") + b"image")
    with capture_sources() as sources:
        current = ContextBuilder(c4).build_current_message("$example", media=[str(image)])
    assert isinstance(current["content"], list)
    graph4 = graph_from_observations(sources.sources)
    assert graph4["nodes"][0]["state"] == "loaded"
    assert graph4["edges"] == [{"source": str(skill4 / "SKILL.md"), "target": str(skill4 / "guide.md")}]


@pytest.mark.asyncio
async def test_async_context_observer_queued_skills_and_read_file_links(tmp_path: Path, monkeypatch):
    import asyncio
    from unittest.mock import AsyncMock, MagicMock

    from nanobot.agent.context import TranscriptInput
    from nanobot.agent.tools.context import RequestContext
    from nanobot.agent.tools.filesystem import ReadFileTool
    from nanobot.bus.events import InboundMessage
    from nanobot.bus.queue import MessageBus
    from nanobot.context_sources import PromptSource
    from nanobot.events import EventSink
    from nanobot.file_references import MarkdownReferences
    from nanobot.providers.base import LLMResponse
    from nanobot.webui.context_observer import ContextGraphObserver, read_source
    from nanobot.webui.context_source_hook import create_context_source_hook

    c1 = tmp_path / "observer"
    c1.mkdir()
    with monkeypatch.context() as mp:
        calls = []
        original = MarkdownReferences.references

        def references(self, content):
            calls.append(content)
            yield from original(self, content)

        mp.setattr(MarkdownReferences, "references", references)
        sources = tuple(PromptSource(c1 / f"{index}.md", f"{c1} source {index}\n[Guide](guide.md)\n" + "text " * 1600)
                        for index in range(20))
        observer = ContextGraphObserver(None)
        await observer.observe_prompt("chat", sources, {}, persistent=False)
        await observer.observe_prompt("chat", sources, {}, persistent=False)
        assert len(calls) == 20
        moved = tuple(PromptSource(c1 / "other" / source.path.name, source.content) for source in sources)
        await observer.observe_prompt("other-chat", moved, {}, persistent=False)
        assert len(calls) == 20
        graph = await observer.snapshot("other-chat", {}, persistent=False)
        assert str(c1 / "other" / "guide.md") in {node["path"] for node in graph["nodes"]}
        changed = (PromptSource(sources[0].path, f"{c1}\n[New](new.md)"), *sources[1:])
        await observer.observe_prompt("chat", changed, {}, persistent=False)
        assert len(calls) == 21
        graph = await observer.snapshot("chat", {}, persistent=False)
        assert str(c1 / "new.md") in {node["path"] for node in graph["nodes"]}

    c2 = tmp_path / "queued_skill"
    skill = c2 / "skills" / "example"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text("---\nname: example\ndescription: Example\n---\n[Guide](guide.md)", encoding="utf-8")
    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="Done", tool_calls=[], usage=None))
    loop = make_agent_loop(bus=MessageBus(), provider=provider, workspace=c2, model="test-model")
    loop.tools.get_definitions = MagicMock(return_value=[])
    session = await loop.sessions.state.get("websocket:skill-provenance")
    message = InboundMessage(channel="websocket", sender_id="user", chat_id="skill-provenance", content="$example")
    runtime = loop.llm_runtime()
    request = RequestContext(channel="websocket", chat_id="skill-provenance", session_key=session.key,
                             runtime=runtime, original_user_text="$example")
    blocks = await loop._resolve_runtime_context_for_request(request, loop.tools, include_memory=True)
    assert await loop._persist_user_message_early(message, session, runtime_context_blocks=blocks)
    expected_path = str(skill / "SKILL.md")
    events = []

    async def publish(event):
        events.append(event)

    pending = asyncio.Queue()
    await pending.put(message)
    await loop._run_agent_loop(TranscriptInput(history=[{"role": "user", "content": "Initial"}], current_message=None),
                               runtime=runtime, session=session, request_context=request, pending_queue=pending,
                               events=EventSink(publish), hook_factories=[create_context_source_hook])
    injected = [m for call in provider.chat_stream_with_retry.call_args_list
                for m in call.kwargs["messages"] if m.get("role") == "user" and "$example" in str(m.get("content"))]
    assert injected
    q_graph = graph_from_observations([source for event in events if isinstance(event, PromptSourcesEvent)
                                       for source in (*event.sources, *(event.system_sources or ()))])
    assert any(node["path"] == expected_path and node["state"] == "loaded" for node in q_graph["nodes"])
    assert {"source": expected_path, "target": str(skill / "guide.md")} in q_graph["edges"]
    await loop.aclose()

    c3 = tmp_path / "read_file"
    c3.mkdir()
    path = c3 / "guide.md"
    path.write_text("[Invalid](foo%00.md)\n[Guide](valid.md)", encoding="utf-8")
    result = await ReadFileTool(workspace=c3).execute(path=str(path))
    assert "[Invalid](foo%00.md)" in str(result)
    source = read_source({"name": "read_file", "phase": "end", "arguments": {"path": str(path)}, "result": result})
    assert source["links"] == [str(c3 / "valid.md")]


def test_build_user_content_with_no_media_returns_string(tmp_path: Path) -> None:
    from nanobot.agent.context import ContextBuilder

    builder = ContextBuilder(workspace=tmp_path, timezone="UTC")
    result = builder.build_user_content("hello", None)
    assert result == "hello"


def test_build_user_content_ignores_non_image_files(tmp_path: Path) -> None:
    from nanobot.agent.context import ContextBuilder

    builder = ContextBuilder(workspace=tmp_path, timezone="UTC")
    txt = tmp_path / "notes.txt"
    txt.write_text("some text", encoding="utf-8")
    result = builder.build_user_content("summarize", [str(txt)])
    assert result == "summarize"


def test_build_user_content_mixed_image_and_non_image(tmp_path: Path) -> None:
    from nanobot.agent.context import ContextBuilder

    builder = ContextBuilder(workspace=tmp_path, timezone="UTC")
    png = tmp_path / "chart.png"
    png.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 100)
    txt = tmp_path / "report.txt"
    txt.write_text("report text", encoding="utf-8")

    result = builder.build_user_content("analyze", [str(png), str(txt)])
    assert isinstance(result, list)
    source, image, caption = result
    assert source["type"] == "text" and source["text"] == f"[image: {png}]"
    assert image["type"] == "image_url"
    assert image["image_url"]["url"].startswith("data:image/png;base64,")
    assert caption == {"type": "text", "text": "analyze"}
