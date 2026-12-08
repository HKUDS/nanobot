from pathlib import Path
from types import SimpleNamespace
from typing import Any, Literal, Optional, cast

from prompt_toolkit.application import create_app_session
from prompt_toolkit.input import create_pipe_input
from prompt_toolkit.output import DummyOutput
from pydantic import BaseModel, Field

from nanobot.cli import onboard as onboard_wizard
from nanobot.cli.onboard import (
    _BACK_PRESSED,
    _configure_pydantic_model,
    _format_value,
    _get_constraint_hint,
    _get_field_display_name,
    _get_field_type_info,
    _input_text,
    _validate_field_constraint,
    run_onboard,
)
from nanobot.config.loader import merge_missing_defaults
from nanobot.config.schema import AgentDefaults, ChannelsConfig, Config, ModelPresetConfig
from nanobot.utils.helpers import sync_workspace_templates


class TestMergeMissingDefaults:
    def test_merge_missing_defaults_contracts(self):
        # Adds missing top-level keys and preserves existing values.
        assert merge_missing_defaults({"a": 1}, {"a": 1, "b": 2, "c": 3}) == {"a": 1, "b": 2, "c": 3}
        assert merge_missing_defaults({"a": "custom_value"}, {"a": "default_value"}) == {
            "a": "custom_value"
        }

        # Merges nested dicts recursively without overwriting existing leaves.
        existing = {"level1": {"level2": {"existing": "kept"}}}
        defaults = {
            "level1": {
                "level2": {"existing": "replaced", "added": "new"},
                "level2b": "also_new",
            }
        }
        assert merge_missing_defaults(existing, defaults) == {
            "level1": {
                "level2": {"existing": "kept", "added": "new"},
                "level2b": "also_new",
            }
        }

        # Non-dict existing or defaults inputs return existing unchanged.
        for non_dict in ("string", [1, 2, 3], None, 42):
            assert merge_missing_defaults(non_dict, {"a": 1}) == non_dict
        for non_dict in ("string", None):
            assert merge_missing_defaults({"a": 1}, non_dict) == {"a": 1}

        # Handles empty dicts in all combinations.
        assert merge_missing_defaults({}, {"a": 1}) == {"a": 1}
        assert merge_missing_defaults({"a": 1}, {}) == {"a": 1}
        assert merge_missing_defaults({}, {}) == {}

        # Backfills missing channel config fields.
        existing_channel = {"enabled": False, "appId": "", "secret": ""}
        default_channel = {
            "enabled": False,
            "appId": "",
            "secret": "",
            "msgFormat": "plain",
            "allowFrom": [],
        }
        result = merge_missing_defaults(existing_channel, default_channel)
        assert result["msgFormat"] == "plain"
        assert result["allowFrom"] == []


class TestFieldMetadataAndFormatting:
    def test_get_field_type_info_contracts(self):
        class Inner(BaseModel):
            x: int

        class Model(BaseModel):
            text: str
            count: int
            enabled: bool
            ratio: float
            items: list[str]
            raw_list: list  # type: ignore[type-arg]
            data: dict  # type: ignore[type-arg]
            optional: str | None = None
            nested: Inner
            mode: Literal["standard", "persistent"] = "standard"

        expected = [
            ("text", "str", None),
            ("count", "int", None),
            ("enabled", "bool", None),
            ("ratio", "float", None),
            ("items", "list", str),
            ("raw_list", "str", None),
            ("data", "str", None),
            ("optional", "str", None),
            ("nested", "model", Inner),
            ("mode", "literal", ["standard", "persistent"]),
        ]
        for field_name, exp_type, exp_inner in expected:
            type_name, inner = _get_field_type_info(Model.model_fields[field_name])
            assert (type_name, inner) == (exp_type, exp_inner), field_name

        # None annotation falls back to str.
        assert _get_field_type_info(SimpleNamespace(annotation=None)) == ("str", None)

        # Real schema literal field.
        assert _get_field_type_info(AgentDefaults.model_fields["provider_retry_mode"]) == (
            "literal",
            ["standard", "persistent"],
        )

    def test_field_display_name_and_value_formatting(self):
        class Model(BaseModel):
            api_key: str = Field(description="API Key for authentication")

        assert _get_field_display_name("api_key", Model.model_fields["api_key"]) == (
            "API Key for authentication"
        )
        no_desc = SimpleNamespace(description=None)
        assert _get_field_display_name("user_name", no_desc) == "User Name"

        for field_name, suffix, prefix in (
            ("api_url", "Url", "Api"),
            ("file_path", "Path", "File"),
            ("user_id", "Id", "User"),
            ("api_key", "Key", "Api"),
            ("auth_token", "Token", "Auth"),
        ):
            name = _get_field_display_name(field_name, no_desc)
            assert suffix in name and prefix in name, (field_name, name)

        timeout_name = _get_field_display_name("timeout_s", no_desc)
        assert ("Seconds" in timeout_name or "seconds" in timeout_name)
        assert "(" not in timeout_name and ")" not in timeout_name

        delay_name = _get_field_display_name("delay_ms", no_desc)
        assert ("Ms" in delay_name or "ms" in delay_name)
        assert "(" not in delay_name and ")" not in delay_name

        # _format_value across unset, primitive, container, and boolean inputs.
        for unset in (None, "", {}, []):
            assert "not set" in _format_value(unset), repr(unset)
        assert "hello" in _format_value("hello")
        list_fmt = _format_value(["a", "b"])
        assert "a" in list_fmt or "b" in list_fmt
        dict_fmt = _format_value({"key": "value"})
        assert "key" in dict_fmt or "value" in dict_fmt
        assert "42" in _format_value(42)
        true_fmt = _format_value(True)
        assert "true" in true_fmt.lower() or "✓" in true_fmt
        false_fmt = _format_value(False)
        assert "false" in false_fmt.lower() or "✗" in false_fmt

    def test_is_str_or_none_annotations(self):
        from nanobot.cli.onboard import _is_str_or_none

        assert _is_str_or_none(str | None) is True
        assert _is_str_or_none(Optional[str]) is True
        assert _is_str_or_none(str) is False
        assert _is_str_or_none(int | None) is False


class TestSyncWorkspaceTemplatesAndCatalogInfo:
    def test_sync_workspace_templates_creation_and_preservation(self, tmp_path):
        # Fresh workspace: creates expected dirs/files, omits TOOLS.md and prompts/dream.md.
        fresh = tmp_path / "fresh_workspace"
        added = sync_workspace_templates(fresh, silent=True)
        assert isinstance(added, list)
        for path in added:
            assert not Path(path).is_absolute()
        assert "TOOLS.md" not in added
        assert not (fresh / "TOOLS.md").exists()
        assert (fresh / "memory").exists() or (fresh / "skills").exists()
        assert "prompts/README.md" in {path.replace("\\", "/") for path in added}
        assert (fresh / "prompts" / "README.md").exists()
        assert not (fresh / "prompts" / "dream.md").exists()

        # Existing AGENTS.md and TOOLS.md are preserved without overwriting.
        existing = tmp_path / "existing_workspace"
        existing.mkdir(parents=True)
        (existing / "AGENTS.md").write_text("existing content", encoding="utf-8")
        tools_path = existing / "TOOLS.md"
        tools_path.write_text("custom tool notes", encoding="utf-8")
        sync_workspace_templates(existing, silent=True)
        assert (existing / "AGENTS.md").read_text(encoding="utf-8") == "existing content"
        assert tools_path.read_text(encoding="utf-8") == "custom tool notes"

    def test_provider_and_channel_metadata(self, monkeypatch):
        from nanobot.cli.onboard import _get_provider_info, _get_provider_names

        names = _get_provider_names()
        assert isinstance(names, dict)
        assert len(names) > 0
        assert "openai" in names or "anthropic" in names
        assert "openai_codex" not in names
        assert "github_copilot" not in names

        info = _get_provider_info()
        assert isinstance(info, dict)
        for value in info.values():
            assert isinstance(value, tuple)
            assert len(value) == 4

        with monkeypatch.context() as mp:
            mp.setattr(
                onboard_wizard,
                "_get_channel_info",
                lambda: {
                    "first": ("First channel", Config),
                    "second": ("Second channel", Config),
                },
            )
            assert onboard_wizard._get_channel_names() == {
                "first": "First channel",
                "second": "Second channel",
            }


