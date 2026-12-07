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


def test_file_reference_and_restricted_workspace_boundaries(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Metadata lookup resolves URL-encoded paths with line numbers without reading file contents.
    meta_dir = tmp_path / "meta"
    meta_dir.mkdir()
    source = meta_dir / "notes with space.bin"
    source.write_bytes(b"\0binary")
    scope = default_workspace_scope(meta_dir, restrict_to_workspace=True)
    with monkeypatch.context() as mp:
        mp.setattr("builtins.open", lambda *args, **kwargs: pytest.fail("read contents"))
        assert file_reference_payload("notes%20with%20space.bin:12", scope=scope) == {
            "path": str(source.resolve()),
            "relative_path": "notes with space.bin",
        }

    # Unrestricted reference outside the workspace reports relative_path=None.
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    outside = tmp_path / "elsewhere.txt"
    outside.write_text("example", encoding="utf-8")
    unrestricted = default_workspace_scope(workspace, restrict_to_workspace=False)
    assert file_reference_payload(str(outside), scope=unrestricted) == {
        "path": str(outside.resolve()),
        "relative_path": None,
    }

    # Restricted reference rejects parent-directory traversal with 403.
    restricted = default_workspace_scope(workspace, restrict_to_workspace=True)
    with pytest.raises(WebUIFilePreviewError) as traversal_err:
        file_reference_payload("../elsewhere.txt", scope=restricted)
    assert traversal_err.value.status == 403

    # Missing files and directories fail with 404.
    for target in ("missing.txt", "."):
        with pytest.raises(WebUIFilePreviewError) as missing_err:
            file_reference_payload(target, scope=restricted)
        assert missing_err.value.status == 404, f"target={target!r}"

    # Restricted preview allows files inside the configured media directory,
    # while still rejecting unrelated roots with 403.
    media = tmp_path / "media"
    media.mkdir()
    uploaded = media / "upload.txt"
    uploaded.write_text("uploaded", encoding="utf-8")
    other = tmp_path / "outside.txt"
    other.write_text("secret", encoding="utf-8")
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.file_preview.get_media_dir", lambda: media)
        payload = file_preview_payload(str(uploaded), scope=restricted)
        assert payload["content"] == "uploaded"
        assert Path(payload["path"]) == uploaded.resolve()

        with pytest.raises(WebUIFilePreviewError, match="outside the current workspace") as exc_info:
            file_preview_payload(str(other), scope=restricted)
        assert exc_info.value.status == 403


def test_symlink_escape_rejected_for_reference_and_raster_preview(
    tmp_path: Path, create_symlink,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    scope = default_workspace_scope(workspace, restrict_to_workspace=True)

    # Text symlink escaping workspace is rejected by file_reference_payload.
    outside_txt = tmp_path / "elsewhere.txt"
    outside_txt.write_text("example", encoding="utf-8")
    create_symlink(workspace / "linked.txt", outside_txt)
    with pytest.raises(WebUIFilePreviewError) as ref_err:
        file_reference_payload("linked.txt", scope=scope)
    assert ref_err.value.status == 403

    # Raster symlink escaping workspace is rejected by file_preview_payload.
    outside_png = tmp_path / "outside.png"
    outside_png.write_bytes(PNG)
    create_symlink(workspace / "linked.png", outside_png)
    with pytest.raises(WebUIFilePreviewError) as preview_err:
        file_preview_payload("linked.png", scope=scope)
    assert preview_err.value.status == 403


def test_raster_preview_signatures_and_size_limit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    raster_cases = (
        (PNG, "image/png"),
        (b"\xff\xd8\xff\xe0\0example", "image/jpeg"),
        (b"GIF89a\0example", "image/gif"),
        (b"RIFF\0\0\0\0WEBPexample", "image/webp"),
    )
    for idx, (data, mime) in enumerate(raster_cases):
        case_dir = tmp_path / f"raster_{idx}"
        case_dir.mkdir()
        (case_dir / "figure.bin").write_bytes(data)
        scope = default_workspace_scope(case_dir, restrict_to_workspace=True)
        assert file_preview_availability_payload("figure.bin", scope=scope) == {"available": True}
        result = file_preview_payload("figure.bin", scope=scope)
        assert result["kind"] == "image", f"mime={mime}"
        assert result["mime_type"] == mime
        assert base64.b64decode(result["data_url"].split(",", 1)[1]) == data
        assert result["size"] == len(data)

    # Oversized raster images are rejected with 413 without truncating.
    large_dir = tmp_path / "large"
    large_dir.mkdir()
    (large_dir / "large.png").write_bytes(PNG)
    scope = default_workspace_scope(large_dir, restrict_to_workspace=True)
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.file_preview.MAX_IMAGE_PREVIEW_BYTES", 32)
        for read in (file_preview_payload, file_preview_availability_payload):
            with pytest.raises(WebUIFilePreviewError) as error:
                read("large.png", scope=scope)
            assert error.value.status == 413


def test_text_active_content_truncation_and_binary_rejection(tmp_path: Path) -> None:
    # Active HTML/SVG/disguised files are returned as plain text source.
    active_dir = tmp_path / "active"
    active_dir.mkdir()
    active_scope = default_workspace_scope(active_dir, restrict_to_workspace=True)
    script = "<script>window.example = true</script>"
    for filename in ("page.html", "drawing.svg", "disguised.png"):
        (active_dir / filename).write_text(script, encoding="utf-8")
        result = file_preview_payload(filename, scope=active_scope)
        assert result["kind"] == "text", f"filename={filename}"
        assert result["content"] == script

    # Text truncation respects max_bytes and sets truncated=True.
    (active_dir / "notes.txt").write_text("abcdefghijklm", encoding="utf-8")
    truncated = file_preview_payload("notes.txt", scope=active_scope, max_bytes=5)
    assert truncated["content"] == "abcde"
    assert truncated["truncated"] is True

    # Binary and non-text signatures are rejected with 415 for both preview and availability.
    binary_cases = (
        ("spec.pdf", b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n"),
        ("disguised.txt", b"%PDF-1.7\nno nul bytes here\n"),
        ("proposal.docx", b"PK\x03\x04no nul bytes in prefix"),
        ("legacy.doc", b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"),
        ("program.exe", b"MZ\x90\x00\x03\x00\x00\x00"),
        ("binary.elf", b"\x7fELF\x02\x01\x01"),
        ("archive.gz", b"\x1f\x8b\x08"),
    )
    for idx, (name, content) in enumerate(binary_cases):
        case_dir = tmp_path / f"binary_{idx}"
        case_dir.mkdir()
        (case_dir / name).write_bytes(content)
        scope = default_workspace_scope(case_dir, restrict_to_workspace=True)

        with pytest.raises(WebUIFilePreviewError) as preview_err:
            file_preview_payload(name, scope=scope)
        assert preview_err.value.status == 415, f"name={name}"

        with pytest.raises(WebUIFilePreviewError) as probe_err:
            file_preview_availability_payload(name, scope=scope)
        assert probe_err.value.status == 415, f"name={name}"

    # UTF-8 text with ANSI escape sequences is accepted as text.
    log_dir = tmp_path / "log"
    log_dir.mkdir()
    log_content = "中文说明\t\r\n\x1b[32mPASS\x1b[0m\n"
    (log_dir / "run.log").write_bytes(log_content.encode("utf-8"))
    log_scope = default_workspace_scope(log_dir, restrict_to_workspace=True)
    assert file_preview_availability_payload("run.log", scope=log_scope) == {"available": True}
    assert file_preview_payload("run.log", scope=log_scope)["content"] == log_content
