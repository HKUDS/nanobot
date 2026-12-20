from nanobot.providers.base import ToolCallRequest
from nanobot.utils.tool_hints import format_tool_hints


def _tc(name: str, args) -> ToolCallRequest:
    return ToolCallRequest(id="c1", name=name, arguments=args)


def _hint(calls, max_length=40):
    """Shortcut for format_tool_hints."""
    return format_tool_hints(calls, max_length=max_length)


class TestToolHintKnownTools:
    def test_rg_file_grep_and_web_hints(self):
        assert _hint([_tc("rg", {"args": ["-n", "hello world", "src"]})]) == 'rg -n "hello world" src'
        assert _hint([_tc("rg", {"args": [r"resolve\(", ""]})]) == 'rg resolve\\( ""'
        long_rg = _hint([_tc("rg", {"args": ["x" * 100]})])
        assert long_rg.endswith("…")
        assert len(long_rg) == 43

        assert _hint([_tc("read_file", {"path": "foo.txt"})]) == "read foo.txt"
        long_read = _hint([
            _tc("read_file", {"path": "/home/user/.local/share/uv/tools/nanobot/agent/loop.py"}),
        ])
        assert "loop.py" in long_read
        assert "read " in long_read

        assert _hint([
            _tc("write_file", {"path": "docs/api.md", "content": "# API Reference\n\nLong content..."}),
        ]) == "write docs/api.md"

        edit_res = _hint([_tc("edit", {"file_path": "src/main.py", "old_string": "x", "new_string": "y"})])
        assert "main.py" in edit_res
        assert "edit " in edit_res

        assert _hint([_tc("grep", {"pattern": "TODO|FIXME", "path": "src"})]) == 'grep "TODO|FIXME"'
        assert _hint([_tc("web_search", {"query": "Claude 4 vs GPT-4"})]) == 'search "Claude 4 vs GPT-4"'
        assert _hint([_tc("web_fetch", {"url": "https://example.com/page"})]) == "fetch https://example.com/page"
        assert _hint([_tc("list_dir", {"path": "/tmp"})]) == "ls /tmp"

    def test_exec_command_and_path_abbreviation_hints(self):
        assert _hint([_tc("exec", {"command": "npm install typescript"})]) == "$ npm install typescript"

        long_cmd = _hint([
            _tc("exec", {"command": "cd /very/long/path && cat file && echo done && sleep 1 && ls -la"}),
        ])
        assert long_cmd.startswith("$ ")
        assert len(long_cmd) <= 50

        win_res = _hint([_tc(
            "exec",
            {"command": "cd D:\\Documents\\GitHub\\nanobot\\.worktree\\tomain\\nanobot && git diff origin/main...pr-2706 --name-only 2>&1"},
        )])
        assert "\u2026/" in win_res
        assert "worktree" not in win_res

        linux_res = _hint([_tc("exec", {"command": "cd /home/user/projects/nanobot/.worktree/tomain && make build"})])
        assert "\u2026/" in linux_res
        assert "projects" not in linux_res

        home_res = _hint([_tc("exec", {"command": "cd ~/projects/nanobot/workspace && pytest tests/"})])
        assert "\u2026/" in home_res

        quoted_linux = _hint([_tc("exec", {"command": 'cd "/home/user/My Documents/project" && pytest tests/'})])
        assert "\u2026/" in quoted_linux
        assert '"/home/user/My Documents/project"' not in quoted_linux
        assert '"' in quoted_linux

        quoted_win = _hint([_tc("exec", {"command": 'cd "C:/Program Files/Git/project" && git status'})])
        assert "\u2026/" in quoted_win
        assert '"C:/Program Files/Git/project"' not in quoted_win
        assert '"' in quoted_win

        chained = _hint([_tc("exec", {"command": "cd D:\\Documents\\GitHub\\project && npm run build && npm test"})])
        assert "\u2026/" in chained
        assert "npm" in chained


class TestToolHintMCPAndFallback:
    def test_mcp_and_fallback_hints(self):
        mcp_std = _hint([_tc("mcp_4_5v_mcp__analyze_image", {"imageSource": "https://img.jpg", "prompt": "describe"})])
        assert "4_5v" in mcp_std
        assert "analyze_image" in mcp_std

        mcp_simple = _hint([_tc("mcp_github__create_issue", {"title": "Bug fix"})])
        assert "github" in mcp_simple
        assert "create_issue" in mcp_simple

        assert _hint([_tc("custom_tool", {"data": "hello world"})]) == 'custom_tool("hello world")'

        long_unknown = _hint([_tc("custom_tool", {"data": "a" * 60})])
        assert len(long_unknown) < 80
        assert "\u2026" in long_unknown

        assert _hint([_tc("custom_tool", {"count": 42})]) == "custom_tool"
        assert _hint([]) == ""