class _SimpleDraftModel(BaseModel):
    api_key: str = ""


class _NestedDraftModel(BaseModel):
    api_key: str = ""


class _OuterDraftModel(BaseModel):
    nested: _NestedDraftModel = Field(default_factory=_NestedDraftModel)


class TestConfigurePydanticModelDrafts:
    @staticmethod
    def _patch_prompt_helpers(mp, tokens, text_value="secret"):
        sequence = iter(tokens)

        def fake_select(_prompt, choices, default=None):
            token = next(sequence)
            if token == "first":
                return choices[0]
            if token == "done":
                return "[Done]"
            if token == "back":
                return _BACK_PRESSED
            return token

        mp.setattr(onboard_wizard, "_select_with_back", fake_select)
        mp.setattr(onboard_wizard, "_show_config_panel", lambda *_args, **_kwargs: None)
        mp.setattr(onboard_wizard, "_input_with_existing", lambda *_args, **_kwargs: text_value)

    def test_draft_commit_cancel_and_nested_edits(self, monkeypatch):
        for exit_action in ("back", "done"):
            with monkeypatch.context() as mp:
                model = _SimpleDraftModel()
                self._patch_prompt_helpers(mp, ["first", exit_action])
                result = _configure_pydantic_model(model, "Simple")
                assert result is not None, exit_action
                updated = cast(_SimpleDraftModel, result)
                assert updated.api_key == "secret", exit_action
                assert model.api_key == "", exit_action

        with monkeypatch.context() as mp:
            model = _SimpleDraftModel()
            self._patch_prompt_helpers(mp, ["first", None])
            assert _configure_pydantic_model(model, "Simple") is None
            assert model.api_key == ""

        for exit_action in ("back", "done"):
            with monkeypatch.context() as mp:
                outer = _OuterDraftModel()
                self._patch_prompt_helpers(mp, ["first", "first", exit_action, "done"])
                result = _configure_pydantic_model(outer, "Outer")
                assert result is not None, exit_action
                updated_outer = cast(_OuterDraftModel, result)
                assert updated_outer.nested.api_key == "secret", exit_action
                assert outer.nested.api_key == "", exit_action

    def test_empty_string_handling_for_optional_and_required_str(self, monkeypatch):
        class OptionalModel(BaseModel):
            api_key: str | None = None

        class RequiredModel(BaseModel):
            api_key: str = ""

        for model_cls, expected in ((OptionalModel, None), (RequiredModel, "")):
            model = model_cls(api_key="secret")
            call_count = {"select": 0}

            def fake_select(_prompt, choices, default=None, cc=call_count):
                cc["select"] += 1
                if cc["select"] == 1:
                    for c in choices:
                        if "Api Key" in c:
                            return c
                    return choices[0]
                return "[Done]"

            with monkeypatch.context() as mp:
                mp.setattr(onboard_wizard, "_select_with_back", fake_select)
                mp.setattr(onboard_wizard, "_show_config_panel", lambda *a, **kw: None)
                mp.setattr(onboard_wizard, "_input_with_existing", lambda *a, **kw: "")
                result = _configure_pydantic_model(model, "Test")

            assert result is not None
            assert result.api_key == expected


class TestConstraintsAndInputValidation:
    def test_validate_field_constraints_and_hints(self):
        class ConstrainedModel(BaseModel):
            unconstrained: str = "hello"
            ge_only: int = Field(default=3, ge=0)
            le_only: int = Field(default=3, le=10)
            le_float: float = Field(default=1.0, le=100.0)
            ge_le: int = Field(default=3, ge=0, le=10)
            gt_lt: float = Field(default=0.5, gt=0.0, lt=1.0)
            min_len: str = Field(default="x", min_length=1)
            max_len: str = Field(default="x", max_length=5)

        fields = ConstrainedModel.model_fields
        assert _validate_field_constraint("anything", fields["unconstrained"]) is None

        below_ge = _validate_field_constraint(-1, fields["ge_only"])
        assert below_ge is not None and "0" in below_ge
        assert _validate_field_constraint(0, fields["ge_only"]) is None

        above_le = _validate_field_constraint(11, fields["le_only"])
        assert above_le is not None and "10" in above_le
        assert _validate_field_constraint(10, fields["le_only"]) is None

        assert _validate_field_constraint(5, fields["ge_le"]) is None
        assert _validate_field_constraint(-1, fields["ge_le"]) is not None
        assert _validate_field_constraint(11, fields["ge_le"]) is not None

        assert _validate_field_constraint(0.5, fields["gt_lt"]) is None
        assert _validate_field_constraint(0.0, fields["gt_lt"]) is not None
        assert _validate_field_constraint(1.0, fields["gt_lt"]) is not None

        assert _validate_field_constraint("a", fields["min_len"]) is None
        assert _validate_field_constraint("", fields["min_len"]) is not None
        assert _validate_field_constraint("abc", fields["max_len"]) is None
        assert _validate_field_constraint("abcdef", fields["max_len"]) is not None

        real_retries = ChannelsConfig.model_fields["send_max_retries"]
        for valid in (0, 3, 10):
            assert _validate_field_constraint(valid, real_retries) is None
        for invalid in (-1, 11):
            assert _validate_field_constraint(invalid, real_retries) is not None

        # Constraint hints.
        assert _get_constraint_hint(fields["unconstrained"]) == ""
        for field_info, tokens in (
            (fields["ge_le"], ("0", "10")),
            (fields["ge_only"], ("0", ">=")),
            (fields["le_float"], ("100", "<=")),
            (real_retries, ("0", "10")),
        ):
            hint = _get_constraint_hint(field_info)
            for token in tokens:
                assert token in hint
            assert "(" not in hint and ")" not in hint

    def test_input_text_validation_and_special_returns(self, monkeypatch):
        class M(BaseModel):
            retries: int = Field(default=3, ge=0, le=10)

        field_info = M.model_fields["retries"]
        cases = [
            ("15", "Retries", 3, "int", field_info, None),
            ("5", "Retries", 3, "int", field_info, 5),
            ("42", "Count", 0, "int", None, 42),
            ("", "Name", "old", "str", None, ""),
            (None, "Name", "old", "str", None, None),
            (_BACK_PRESSED, "Name", "old", "str", None, _BACK_PRESSED),
        ]
        for answer, prompt, current, type_name, info, expected in cases:
            with monkeypatch.context() as mp:
                mp.setattr(
                    onboard_wizard,
                    "_get_questionary",
                    lambda ans=answer: SimpleNamespace(
                        text=lambda *a, **kw: SimpleNamespace(ask=lambda: ans)
                    ),
                )
                kwargs = {"field_info": info} if info is not None else {}
                result = _input_text(prompt, current, type_name, **kwargs)
            if expected is _BACK_PRESSED:
                assert result is _BACK_PRESSED
            else:
                assert result == expected, (answer, prompt)


