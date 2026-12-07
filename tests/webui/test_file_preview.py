import base64
from pathlib import Path

import pytest

from nanobot.security.workspace_access import default_workspace_scope
from nanobot.webui.file_preview import (
    WebUIFilePreviewError,
    file_preview_availability_payload,
    file_preview_payload,
    file_reference_payload,
)

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII="
)


def test_preview_keeps_hash_and_question_mark_in_the_path(tmp_path: Path) -> None:
    """A # or ? inside a path is part of the name, not a URL suffix."""
    folder = tmp_path / "C#"
    folder.mkdir()
    source = folder / "Program.cs"
    source.write_text("class Program {}\n", encoding="utf-8")
    marked = tmp_path / "notes#1.md"
    marked.write_text("marked\n", encoding="utf-8")
    question = tmp_path / "report?.txt"
    question.write_text("question\n", encoding="utf-8")
    scope = default_workspace_scope(tmp_path, restrict_to_workspace=True)

    preview = file_preview_payload("C#/Program.cs", scope=scope)
    assert preview["content"] == "class Program {}\n"
    assert file_preview_payload("notes#1.md", scope=scope)["content"] == "marked\n"
    assert file_preview_payload("report?.txt", scope=scope)["content"] == "question\n"
    referenced = file_reference_payload(source.as_uri(), scope=scope)
    assert Path(referenced["path"]) == source.resolve()
    assert referenced["relative_path"] == "C#/Program.cs"


def test_file_reference_metadata_does_not_read_contents(tmp_path, monkeypatch) -> None:
    source = tmp_path / "notes with space.bin"
    source.write_bytes(b"\0binary")
    scope = default_workspace_scope(tmp_path, restrict_to_workspace=True)
    monkeypatch.setattr("builtins.open", lambda *args, **kwargs: pytest.fail("read contents"))
    assert file_reference_payload("notes%20with%20space.bin:12", scope=scope) == {
        "path": str(source.resolve()), "relative_path": "notes with space.bin",
    }