class TestToolHintFoldingAndMultipleCalls:
    def test_folding_multiple_calls_and_separated_repeats(self):
        folded = _hint([_tc("grep", {"pattern": "TODO"}), _tc("grep", {"pattern": "TODO"})])
        assert "\u00d7 2" in folded

        multi = _hint([_tc("grep", {"pattern": "TODO"}), _tc("read_file", {"path": "main.py"})])
        assert 'grep "TODO"' in multi
        assert "read main.py" in multi
        assert ", " in multi

        mixed = _hint([
            _tc("read_file", {"path": "a.py"}),
            _tc("read_file", {"path": "b.py"}),
            _tc("read_file", {"path": "c.py"}),
            _tc("grep", {"pattern": "x"}),
            _tc("grep", {"pattern": "y"}),
            _tc("read_file", {"path": "a.py"}),
        ])
        assert "\u00d7" not in mixed
        assert len(mixed.split(", ")) == 6


class TestToolHintEdgeAndMalformedCalls:
    def test_non_dict_args_and_malformed_names(self):
        assert _hint([_tc("read_file", [])]) == "read_file"
        assert _hint([_tc("read_file", None)]) == "read_file"
        assert _hint([_tc("custom_tool", [])]) == "custom_tool"
        assert _hint([_tc("custom_tool", None)]) == "custom_tool"

        assert _hint([_tc(None, None)]) == ""
        assert _hint([_tc("", {"path": "foo.txt"})]) == ""
        assert _hint([_tc(None, None), _tc("read_file", {"path": "foo.txt"})]) == "read foo.txt"


class TestToolHintMaxLength:
    def test_command_path_mcp_and_fallback_max_length(self):
        cmd = "cd /very/long/path/to/some/project && npm run build && npm test"
        short_cmd = _hint([_tc("exec", {"command": cmd})], max_length=40)
        long_cmd = _hint([_tc("exec", {"command": cmd})], max_length=120)
        assert len(short_cmd) <= 50
        assert "\u2026" in short_cmd
        assert len(long_cmd) > len(short_cmd)
        assert "npm test" in long_cmd

        long_val = "a" * 100
        fb_60 = _hint([_tc("custom_tool", {"data": long_val})], max_length=60)
        fb_40 = _hint([_tc("custom_tool", {"data": long_val})], max_length=40)
        assert "\u2026" in fb_60
        assert len(fb_60) > len(fb_40)

        long_url = "https://example.com/very/long/path/to/resource"
        mcp_80 = _hint([_tc("mcp_github__fetch", {"url": long_url})], max_length=80)
        mcp_40 = _hint([_tc("mcp_github__fetch", {"url": long_url})], max_length=40)
        assert len(mcp_80) >= len(mcp_40)

        for name, key, long_path in (
            ("read_file", "path", "/home/user/.local/share/uv/tools/nanobot/agent/loop.py"),
            ("edit", "file_path", "/home/user/projects/nanobot/src/agent/loop.py"),
            ("list_dir", "path", "/home/user/.local/share/uv/tools/nanobot/"),
        ):
            short = _hint([_tc(name, {key: long_path})], max_length=40)
            long = _hint([_tc(name, {key: long_path})], max_length=120)
            assert len(long) > len(short), name

    def test_plain_value_tools_max_length_boundaries(self):
        """Plain-value tools must truncate like the is_path/is_command branches."""
        for name, key in (
            ("grep", "pattern"),
            ("web_search", "query"),
            ("x_search", "query"),
            ("find_files", "query"),
        ):
            short = _hint([_tc(name, {key: "x" * 400})], max_length=40)
            long = _hint([_tc(name, {key: "x" * 400})], max_length=120)
            assert len(long) > len(short), name
            assert len(short) <= 40 + 12, name
            assert "\u2026" in short, name

        assert _hint([_tc("grep", {"pattern": "TODO|FIXME"})], max_length=40) == 'grep "TODO|FIXME"'

        exact_query = "a" * 40
        exact_res = _hint([_tc("web_search", {"query": exact_query})], max_length=40)
        assert exact_res == f'search "{exact_query}"'
        assert "\u2026" not in exact_res

        assert _hint([_tc("grep", {"pattern": "a" * 41})], max_length=40) == (
            'grep "' + "a" * 39 + "\u2026" + '"'
        )