class TestChannelCommonRegistration:
    def test_channel_common_section_registration_and_extras(self):
        from nanobot.cli.onboard import _SETTINGS_GETTER, _SETTINGS_SECTIONS, _SETTINGS_SETTER

        assert "Channel Common" in _SETTINGS_SECTIONS

        config = Config()
        assert _SETTINGS_GETTER["Channel Common"](config) is config.channels

        new_channels = config.channels.model_copy(deep=True)
        new_channels.send_tool_hints = True
        _SETTINGS_SETTER["Channel Common"](config, new_channels)
        assert config.channels.send_tool_hints is True

        config_extra = Config()
        config_extra.channels.feishu = {"enabled": True, "appId": "test123"}
        channels_copy = config_extra.channels.model_copy(deep=True)
        channels_copy.send_tool_hints = True
        config_extra.channels = channels_copy
        assert config_extra.channels.send_tool_hints is True
        assert config_extra.channels.feishu["appId"] == "test123"


class TestSelectWithBack:
    def test_select_with_back_navigation_and_long_menus(self):
        assert onboard_wizard._select_with_back("Choose", []) is None

        nav_cases = [
            (None, "\r", "one"),
            ("two", "\r", "two"),
            ("missing", "\r", "one"),
            ("one", "\x1b[A\r", "three"),
            ("three", "\x1b[B\r", "one"),
            (None, "\x1b", _BACK_PRESSED),
            (None, "\x1b[D", _BACK_PRESSED),
            (None, "\x03", None),
        ]
        with create_pipe_input() as pipe:
            with create_app_session(input=pipe, output=DummyOutput()):
                for default, keys, expected in nav_cases:
                    pipe.send_text(keys)
                    result = onboard_wizard._select_with_back("Choose", ["one", "two", "three"], default)
                    assert result == expected, (default, repr(keys))

                choices = [f"Provider {i}" for i in range(40)]
                for index in range(40):
                    pipe.send_text("\x1b[B" * index + "\r")
                    assert onboard_wizard._select_with_back("Provider", choices) == f"Provider {index}"

    def test_section_keyboard_exit_preserves_back_vs_cancel(self, monkeypatch):
        ask_prompt = onboard_wizard._ask_prompt
        for exit_key in ("\x1b", "\x1b[D", "\x03"):
            model = _SimpleDraftModel()
            answers = iter(["\r", "draft-key\r", exit_key])
            with create_pipe_input() as pipe:
                with create_app_session(input=pipe, output=DummyOutput()):
                    def ask_with_input(prompt, p=pipe, ans=answers):
                        p.send_text(next(ans))
                        return ask_prompt(prompt)

                    with monkeypatch.context() as mp:
                        mp.setattr(onboard_wizard, "_ask_prompt", ask_with_input)
                        updated = _configure_pydantic_model(model, "Draft")

            if exit_key == "\x03":
                assert updated is None
            else:
                assert updated is not None and updated.api_key == "draft-key"
            assert model.api_key == ""


