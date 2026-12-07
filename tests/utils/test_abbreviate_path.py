import os

from nanobot.utils.path import abbreviate_path


def test_abbreviate_filesystem_paths() -> None:
    # Short, exact-length, basename-only, and empty paths stay unchanged.
    for path, max_len, expected in [
        ("/a/b/c", 6, "/a/b/c"),
        ("file.py", None, "file.py"),
        ("", None, ""),
    ]:
        result = abbreviate_path(path) if max_len is None else abbreviate_path(path, max_len=max_len)
        assert result == expected, f"unexpected result for {path!r} (max_len={max_len})"

    # Home directory replacement (POSIX-style, short path, and OS-joined nested path).
    home = os.path.expanduser("~")
    home_project = abbreviate_path(f"{home}/project/file.py")
    assert home_project.startswith("~/")
    assert home_project.endswith("file.py")

    assert abbreviate_path(f"{home}/a.py") == "~/a.py"

    home_nested = abbreviate_path(os.path.join(home, ".nanobot", "workspace", "log.txt"))
    assert home_nested.startswith("~/")
    assert "log.txt" in home_nested

    # Long POSIX paths preserve basename, parent dir when space permits, and obey tight max_len.
    long_filename = abbreviate_path("/a/b/c/d/e/f/g/h/very_long_filename.py", max_len=30)
    assert long_filename.endswith("very_long_filename.py")
    assert "\u2026" in long_filename

    with_parent = abbreviate_path("/a/b/c/d/e/f/g/h/src/loop.py", max_len=30)
    assert "loop.py" in with_parent
    assert "src" in with_parent

    tight = abbreviate_path(
        "/a/b/c/d/e/f/g/h/i/j/k/l/m/n/o/p/q/r/s/t/u/v/w/x/y/z/file.py",
        max_len=20,
    )
    assert tight.endswith("file.py")
    assert len(tight) <= 20

    # Windows drive path keeps anchor/project context and filename.
    win_result = abbreviate_path("D:\\Documents\\GitHub\\nanobot\\src\\utils\\helpers.py", max_len=40)
    assert win_result.endswith("helpers.py")
    assert "nanobot" in win_result


def test_abbreviate_urls() -> None:
    # Short and domain-only URLs remain unchanged.
    for url in [
        "https://example.com/api",
        "https://example.com",
    ]:
        assert abbreviate_path(url) == url, f"short URL changed: {url!r}"

    # Long URLs preserve domain, filename/ellipsis, and consistent ellipsis separator under tight budgets.
    cases = [
        (
            "https://example.com/api/v2/long/path/resource.json",
            40,
            ("resource.json", "example.com"),
        ),
        (
            "https://example.com/api/v2/endpoint?key=value&other=123",
            40,
            ("example.com", "\u2026"),
        ),
        (
            "https://example.com/path/very_long_resource_name_file.json",
            35,
            ("example.com", "\u2026"),
        ),
        (
            "https://a.co/very/deep/path/with/lots/of/segments/and/a/long/basename.txt",
            20,
            ("a.co", "/\u2026/"),
        ),
    ]
    for url, max_len, expected_parts in cases:
        result = abbreviate_path(url, max_len=max_len)
        for part in expected_parts:
            assert part in result, f"expected {part!r} in {result!r} for {url!r}"