def test_file_reference_outside_project_has_no_relative_path(tmp_path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    outside = tmp_path / "elsewhere.txt"
    outside.write_text("example")
    scope = default_workspace_scope(workspace, restrict_to_workspace=False)
    assert file_reference_payload(str(outside), scope=scope) == {
        "path": str(outside.resolve()), "relative_path": None,
    }


@pytest.mark.parametrize("target", ["../elsewhere.txt", "linked.txt"])
def test_file_reference_rejects_traversal_and_symlink_escape(
    tmp_path, target, create_symlink,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    outside = tmp_path / "elsewhere.txt"
    outside.write_text("example")
    if target == "linked.txt":
        create_symlink(workspace / "linked.txt", outside)
    scope = default_workspace_scope(workspace, restrict_to_workspace=True)
    with pytest.raises(WebUIFilePreviewError) as error:
        file_reference_payload(target, scope=scope)
    assert error.value.status == 403


@pytest.mark.parametrize("target", ["missing.txt", "."])
def test_file_reference_rejects_missing_files_and_directories(tmp_path, target) -> None:
    with pytest.raises(WebUIFilePreviewError) as error:
        file_reference_payload(target, scope=default_workspace_scope(tmp_path, True))
    assert error.value.status == 404


@pytest.mark.parametrize(("data", "mime"), [
    (PNG, "image/png"),
    (b"\xff\xd8\xff\xe0\0example", "image/jpeg"),
    (b"GIF89a\0example", "image/gif"),
    (b"RIFF\0\0\0\0WEBPexample", "image/webp"),
])
def test_raster_preview_uses_content_signature(tmp_path: Path, data: bytes, mime: str) -> None:
    image = tmp_path / "figure.bin"
    image.write_bytes(data)
    scope = default_workspace_scope(tmp_path, restrict_to_workspace=True)
    assert file_preview_availability_payload("figure.bin", scope=scope) == {"available": True}
    result = file_preview_payload("figure.bin", scope=scope)
    assert result["kind"] == "image"
    assert result["mime_type"] == mime
    assert base64.b64decode(result["data_url"].split(",", 1)[1]) == data
    assert result["size"] == len(data)


def test_large_raster_is_rejected_without_truncating(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr("nanobot.webui.file_preview.MAX_IMAGE_PREVIEW_BYTES", 32)
    (tmp_path / "large.png").write_bytes(PNG)
    scope = default_workspace_scope(tmp_path, restrict_to_workspace=True)
    for read in (file_preview_payload, file_preview_availability_payload):
        with pytest.raises(WebUIFilePreviewError) as error:
            read("large.png", scope=scope)
        assert error.value.status == 413


@pytest.mark.parametrize("filename", ["page.html", "drawing.svg", "disguised.png"])
def test_active_content_is_only_source(tmp_path: Path, filename: str) -> None:
    content = "<script>window.example = true</script>"
    (tmp_path / filename).write_text(content)
    result = file_preview_payload(
        filename, scope=default_workspace_scope(tmp_path, restrict_to_workspace=True),
    )
    assert result["kind"] == "text"
    assert result["content"] == content


def test_text_truncation_is_unchanged(tmp_path: Path) -> None:
    (tmp_path / "notes.txt").write_text("abcdefghijklm")
    result = file_preview_payload(
        "notes.txt", scope=default_workspace_scope(tmp_path, restrict_to_workspace=True), max_bytes=5,
    )
    assert result["content"] == "abcde"
    assert result["truncated"] is True


def test_raster_symlink_cannot_escape_workspace(tmp_path: Path, create_symlink) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    image = tmp_path / "outside.png"
    image.write_bytes(PNG)
    create_symlink(workspace / "linked.png", image)
    with pytest.raises(WebUIFilePreviewError) as error:
        file_preview_payload(
            "linked.png", scope=default_workspace_scope(workspace, restrict_to_workspace=True),
        )
    assert error.value.status == 403


def test_restricted_preview_allows_media_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    media = tmp_path / "media"
    media.mkdir()
    uploaded = media / "upload.txt"
    uploaded.write_text("uploaded", encoding="utf-8")
    monkeypatch.setattr("nanobot.webui.file_preview.get_media_dir", lambda: media)

    scope = default_workspace_scope(workspace, restrict_to_workspace=True)

    payload = file_preview_payload(str(uploaded), scope=scope)

    assert payload["content"] == "uploaded"
    assert Path(payload["path"]) == uploaded.resolve()


def test_restricted_preview_rejects_other_root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    media = tmp_path / "media"
    media.mkdir()
    outside = tmp_path / "outside.txt"
    outside.write_text("secret", encoding="utf-8")
    monkeypatch.setattr("nanobot.webui.file_preview.get_media_dir", lambda: media)

    scope = default_workspace_scope(workspace, restrict_to_workspace=True)

    with pytest.raises(WebUIFilePreviewError, match="outside the current workspace") as exc_info:
        file_preview_payload(str(outside), scope=scope)

    assert exc_info.value.status == 403


@pytest.mark.parametrize(
    ("name", "content"),
    [
        ("spec.pdf", b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n"),
        ("disguised.txt", b"%PDF-1.7\nno nul bytes here\n"),
        ("proposal.docx", b"PK\x03\x04no nul bytes in prefix"),
        ("legacy.doc", b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"),
        ("program.exe", b"MZ\x90\x00\x03\x00\x00\x00"),
        ("binary.elf", b"\x7fELF\x02\x01\x01"),
        ("archive.gz", b"\x1f\x8b\x08"),
    ],
)
def test_binary_and_non_text_content_is_rejected_by_signature(
    tmp_path: Path, name: str, content: bytes,
) -> None:
    target = tmp_path / name
    target.write_bytes(content)
    scope = default_workspace_scope(tmp_path, restrict_to_workspace=True)

    with pytest.raises(WebUIFilePreviewError) as preview_err:
        file_preview_payload(name, scope=scope)
    assert preview_err.value.status == 415

    with pytest.raises(WebUIFilePreviewError) as probe_err:
        file_preview_availability_payload(name, scope=scope)
    assert probe_err.value.status == 415


def test_utf8_and_ansi_log_text_is_not_mistaken_for_binary(tmp_path: Path) -> None:
    content = "中文说明\t\r\n\x1b[32mPASS\x1b[0m\n"
    (tmp_path / "run.log").write_bytes(content.encode("utf-8"))
    scope = default_workspace_scope(tmp_path, restrict_to_workspace=True)
    assert file_preview_availability_payload("run.log", scope=scope) == {"available": True}
    assert file_preview_payload("run.log", scope=scope)["content"] == content