class TestMainMenuAndQuickStart:
    def test_main_menu_choices_escape_timeout_and_exit_flows(self, monkeypatch):
        from nanobot.cli.onboard import _get_main_menu_choices

        # Save actions are hidden until dirty.
        clean_choices = _get_main_menu_choices(False)
        dirty_choices = _get_main_menu_choices(True)
        assert clean_choices == ["[Q] Quick Start", "[A] Advanced Settings", "[X] Exit"]
        assert "[S] Save and Exit" not in clean_choices
        assert "[V] View Configuration Summary" not in clean_choices
        assert "[S] Save and Exit" in dirty_choices
        assert "[X] Exit Without Saving" in dirty_choices

        # _ask_prompt shortens escape timeout.
        class FakePrompt:
            def __init__(self):
                self.application = SimpleNamespace(ttimeoutlen=0.5, timeoutlen=1.0)

            def ask(self):
                return "ok"

        prompt = FakePrompt()
        assert onboard_wizard._ask_prompt(prompt) == "ok"
        assert prompt.application.ttimeoutlen == onboard_wizard._PROMPT_ESCAPE_TIMEOUT_SECONDS
        assert prompt.application.timeoutlen == onboard_wizard._PROMPT_ESCAPE_TIMEOUT_SECONDS

        # Main menu interrupt can discard unsaved changes.
        with monkeypatch.context() as mp:
            initial_config = Config()
            responses = iter([
                "[A] Advanced Settings",
                "[A] Agent Settings",
                KeyboardInterrupt(),
                "[X] Exit Without Saving",
            ])

            def fake_select(*_args, **_kwargs):
                resp = next(responses)
                if isinstance(resp, BaseException):
                    raise resp
                return resp

            def fake_general(config, section):
                if section == "Agent Settings":
                    config.agents.defaults.model = "test/provider-model"

            mp.setattr(onboard_wizard, "_show_main_menu_header", lambda: None)
            mp.setattr(onboard_wizard, "_select_with_back", fake_select)
            mp.setattr(onboard_wizard, "_configure_general_settings", fake_general)
            result = run_onboard(initial_config=initial_config)
            assert result.should_save is False
            assert result.config.model_dump(by_alias=True) == initial_config.model_dump(by_alias=True)

        # Quick Start edit saves and exits.
        with monkeypatch.context() as mp:
            initial_config = Config()
            qs_responses = iter(["[Q] Quick Start"])

            def fake_quick_start(config):
                config.agents.defaults.bot_name = "quickbot"
                return True

            mp.setattr(onboard_wizard, "_show_main_menu_header", lambda: None)
            mp.setattr(onboard_wizard, "_select_with_back", lambda *a, **kw: next(qs_responses))
            mp.setattr(onboard_wizard, "_configure_quick_start", fake_quick_start)
            result = run_onboard(initial_config=initial_config)
            assert result.should_save is True
            assert result.config.agents.defaults.bot_name == "quickbot"

        # Returning from Advanced resets main menu default to None.
        with monkeypatch.context() as mp:
            initial_config = Config()
            back_responses = iter(["[A] Advanced Settings", "<- Back", "[X] Exit"])
            main_defaults: list[str | None] = []

            def track_default(prompt_text, _choices, default=None):
                if prompt_text == "What would you like to do?":
                    main_defaults.append(default)
                return next(back_responses)

            mp.setattr(onboard_wizard, "_show_main_menu_header", lambda: None)
            mp.setattr(onboard_wizard, "_show_section_header", lambda *a, **kw: None)
            mp.setattr(onboard_wizard, "_select_with_back", track_default)
            result = run_onboard(initial_config=initial_config)
            assert result.should_save is False
            assert main_defaults == [None, None]

        # Channel Common edit saves changes.
        with monkeypatch.context() as mp:
            initial_config = Config()
            cc_responses = iter([
                "[A] Advanced Settings",
                "[H] Channel Common",
                KeyboardInterrupt(),
                "[S] Save and Exit",
            ])

            def cc_select(*_args, **_kwargs):
                resp = next(cc_responses)
                if isinstance(resp, BaseException):
                    raise resp
                return resp

            def cc_general(config, section):
                if section == "Channel Common":
                    config.channels.send_tool_hints = True

            mp.setattr(onboard_wizard, "_show_main_menu_header", lambda: None)
            mp.setattr(onboard_wizard, "_select_with_back", cc_select)
            mp.setattr(onboard_wizard, "_configure_general_settings", cc_general)
            result = run_onboard(initial_config=initial_config)
            assert result.should_save is True
            assert result.config.channels.send_tool_hints is True

        # View summary calls pause once.
        with monkeypatch.context() as mp:
            initial_config = Config()
            pause_called = {"n": 0}
            view_responses = iter([
                "[A] Advanced Settings",
                "[V] View Configuration Summary",
                KeyboardInterrupt(),
                "[X] Exit",
            ])

            def view_select(*_args, **_kwargs):
                resp = next(view_responses)
                if isinstance(resp, BaseException):
                    raise resp
                return resp

            mp.setattr(onboard_wizard, "_show_main_menu_header", lambda: None)
            mp.setattr(onboard_wizard, "_select_with_back", view_select)
            mp.setattr(onboard_wizard, "_pause", lambda: pause_called.__setitem__("n", pause_called["n"] + 1))
            mp.setattr(onboard_wizard, "_print_summary_panel", lambda *a, **kw: None)
            mp.setattr(onboard_wizard, "_get_provider_names", lambda: {})
            mp.setattr(onboard_wizard, "_get_channel_names", lambda: {})
            result = run_onboard(initial_config=initial_config)
            assert result.should_save is False
            assert pause_called["n"] == 1

    def test_configure_login_channel_defaults_to_login(self, monkeypatch):
        from nanobot.channels.base import BaseChannel

        config = Config()
        calls: dict[str, Any] = {}

        class LoginConfig(BaseModel):
            enabled: bool = False

        class LoginChannel(BaseChannel):
            name = "loginchat"
            display_name = "Login Chat"

            async def login(self, force: bool = False) -> bool:
                calls["force"] = force
                return True

            async def start(self) -> None:
                pass

            async def stop(self) -> None:
                pass

            async def send(self, msg) -> None:
                pass

        def fail_configure(*_args, **_kwargs):
            raise AssertionError("Default action should run login, not open advanced fields")

        monkeypatch.setattr(onboard_wizard, "_get_channel_names", lambda: {"loginchat": "Login Chat"})
        monkeypatch.setattr(
            onboard_wizard,
            "_get_channel_config_class",
            lambda channel: LoginConfig if channel == "loginchat" else None,
        )
        monkeypatch.setattr(
            onboard_wizard,
            "_get_channel_class",
            lambda channel: LoginChannel if channel == "loginchat" else None,
        )
        monkeypatch.setattr(
            onboard_wizard,
            "_select_with_back",
            lambda *_args, **_kwargs: onboard_wizard._CHANNEL_LOGIN_CHOICE,
        )
        monkeypatch.setattr(onboard_wizard, "_configure_pydantic_model", fail_configure)

        onboard_wizard._configure_channel(config, "loginchat")

        loginchat = getattr(config.channels, "loginchat")
        assert loginchat["enabled"] is True
        assert calls == {"force": False}

    def test_quick_start_provider_choices_codex_flow_and_summaries(self, monkeypatch):
        from nanobot.providers.registry import PROVIDERS

        # Provider choices include all chat providers plus Codex & custom, excluding transcription/copilot.
        choices = onboard_wizard._get_quick_start_provider_choices()
        selected_provider_names = set(choices.values())
        expected_provider_names = set()
        seen_display_names: set[str] = set()
        for spec in PROVIDERS:
            if (
                spec.name == "custom"
                or spec.is_transcription_only
                or (
                    spec.is_oauth
                    and spec.name not in onboard_wizard._QUICK_START_OAUTH_PROVIDERS
                )
            ):
                continue
            if spec.display_name in seen_display_names:
                continue
            seen_display_names.add(spec.display_name)
            expected_provider_names.add(spec.name)
        expected_provider_names.add("custom")

        assert selected_provider_names == expected_provider_names
        assert "assemblyai" not in selected_provider_names
        assert choices["OpenAI Codex"] == "openai_codex"
        assert "github_copilot" not in selected_provider_names
        assert choices["OpenCode Zen"] == "opencode"
        assert choices[onboard_wizard._QUICK_START_CUSTOM_PROVIDER_CHOICE] == "custom"

        # OpenAI Codex uses OAuth and default model without asking for an API key.
        with monkeypatch.context() as mp:
            config = Config()
            oauth_calls: list[tuple[Config, str]] = []
            model_prompts: list[tuple[str, str, str]] = []
            mp.setattr(onboard_wizard, "_show_quick_start_progress", lambda *_args: None)
            mp.setattr(onboard_wizard, "_select_with_back", lambda *a, **kw: "OpenAI Codex")

            def fail_api_key(*_args, **_kwargs):
                raise AssertionError("OpenAI Codex Quick Start should not ask for an API key")

            def fake_model_input(prompt, current, provider, *, config):
                model_prompts.append((prompt, current, provider))
                return current

            mp.setattr(onboard_wizard, "_input_text", fail_api_key)
            mp.setattr(onboard_wizard, "_input_model_with_autocomplete", fake_model_input)
            mp.setattr(
                onboard_wizard,
                "_quick_start_oauth_login",
                lambda selected_config, provider: oauth_calls.append((selected_config, provider)) or True,
            )
            assert onboard_wizard._configure_quick_start_provider(config) is True
            assert oauth_calls == [(config, "openai_codex")]
            assert model_prompts == [("Model ID", "openai-codex/gpt-5.6-sol", "openai_codex")]
            assert config.providers.openai_codex.api_key is None
            assert config.model_presets["primary"].provider == "openai_codex"
            assert config.model_presets["primary"].model == "openai-codex/gpt-5.6-sol"

        # Login failure does not create a preset.
        with monkeypatch.context() as mp:
            config = Config()
            mp.setattr(onboard_wizard, "_show_quick_start_progress", lambda *_args: None)
            mp.setattr(onboard_wizard, "_select_with_back", lambda *a, **kw: "OpenAI Codex")
            mp.setattr(
                onboard_wizard,
                "_input_model_with_autocomplete",
                lambda *a, **kw: "openai-codex/gpt-5.6-sol",
            )
            mp.setattr(onboard_wizard, "_quick_start_oauth_login", lambda *args: False)
            assert onboard_wizard._configure_quick_start_provider(config) is False
            assert "primary" not in config.model_presets

        # Summary reports missing Codex OAuth and missing DeepSeek API key.
        for preset, oauth_auth, expected_status in (
            (
                ModelPresetConfig(model="openai-codex/gpt-5.6-sol", provider="openai_codex"),
                False,
                "OpenAI Codex OAuth login missing",
            ),
            (
                ModelPresetConfig(model="deepseek-v4-flash", provider="deepseek"),
                None,
                "DeepSeek API key missing",
            ),
        ):
            with monkeypatch.context() as mp:
                config = Config()
                config.model_presets["primary"] = preset
                captured: dict[str, list[tuple[str, str]]] = {}
                mp.setattr(onboard_wizard, "_show_quick_start_progress", lambda *_args: None)
                if oauth_auth is not None:
                    mp.setattr(
                        onboard_wizard,
                        "_quick_start_oauth_is_authenticated",
                        lambda *args, auth=oauth_auth: auth,
                    )
                mp.setattr(
                    onboard_wizard,
                    "_print_summary_panel",
                    lambda rows, _title, cap=captured: cap.setdefault("rows", rows),
                )
                onboard_wizard._show_quick_start_summary(config)
                rows = dict(captured["rows"])
                assert rows["Status"] == expected_status
                assert rows["WebSocket channel"] == "enabled"

    def test_quick_start_oauth_login_and_auth_check(self, monkeypatch):
        import oauth_cli_kit

        # 1. Reuses existing valid token with resolved proxy, preserving unresolved config placeholders.
        with monkeypatch.context() as mp:
            config = Config()
            config.providers.openai.api_key = "${UNRELATED_MISSING_KEY}"
            config.network.proxy = "${CODEX_PROXY}"
            config.providers.openai_codex.use_proxy = True
            token = SimpleNamespace(access="existing-token", account_id="account-123")
            token_proxies: list[str | None] = []
            login_calls: list[object] = []
            mp.setenv("CODEX_PROXY", "http://127.0.0.1:8080")
            mp.delenv("UNRELATED_MISSING_KEY", raising=False)
            mp.setattr(
                oauth_cli_kit,
                "get_token",
                lambda **kwargs: token_proxies.append(kwargs.get("proxy")) or token,
            )
            mp.setattr(
                oauth_cli_kit,
                "login_oauth_interactive",
                lambda **kwargs: login_calls.append(kwargs),
            )
            mp.setattr(onboard_wizard.console, "print", lambda *args, **kwargs: None)
            assert onboard_wizard._quick_start_oauth_login(config, "openai_codex") is True
            assert token_proxies == ["http://127.0.0.1:8080"]
            assert login_calls == []
            assert config.providers.openai.api_key == "${UNRELATED_MISSING_KEY}"
            assert config.network.proxy == "${CODEX_PROXY}"
            assert config.providers.openai_codex.use_proxy is True

        # 2. Reports incomplete installation when oauth-cli-kit is missing get_token.
        with monkeypatch.context() as mp:
            messages: list[str] = []
            mp.delattr(oauth_cli_kit, "get_token")
            mp.setattr(
                onboard_wizard.console,
                "print",
                lambda message, *args, **kwargs: messages.append(str(message)),
            )
            assert onboard_wizard._quick_start_oauth_login(Config(), "openai_codex") is False
            assert messages == [
                "[red]This nanobot installation is missing the required oauth-cli-kit package. "
                "Reinstall or upgrade nanobot-ai using the same installation method.[/red]"
            ]

        # 3. Bad cached token triggers interactive login with markup-safe printing and escaped account_id.
        with monkeypatch.context() as mp:
            config = Config()
            config.network.proxy = "http://127.0.0.1:8080"
            config.providers.openai_codex.use_proxy = True
            prompts: list[str] = []
            printed: list[tuple[tuple[object, ...], dict[str, object]]] = []

            class FakePrompt:
                def ask(self):
                    return "authorization-code"

            def fake_login(**kwargs):
                kwargs["print_fn"]("[bold]Open the browser[/bold]")
                prompts.append(kwargs["prompt_fn"]("Paste the authorization code"))
                assert kwargs["proxy"] == "http://127.0.0.1:8080"
                return SimpleNamespace(
                    access="fresh-token",
                    account_id="[red]account-123[/red]",
                )

            mp.setattr(
                oauth_cli_kit,
                "get_token",
                lambda **_kwargs: SimpleNamespace(account_id="missing-access"),
            )
            mp.setattr(oauth_cli_kit, "login_oauth_interactive", fake_login)
            mp.setattr(
                onboard_wizard,
                "_get_questionary",
                lambda: SimpleNamespace(text=lambda *_args, **_kwargs: FakePrompt()),
            )
            mp.setattr(
                onboard_wizard.console,
                "print",
                lambda *args, **kwargs: printed.append((args, kwargs)),
            )
            assert onboard_wizard._quick_start_oauth_login(config, "openai_codex") is True
            assert prompts == ["authorization-code"]
            assert any(
                args == ("[bold]Open the browser[/bold]",) and kwargs == {"markup": False}
                for args, kwargs in printed
            )
            assert any(r"\[red]account-123\[/red]" in str(args[0]) for args, _kwargs in printed)

        # 4. Auth check ignores unrelated missing env and rejects malformed token.
        with monkeypatch.context() as mp:
            config = Config()
            config.providers.anthropic.api_key = "${UNRELATED_MISSING_KEY}"
            mp.delenv("UNRELATED_MISSING_KEY", raising=False)
            mp.setattr(
                oauth_cli_kit,
                "get_token",
                lambda **kwargs: SimpleNamespace(access="existing-token"),
            )
            assert onboard_wizard._quick_start_oauth_is_authenticated(config, "openai_codex") is True

        with monkeypatch.context() as mp:
            mp.setattr(
                oauth_cli_kit,
                "get_token",
                lambda **_kwargs: SimpleNamespace(account_id="missing-access"),
            )
            assert onboard_wizard._quick_start_oauth_is_authenticated(Config(), "openai_codex") is False

    def test_quick_start_full_flow_back_and_rollback(self, monkeypatch):
        class FakePrompt:
            def __init__(self, response):
                self.response = response

            def ask(self):
                return self.response

        # 1. Full Quick Start flow skips advanced prompts, enables WebSocket, pauses to save.
        with monkeypatch.context() as mp:
            config = Config()
            pause_messages: list[str] = []

            def fail_websocket_config(*_args, **_kwargs):
                raise AssertionError("Quick Start should not open WebSocket settings")

            mp.setattr(onboard_wizard.console, "clear", lambda: None)
            mp.setattr(onboard_wizard, "_show_section_header", lambda *a, **kw: None)
            mp.setattr(onboard_wizard, "_select_with_back", lambda *a, **kw: "DeepSeek")
            mp.setattr(onboard_wizard, "_input_text", lambda *a, **kw: "sk-ds-test")
            mp.setattr(
                onboard_wizard,
                "_input_model_with_autocomplete",
                lambda *a, **kw: "deepseek-v4-flash",
            )
            mp.setattr(
                onboard_wizard,
                "questionary",
                SimpleNamespace(
                    confirm=lambda *a, **kw: FakePrompt(True),
                    password=lambda *a, **kw: FakePrompt("webui-secret"),
                ),
            )
            mp.setattr(onboard_wizard, "_configure_pydantic_model", fail_websocket_config)
            mp.setattr(onboard_wizard, "_print_summary_panel", lambda *a, **kw: None)
            mp.setattr(onboard_wizard, "_pause", lambda message="": pause_messages.append(message))

            assert onboard_wizard._configure_quick_start(config) is True
            assert pause_messages == ["Press Enter to save and exit..."]
            assert config.providers.deepseek.api_key == "sk-ds-test"
            assert config.providers.deepseek.api_base == "https://api.deepseek.com"
            assert config.agents.defaults.model_preset == "primary"
            assert config.model_presets["primary"].provider == "deepseek"
            assert config.model_presets["primary"].model == "deepseek-v4-flash"
            websocket = getattr(config.channels, "websocket")
            assert websocket["enabled"] is True
            assert websocket["websocketRequiresToken"] is True
            assert websocket["tokenIssueSecret"] == "webui-secret"

        # 2. Provider menu escape returns _BACK_PRESSED without mutating presets.
        with monkeypatch.context() as mp:
            config = Config()
            mp.setattr(onboard_wizard, "_show_quick_start_progress", lambda *_args: None)
            mp.setattr(onboard_wizard, "_select_with_back", lambda *a, **kw: _BACK_PRESSED)
            assert onboard_wizard._configure_quick_start_provider(config) is _BACK_PRESSED
            assert "primary" not in config.model_presets

        # 3. Provider back in _configure_quick_start skips WebSocket defaults and pause.
        with monkeypatch.context() as mp:
            config = Config()
            pause_messages = []

            def fail_ws_defaults(*_args, **_kwargs):
                raise AssertionError("Back navigation should not continue Quick Start")

            mp.setattr(onboard_wizard.console, "clear", lambda: None)
            mp.setattr(onboard_wizard, "_show_section_header", lambda *a, **kw: None)
            mp.setattr(onboard_wizard, "_configure_quick_start_provider", lambda *_args: _BACK_PRESSED)
            mp.setattr(onboard_wizard, "_enable_quick_start_websocket_defaults", fail_ws_defaults)
            mp.setattr(onboard_wizard, "_pause", lambda message="": pause_messages.append(message))
            assert onboard_wizard._configure_quick_start(config) is False
            assert pause_messages == []

        # 4. Declining WebSocket rolls back provider defaults.
        with monkeypatch.context() as mp:
            config = Config()
            original = config.model_dump(by_alias=True)
            mp.setattr(onboard_wizard.console, "clear", lambda: None)
            mp.setattr(onboard_wizard.console, "print", lambda *a, **kw: None)
            mp.setattr(onboard_wizard, "_show_section_header", lambda *a, **kw: None)
            mp.setattr(onboard_wizard, "_show_quick_start_progress", lambda *a, **kw: None)
            mp.setattr(onboard_wizard, "_select_with_back", lambda *a, **kw: "DeepSeek")
            mp.setattr(onboard_wizard, "_input_text", lambda *a, **kw: "sk-ds-test")
            mp.setattr(
                onboard_wizard,
                "_input_model_with_autocomplete",
                lambda *a, **kw: "deepseek-v4-flash",
            )
            mp.setattr(
                onboard_wizard,
                "questionary",
                SimpleNamespace(confirm=lambda *a, **kw: FakePrompt(False)),
            )
            mp.setattr(onboard_wizard, "_pause", lambda message="": None)
            assert onboard_wizard._configure_quick_start(config) is False
            assert config.model_dump(by_alias=True) == original
            assert getattr(config.channels, "websocket", None) is None

        # 5. API key escape returns to provider selection without writing the abandoned provider.
        with monkeypatch.context() as mp:
            config = Config()
            provider_answers = iter(["DeepSeek", "OpenAI"])
            api_key_answers = iter([_BACK_PRESSED, "sk-openai-test"])
            selected_providers: list[str] = []

            def fake_select(*_args, **_kwargs):
                selected = next(provider_answers)
                selected_providers.append(selected)
                return selected

            mp.setattr(onboard_wizard, "_show_quick_start_progress", lambda *_args: None)
            mp.setattr(onboard_wizard, "_select_with_back", fake_select)
            mp.setattr(onboard_wizard, "_input_text", lambda *a, **kw: next(api_key_answers))
            mp.setattr(
                onboard_wizard,
                "_input_model_with_autocomplete",
                lambda *a, **kw: "gpt-4o-mini",
            )
            assert onboard_wizard._configure_quick_start_provider(config) is True
            assert selected_providers == ["DeepSeek", "OpenAI"]
            assert config.providers.deepseek.api_key is None
            assert config.providers.openai.api_key == "sk-openai-test"
            assert config.model_presets["primary"].provider == "openai"

    def test_quick_start_provider_variants_and_plans(self, monkeypatch, capsys):
        # 1. Router providers ask for Model ID and apply default base URLs.
        for label, provider, api_base, model in (
            ("OpenRouter", "openrouter", "https://openrouter.ai/api/v1", "openai/gpt-4o-mini"),
            ("ShengSuanYun Router", "shengsuanyun", "https://router.shengsuanyun.com/api/v1", "deepseek/deepseek-v4-flash"),
        ):
            with monkeypatch.context() as mp:
                config = Config()
                model_prompts: list[tuple[str, str, str]] = []
                mp.setattr(onboard_wizard, "_show_quick_start_progress", lambda *_args: None)
                mp.setattr(onboard_wizard, "_select_with_back", lambda *a, lbl=label, **kw: lbl)
                mp.setattr(onboard_wizard, "_input_text", lambda *a, **kw: "test-key")

                def fake_model_input(prompt, current, prov, *, config, m=model, prompts=model_prompts):
                    prompts.append((prompt, current, prov))
                    return m

                mp.setattr(onboard_wizard, "_input_model_with_autocomplete", fake_model_input)
                assert onboard_wizard._configure_quick_start_provider(config) is True
                assert model_prompts == [("Model ID", "", provider)]
                assert getattr(config.providers, provider).api_key == "test-key"
                assert getattr(config.providers, provider).api_base == api_base
                assert config.model_presets["primary"].provider == provider
                assert config.model_presets["primary"].model == model

        # 2. Local provider (Ollama) skips API key prompt.
        with monkeypatch.context() as mp:
            config = Config()
            mp.setattr(onboard_wizard, "_show_quick_start_progress", lambda *_args: None)
            mp.setattr(onboard_wizard, "_select_with_back", lambda *a, **kw: "Ollama")

            def fail_text(*_args, **_kwargs):
                raise AssertionError("Ollama Quick Start should not require an API key")

            mp.setattr(onboard_wizard, "_input_text", fail_text)
            mp.setattr(onboard_wizard, "_input_model_with_autocomplete", lambda *a, **kw: "llama3.2")
            assert onboard_wizard._configure_quick_start_provider(config) is True
            assert config.providers.ollama.api_key is None
            assert config.providers.ollama.api_base == "http://localhost:11434/v1"
            assert config.model_presets["primary"].provider == "ollama"
            assert config.model_presets["primary"].model == "llama3.2"

        # 3. Does not overwrite legacy custom connection on ShengSuanYun.
        with monkeypatch.context() as mp:
            capsys.readouterr()
            config = Config.model_validate({"providers": {
                "shengsuanyun": {"apiBase": "https://private-proxy.test/v1"},
            }})
            original = config.model_dump()
            mp.setattr(onboard_wizard, "_show_quick_start_progress", lambda *_args: None)
            mp.setattr(onboard_wizard, "_select_with_back", lambda *a, **kw: "ShengSuanYun Router")
            assert onboard_wizard._configure_quick_start_provider(config) is False
            assert config.model_dump() == original
            assert "already names a custom connection" in capsys.readouterr().out

        # 4. OpenAI stores key and model without api_base.
        with monkeypatch.context() as mp:
            config = Config()
            mp.setattr(onboard_wizard, "_show_quick_start_progress", lambda *_args: None)
            mp.setattr(onboard_wizard, "_select_with_back", lambda *a, **kw: "OpenAI")
            mp.setattr(onboard_wizard, "_input_text", lambda *a, **kw: "sk-openai-test")
            mp.setattr(onboard_wizard, "_input_model_with_autocomplete", lambda *a, **kw: "gpt-4o-mini")
            assert onboard_wizard._configure_quick_start_provider(config) is True
            assert config.providers.openai.api_key == "sk-openai-test"
            assert config.providers.openai.api_base is None
            assert config.model_presets["primary"].provider == "openai"
            assert config.model_presets["primary"].model == "gpt-4o-mini"

        # 5. Plan-based providers set plan-specific base URLs.
        plan_cases = [
            (["Zhipu AI", "Coding Plan"], "zhipu", "zhipu-key", "https://open.bigmodel.cn/api/coding/paas/v4", "glm-4.6"),
            (["MiniMax", "Mainland China Token Plan"], "minimax", "minimax-key", "https://api.minimaxi.com/v1", "MiniMax-M2"),
            (["Step Fun", "Step Plan"], "stepfun", "stepfun-key", "https://api.stepfun.ai/step_plan/v1", "step-3.5-flash"),
            (["Xiaomi MIMO", "Token Plan"], "xiaomi_mimo", "mimo-key", "https://token-plan-sgp.xiaomimimo.com/v1", "mimo-v2.5-pro"),
        ]
        for select_seq, provider, key, api_base, model in plan_cases:
            with monkeypatch.context() as mp:
                config = Config()
                choices_iter = iter(select_seq)
                mp.setattr(onboard_wizard, "_show_quick_start_progress", lambda *_args: None)
                mp.setattr(onboard_wizard, "_select_with_back", lambda *a, it=choices_iter, **kw: next(it))
                mp.setattr(onboard_wizard, "_input_text", lambda *a, k=key, **kw: k)
                mp.setattr(onboard_wizard, "_input_model_with_autocomplete", lambda *a, m=model, **kw: m)
                assert onboard_wizard._configure_quick_start_provider(config) is True, provider
                assert getattr(config.providers, provider).api_key == key, provider
                assert getattr(config.providers, provider).api_base == api_base, provider
                assert config.model_presets["primary"].provider == provider, provider
                assert config.model_presets["primary"].model == model, provider

        # 6. Custom and no-default-base providers prompt for API key + base URL + model.
        custom_cases = [
            (onboard_wizard._QUICK_START_CUSTOM_PROVIDER_CHOICE, "custom", "sk-custom-test", "https://api.example.test/v1", "custom-model"),
            ("Azure OpenAI", "azure_openai", "azure-key", "https://azure.example.test/openai", "deployment-name"),
        ]
        for choice, provider, key, api_base, model in custom_cases:
            with monkeypatch.context() as mp:
                config = Config()
                text_answers = iter([key, api_base])
                mp.setattr(onboard_wizard, "_show_quick_start_progress", lambda *_args: None)
                mp.setattr(onboard_wizard, "_select_with_back", lambda *a, c=choice, **kw: c)
                mp.setattr(onboard_wizard, "_input_text", lambda *a, it=text_answers, **kw: next(it))
                mp.setattr(onboard_wizard, "_input_model_with_autocomplete", lambda *a, m=model, **kw: m)
                assert onboard_wizard._configure_quick_start_provider(config) is True, provider
                assert getattr(config.providers, provider).api_key == key, provider
                assert getattr(config.providers, provider).api_base == api_base, provider
                assert config.model_presets["primary"].provider == provider, provider
                assert config.model_presets["primary"].model == model, provider

    def test_quick_start_validation_and_websocket_step(self, monkeypatch):
        class FakePrompt:
            def __init__(self, response):
                self.response = response

            def ask(self):
                return self.response

        # 1. WebSocket step explains channel enablement and persists token secret.
        with monkeypatch.context() as mp:
            config = Config()
            messages: list[str] = []
            mp.setattr(onboard_wizard, "_show_quick_start_progress", lambda *_args: None)
            mp.setattr(
                onboard_wizard.console,
                "print",
                lambda message="", *a, **kw: messages.append(str(message)),
            )
            mp.setattr(
                onboard_wizard,
                "questionary",
                SimpleNamespace(
                    confirm=lambda *a, **kw: FakePrompt(True),
                    password=lambda *a, **kw: FakePrompt("webui-secret"),
                ),
            )
            assert onboard_wizard._enable_quick_start_websocket_defaults(config) is True
            assert any("WebSocket channel" in message for message in messages)
            assert any("http://127.0.0.1:8765" in message for message in messages)
            websocket = getattr(config.channels, "websocket")
            assert websocket["enabled"] is True
            assert websocket["websocketRequiresToken"] is True
            assert websocket["tokenIssueSecret"] == "webui-secret"

        # 2. WebSocket step can be declined or fails when password is empty.
        for confirm_val, password_val in ((False, None), (True, "")):
            with monkeypatch.context() as mp:
                config = Config()
                mp.setattr(onboard_wizard, "_show_quick_start_progress", lambda *_args: None)
                mp.setattr(onboard_wizard.console, "print", lambda *a, **kw: None)
                q_ns = (
                    SimpleNamespace(confirm=lambda *a, **kw: FakePrompt(confirm_val))
                    if password_val is None
                    else SimpleNamespace(
                        confirm=lambda *a, **kw: FakePrompt(confirm_val),
                        password=lambda *a, **kw: FakePrompt(password_val),
                    )
                )
                mp.setattr(onboard_wizard, "questionary", q_ns)
                assert onboard_wizard._enable_quick_start_websocket_defaults(config) is False
                assert getattr(config.channels, "websocket", None) is None

        # 3. Missing API key or missing model ID leaves provider and presets untouched.
        for api_key, model_id in (("", "deepseek-v4-flash"), ("sk-ds-test", "")):
            with monkeypatch.context() as mp:
                config = Config()
                mp.setattr(onboard_wizard, "_show_quick_start_progress", lambda *_args: None)
                mp.setattr(onboard_wizard, "_select_with_back", lambda *a, **kw: "DeepSeek")
                mp.setattr(onboard_wizard, "_input_text", lambda *a, k=api_key, **kw: k)
                mp.setattr(
                    onboard_wizard,
                    "_input_model_with_autocomplete",
                    lambda *a, m=model_id, **kw: m,
                )
                assert onboard_wizard._configure_quick_start_provider(config) is False
                assert config.providers.deepseek.api_key is None
                assert config.providers.deepseek.api_base is None
                assert config.providers.custom.api_key is None
                assert config.providers.custom.api_base is None
                assert "primary" not in config.model_presets


class TestModelPresetWizard:
    def test_preset_cache_add_delete_and_run_onboard(self, monkeypatch):
        from nanobot.cli.onboard import (
            _MODEL_PRESET_CACHE,
            _configure_model_presets,
            _sync_preset_cache,
        )

        class FakePrompt:
            def __init__(self, response):
                self.response = response

            def ask(self):
                if isinstance(self.response, BaseException):
                    raise self.response
                return self.response

        try:
            # 1. Sync preset cache.
            config = Config()
            config.model_presets["fast"] = ModelPresetConfig(model="gpt-4.1-mini")
            config.model_presets["power"] = ModelPresetConfig(model="gpt-4.1")
            _sync_preset_cache(config)
            assert _MODEL_PRESET_CACHE == {"fast", "power"}
            _MODEL_PRESET_CACHE.clear()

            # 2. Add model preset.
            with monkeypatch.context() as mp:
                add_cfg = Config()
                responses = iter(["[+] Add new preset", "my-preset", "<- Back"])
                mp.setattr(onboard_wizard, "_select_with_back", lambda *a, **kw: next(responses))
                mp.setattr(
                    onboard_wizard,
                    "questionary",
                    SimpleNamespace(text=lambda *a, **kw: FakePrompt(next(responses))),
                )
                mp.setattr(
                    onboard_wizard,
                    "_configure_pydantic_model",
                    lambda *_m, **_kw: ModelPresetConfig(model="gpt-test", temperature=0.5),
                )
                mp.setattr(onboard_wizard, "_show_section_header", lambda *a, **kw: None)
                mp.setattr(onboard_wizard, "console", SimpleNamespace(clear=lambda: None))
                _configure_model_presets(add_cfg)
                assert "my-preset" in add_cfg.model_presets
                assert add_cfg.model_presets["my-preset"].model == "gpt-test"
                assert add_cfg.model_presets["my-preset"].temperature == 0.5
            _MODEL_PRESET_CACHE.clear()

            # 3. Delete model preset.
            with monkeypatch.context() as mp:
                del_cfg = Config()
                del_cfg.model_presets["old - preset"] = ModelPresetConfig(model="x")
                _MODEL_PRESET_CACHE.update({"old - preset", "default"})
                del_responses = iter(["old - preset - x", "Delete", True, "<- Back"])
                mp.setattr(onboard_wizard, "_select_with_back", lambda *a, **kw: next(del_responses))
                mp.setattr(
                    onboard_wizard,
                    "questionary",
                    SimpleNamespace(
                        select=lambda *a, **kw: FakePrompt(next(del_responses)),
                        confirm=lambda *a, **kw: FakePrompt(next(del_responses)),
                    ),
                )
                mp.setattr(onboard_wizard, "_show_section_header", lambda *a, **kw: None)
                mp.setattr(onboard_wizard, "console", SimpleNamespace(clear=lambda: None))
                _configure_model_presets(del_cfg)
                assert "old - preset" not in del_cfg.model_presets
                assert "old - preset" not in _MODEL_PRESET_CACHE
            _MODEL_PRESET_CACHE.clear()

            # 4. Run onboard Model Presets edit saves mutated config.
            with monkeypatch.context() as mp:
                initial_config = Config()
                onboard_responses = iter([
                    "[A] Advanced Settings",
                    "[M] Model Presets",
                    KeyboardInterrupt(),
                    "[S] Save and Exit",
                ])

                def fake_select(*_args, **_kwargs):
                    resp = next(onboard_responses)
                    if isinstance(resp, BaseException):
                        raise resp
                    return resp

                preset_mutated = {"n": 0}

                def fake_configure_presets(cfg):
                    preset_mutated["n"] += 1
                    cfg.model_presets["test"] = ModelPresetConfig(model="gpt-test")

                mp.setattr(onboard_wizard, "_select_with_back", fake_select)
                mp.setattr(onboard_wizard, "_configure_model_presets", fake_configure_presets)
                mp.setattr(onboard_wizard, "_show_main_menu_header", lambda: None)
                mp.setattr(onboard_wizard, "_show_section_header", lambda *a, **kw: None)
                mp.setattr(onboard_wizard, "console", SimpleNamespace(clear=lambda: None))

                result = run_onboard(initial_config)
                assert result.should_save is True
                assert preset_mutated["n"] == 1
                assert "test" in result.config.model_presets
        finally:
            _MODEL_PRESET_CACHE.clear()

    def test_preset_and_fallback_field_handlers(self, monkeypatch):
        from nanobot.cli.onboard import (
            _CLEAR_CHOICE,
            _MODEL_PRESET_CACHE,
            _handle_fallback_models_field,
            _handle_model_preset_field,
        )

        class FakePrompt:
            def __init__(self, response):
                self.response = response

            def ask(self):
                if isinstance(self.response, BaseException):
                    raise self.response
                return self.response

        try:
            # Select preset.
            _MODEL_PRESET_CACHE.clear()
            _MODEL_PRESET_CACHE.update({"fast", "power", "default"})
            with monkeypatch.context() as mp:
                mp.setattr(onboard_wizard, "_select_with_back", lambda *a, **kw: "fast")
                defaults = AgentDefaults()
                _handle_model_preset_field(defaults, "model_preset", "Model Preset", None)
                assert defaults.model_preset == "fast"

            # Clear preset.
            _MODEL_PRESET_CACHE.clear()
            _MODEL_PRESET_CACHE.add("fast")
            with monkeypatch.context() as mp:
                mp.setattr(onboard_wizard, "_select_with_back", lambda *a, **kw: _CLEAR_CHOICE)
                defaults = AgentDefaults(model_preset="fast")
                _handle_model_preset_field(defaults, "model_preset", "Model Preset", "fast")
                assert defaults.model_preset is None

            # Fallback models add.
            _MODEL_PRESET_CACHE.clear()
            _MODEL_PRESET_CACHE.update({"fast", "default"})
            select_responses = iter(["fast"])
            questionary_responses = iter(["[+] Add preset", "[Done]"])
            with monkeypatch.context() as mp:
                mp.setattr(
                    onboard_wizard,
                    "questionary",
                    SimpleNamespace(
                        select=lambda *a, **kw: FakePrompt(next(questionary_responses)),
                        press_any_key_to_continue=lambda: FakePrompt(None),
                    ),
                )
                mp.setattr(onboard_wizard, "_select_with_back", lambda *a, **kw: next(select_responses))
                mp.setattr(
                    onboard_wizard,
                    "console",
                    SimpleNamespace(clear=lambda: None, print=lambda *a, **kw: None),
                )
                defaults = AgentDefaults()
                _handle_fallback_models_field(defaults, "fallback_models", "Fallback Models", [])
                assert defaults.fallback_models == ["fast"]
        finally:
            _MODEL_PRESET_CACHE.clear()

    def test_provider_field_handlers_and_dispatch(self, monkeypatch):
        from nanobot.agent.tools.web import WebSearchConfig
        from nanobot.cli.onboard import (
            _handle_provider_field,
            _handle_search_provider_field,
            _resolve_field_handler,
        )

        with monkeypatch.context() as mp:
            mp.setattr(onboard_wizard, "_select_with_back", lambda *a, **kw: "anthropic")
            defaults = AgentDefaults()
            _handle_provider_field(defaults, "provider", "Provider", "auto")
            assert defaults.provider == "anthropic"

        with monkeypatch.context() as mp:
            mp.setattr(onboard_wizard, "_select_with_back", lambda *a, **kw: "keenable")
            cfg = WebSearchConfig()
            _handle_search_provider_field(cfg, "provider", "Provider", "duckduckgo")
            assert cfg.provider == "keenable"

        assert _resolve_field_handler(WebSearchConfig(), "provider") is _handle_search_provider_field
        assert _resolve_field_handler(AgentDefaults(), "provider") is _handle_provider_field
