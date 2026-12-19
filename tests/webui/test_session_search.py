import asyncio
import json
import threading
from unittest.mock import AsyncMock, Mock

import pytest
from agent.session_helpers import append_session_history
from aiohttp.test_utils import make_mocked_request

from nanobot.bus.queue import MessageBus
from nanobot.channels.websocket.runtime import WebSocketConfig
from nanobot.runtime_context import RUNTIME_CONTEXT_HISTORY_META
from nanobot.session.display_history import HistoryReader
from nanobot.session.manager import SessionManager
from nanobot.webui.channel_history import ChannelHistoryPage, build_channel_thread
from nanobot.webui.gateway_services import build_gateway_services
from nanobot.webui.history import fact_from_record
from nanobot.webui.metadata import WEBUI_PRESET_DRAFT_KEY
from nanobot.webui.session_identity import channel_session_chat_id
from nanobot.webui.session_search import MessageBodyIndex
from nanobot.webui.transcript import build_webui_thread_response
from nanobot.webui.transcript_replay import projection_event_id


@pytest.fixture
async def search_api(tmp_path, monkeypatch):
    monkeypatch.setattr('nanobot.config.paths.get_data_dir', lambda: tmp_path / 'data')
    workspace = tmp_path / 'workspace'
    manager = SessionManager(workspace)
    gateway = build_gateway_services(config=WebSocketConfig(), bus=MessageBus(), session_manager=manager,
                                     static_dist_path=None, workspace_path=workspace, default_restrict_to_workspace=True,
                                     runtime_model_name=None, runtime_surface='gateway', runtime_capabilities_overrides=None)
    token = gateway.tokens.issue_api_token(120)

    async def post(query, ids, *, auth=True, transport=None, **params):
        body = json.dumps({'query': query, 'chatIds': ids, **params}).encode()
        headers = {'Content-Type': 'application/json', 'Content-Length': str(len(body))}
        if auth:
            headers['Authorization'] = f'Bearer {token}'
        payload = AsyncMock()
        payload.readexactly.return_value = body
        transport = transport or Mock(is_closing=lambda: False)
        request = make_mocked_request('POST', '/api/session-search', headers=headers, payload=payload, transport=transport)
        response = await gateway.handle_body_request(request)
        return response.status, json.loads(response.body)

    try:
        yield manager, post
    finally:
        await manager.state.aclose()


@pytest.mark.parametrize('channel', [False, True])
async def test_current_chat_pages_visible_messages_without_changing_global_search(search_api, channel):
    manager, post = search_api
    key = 'telegram:room' if channel else 'websocket:room'
    chat = channel_session_chat_id(key) if channel else 'room'
    texts = [f'needle {i}' for i in range(135)]
    if channel:
        session = manager.get_or_create(key)
        for i, text in enumerate(texts):
            session.add_message('assistant' if i % 2 else 'user', text)
        manager.save(session)
    else:
        append_session_history(manager, key, [fact_from_record({
            'event': 'message' if i % 2 else 'user', 'text': text,
        }) for i, text in enumerate(texts)])
    append_session_history(manager, 'websocket:other', [fact_from_record({'event': 'user', 'text': 'needle foreign'})])
    latest, = (await post('needle', [chat]))[1]['matches']
    status, page = await post('NEEDLE', [chat], mode='messages')
    assert status == 200 and 1 < len(page['matches']) <= 100
    assert page['matches'][0]['messageId'] == latest['messageId']
    hits = list(page['matches'])
    cursor = page['messageCursor']
    for wrong in [dict(mode='messages', messageCursor='invalid'), dict(messageCursor=cursor), dict(channelCursor=cursor)]:
        assert (await post('needle', [chat], **wrong))[0] == 400
    assert (await post('needle', [chat, 'other'], mode='messages'))[0] == 400
    assert (await post('needle', ['other'], mode='messages', messageCursor=cursor))[0] == 400
    assert (await post('other', [chat], mode='messages', messageCursor=cursor))[0] == 400
    for _ in range(4):
        if 'messageCursor' not in page:
            break
        status, page = await post('needle', [chat], mode='messages', messageCursor=page['messageCursor'])
        assert status == 200
        hits.extend(page['matches'])
    assert 'messageCursor' not in page
    assert [hit['preview'] for hit in hits] == texts[::-1]
    assert len({hit['messageId'] for hit in hits}) == len(texts)
    assert all(hit['chatId'] == chat and hit['cursor'] and hit['generation'] for hit in hits)
    assert (await post('needle', [chat]))[1]['matches'] == [latest]


async def test_message_search_reuses_global_cache_and_does_not_mix_revisions(search_api, monkeypatch):
    manager, post = search_api
    key = 'websocket:current'
    append_session_history(manager, key, [fact_from_record(row) for row in [
        {'event': 'user', 'text': 'first target'}, {'event': 'message', 'text': 'reply target'},
        {'event': 'message', 'text': 'hidden target', 'kind': 'tool_hint'},
        {'event': 'user', 'text': 'latest question'},
    ]])
    monkeypatch.setattr('nanobot.webui.session_search._PAGE_ROWS', 1)
    monkeypatch.setattr('nanobot.webui.session_search._CHANNEL_SLICE_SECONDS', 0)
    assert (await post('target', ['current']))[1]['matches'][0]['preview'] == 'reply target'
    with monkeypatch.context() as patch:
        patch.setattr(HistoryReader, 'message_bodies', lambda *a: pytest.fail('reread a cached page'))
        hit = (await post('target', ['current'], mode='messages'))[1]
        assert [m['preview'] for m in hit['matches']] == ['reply target']
    await manager.state.append_history(key, [fact_from_record({'event': 'user', 'text': 'new target'})], expected_generation=None)
    assert (await post('target', ['current'], mode='messages', messageCursor=hit['messageCursor']))[0] == 400
    assert (await post('target', ['current'], mode='messages'))[1]['matches'][0]['preview'] == 'new target'


async def test_cold_visible_body_and_fragment_locator(search_api, monkeypatch):
    manager, post = search_api
    key = 'websocket:cold'
    rows = [
        {'event': 'user', 'text': 'Starting prompt', 'input_id': 'original'},
        *[{'event': 'message', 'kind': 'tool_hint', 'text': 'private trace'} for _ in range(80)],
        {'event': 'stream_end', 'text': 'Multilingual old 匹配 body.'}, {'event': 'turn_end'},
        {'event': 'user', 'text': 'new unrelated prompt'},
        {'event': 'message', 'text': 'private command', 'turn_id': 'webui-system:test'},
    ]
    append_session_history(manager, key, [fact_from_record(row) for row in rows])
    identify = Mock(wraps=projection_event_id)
    monkeypatch.setattr('nanobot.webui.session_search.projection_event_id', identify)
    assert (await post('private', ['cold'])) == (200, {'matches': []})
    identify.assert_not_called()
    monkeypatch.setattr('nanobot.webui.transcript._MAX_TRANSCRIPT_PAGE_RECORDS', 3)
    for query, excerpt in [('匹配', 'Multilingual old 匹配 body.'),
                           ('starting', 'Starting prompt')]:
        status, data = await post(query, ['cold'])
        assert status == 200
        match, = data['matches']
        assert match['chatId'] == 'cold' and match['preview'] == excerpt
        page = manager._store.project_history(key, lambda history: build_webui_thread_response(
            key, history=history, after=match['cursor'], limit=24))
        assert any(row['projection_id'] == match['messageId'] for row in page['events'])
        assert page['page']['history_generation'] == match['generation']


async def test_cold_channel_body_search_returns_only_visible_text_and_replay_locator(search_api, monkeypatch):
    manager, post = search_api
    key = 'telegram:-100123:topic:19'
    alias = channel_session_chat_id(key)
    session = manager.get_or_create(key)
    context = {'type': 'text', 'text': 'private runtime context'}
    session.add_message('user', [{'type': 'text', 'text': 'Opening prompt'}, context], input_id='user:open',
                        **{RUNTIME_CONTEXT_HISTORY_META: {'version': 1, 'blocks': [context]}})
    session.add_message('assistant', '<think>private reasoning</think>地点代号是 蓝鲸灯塔。\n[image: /private/image.png]')
    session.add_message('assistant', 'private tool call', tool_calls=[{'id': 'call-1'}])
    session.add_message('tool', 'private tool result', tool_call_id='call-1')
    session.add_message('user', 'private command', _command=True)
    session.add_message('assistant', 'private hidden', _hidden_history=True)
    session.add_message('assistant', '![Map](/private/map.png)')
    session.add_message('assistant', '![Chart](https://example.org/fig(1)/chart.png?key=private)')
    session.add_message('assistant', 'Example:\n```markdown\n![logo](docs-example.svg)\n```')
    session.add_message('user', 'Please fix ![logo](diagram-v2.svg)')
    session.add_message('user', 'Latest unrelated prompt')
    manager.save(session)
    append_session_history(manager, key, [fact_from_record({'event': 'message', 'text': 'private channel display fact'})])
    monkeypatch.setattr('nanobot.webui.session_search._PAGE_ROWS', 2)
    assert await post('private', [alias]) == (200, {'matches': []})
    for query, preview in [('蓝鲸灯塔', '地点代号是 蓝鲸灯塔。'), ('Opening', 'Opening prompt'),
                           ('diagram-v2.svg', 'Please fix ![logo](diagram-v2.svg)'),
                           ('docs-example.svg', 'Example: ```markdown ![logo](docs-example.svg) ```')]:
        status, data = await post(query, [alias])
        assert status == 200
        match, = data['matches']
        assert (match['chatId'], match['preview']) == (alias, preview)
        page = manager.project_session_messages(key, lambda header, messages: build_channel_thread(
            key, alias, header['generation'], messages,
            page=ChannelHistoryPage.from_query('1', None, match['cursor'], None), active_turn_id=None,
            running=False, media=Mock(assistant_text=lambda text: text),
        ))
        assert page['page']['history_generation'] == match['generation']
        event, = page['events']
        assert event['projection_id'] == match['messageId'] and query in event['text']


async def test_channel_scope_and_page_reads_are_bounded_before_and_after_caching(search_api, monkeypatch):
    manager, post = search_api
    key = 'feishu.work:group/topic:1'
    alias = channel_session_chat_id(key)
    for session_key, metadata in [(key, {}), ('telegram:other', {}), ('telegram:private', {'session_type': 'unknown'}),
                                  ('telegram:draft', {WEBUI_PRESET_DRAFT_KEY: True})]:
        session = manager.get_or_create(session_key)
        session.metadata.update(metadata)
        for i in range(50):
            session.add_message('assistant', f'needle {i}')
        manager.save(session)
    reads = []
    original = HistoryReader.canonical_messages

    def bounded(self, *, before, limit):
        assert self.key == key and before is None and limit == 2
        for row in original(self, before=before, limit=limit):
            reads.append(row[0])
            yield row

    monkeypatch.setattr('nanobot.webui.session_search._PAGE_ROWS', 2)
    monkeypatch.setattr(HistoryReader, 'canonical_messages', bounded)
    scope = [channel_session_chat_id('telegram:private'), alias, alias, channel_session_chat_id('telegram:draft')]
    assert (await post('needle', scope, auth=False))[0] == 401
    for invalid in ['channel.@@', alias + '=', 'channel.ZHJlYW06c2VjcmV0']:
        assert (await post('needle', [invalid]))[0] == 400
    assert not reads
    await manager.state.set_archived([key], True)
    first, = (await post('needle', scope))[1]['matches']
    assert first['chatId'] == alias and first['preview'] == 'needle 49'
    assert (await post('needle', scope))[1]['matches'] == [first]
    await manager.state.update_metadata(key, {WEBUI_PRESET_DRAFT_KEY: True})
    assert (await post('needle', scope))[1]['matches'] == []
    assert reads == [49, 48]


async def test_mixed_search_delivers_native_hits_before_reading_channel_history(search_api, monkeypatch):
    manager, post = search_api
    aliases = []
    for n in range(3):
        key = f'telegram:room-{n}'
        session = manager.get_or_create(key)
        session.add_message('user', f'channel target {n}')
        manager.save(session)
        aliases.append(channel_session_chat_id(key))
    append_session_history(manager, 'websocket:native', [fact_from_record({'event': 'user', 'text': 'native target'})])
    with monkeypatch.context() as mp:
        mp.setattr(HistoryReader, 'canonical_messages', lambda *a, **kw: pytest.fail('blocked on channel history'))
        status, data = await post('target', [aliases[0], 'native', *aliases[1:]])
    assert status == 200 and [m['chatId'] for m in data['matches']] == ['native']
    assert data['nextChannel'] == aliases[0]
    monkeypatch.setattr('nanobot.webui.session_search._CHANNEL_SLICE_SECONDS', 0)
    for i, alias in enumerate(aliases):
        status, data = await post('target', aliases[i:])
        assert status == 200 and [m['chatId'] for m in data['matches']] == [alias]
        assert data.get('nextChannel') == (aliases[i + 1] if i + 1 < len(aliases) else None)


async def test_channel_search_resumes_inside_a_chat_without_rereading_or_caching_partial_misses(search_api, monkeypatch):
    manager, post = search_api
    small, large = 'telegram:short', 'telegram:long'
    first, second = map(channel_session_chat_id, (small, large))
    for key in (small, large):
        session = manager.get_or_create(key)
        session.add_message('assistant', 'earliest needle')
        if key == large:
            for i in range(6):
                session.add_message('user', f'other {i}')
        manager.save(session)
    original = HistoryReader.canonical_messages
    reads = []

    def record(self, **kwargs):
        for row in original(self, **kwargs):
            if self.key == large:
                reads.append(row[0])
            yield row

    monkeypatch.setattr(HistoryReader, 'canonical_messages', record)
    monkeypatch.setattr('nanobot.webui.session_search._PAGE_ROWS', 2)
    monkeypatch.setattr('nanobot.webui.session_search._CACHE_BYTES', 1024)
    monkeypatch.setattr('nanobot.webui.session_search._CHANNEL_SLICE_SECONDS', 0)
    status, data = await post('needle', [second, first])
    assert status == 200 and data['matches'] == [] and data['nextChannel'] == second
    assert reads == [6, 5]
    cursor = data['channelCursor']
    assert (await post('needle', [first]))[1]['matches'][0]['chatId'] == first
    for _ in range(3):
        status, data = await post('needle', [second], channelCursor=cursor)
        assert status == 200
        if data['matches']:
            break
        assert data['channelCursor'] != cursor
        cursor = data['channelCursor']
    assert reads == list(range(6, -1, -1))
    hit, = data['matches']
    assert hit['preview'] == 'earliest needle' and hit['chatId'] == second
    assert 'nextChannel' not in data
    assert (await post('other 5', [second]))[1]['matches'][0]['preview'] == 'other 5'


async def test_channel_search_resume_rechecks_scope_and_snapshot(search_api, monkeypatch):
    manager, post = search_api
    key = 'telegram:resume'
    alias = channel_session_chat_id(key)
    writer = SessionManager(manager.workspace)
    session = writer.get_or_create(key)
    session.add_message('user', 'target')
    session.add_message('assistant', 'newer')
    writer.save(session)
    monkeypatch.setattr('nanobot.webui.session_search._PAGE_ROWS', 1)
    monkeypatch.setattr('nanobot.webui.session_search._CHANNEL_SLICE_SECONDS', 0)
    cursor = (await post('target', [alias]))[1]['channelCursor']
    for query, ids, value in [('target', [alias], 'invalid'), ('newer', [alias], cursor),
                              ('target', ['native'], cursor), ('target', [alias, 'native'], cursor)]:
        assert (await post(query, ids, channelCursor=value))[0] == 400
    session.add_message('assistant', 'new target')
    writer.save(session)
    assert (await post('target', [alias], channelCursor=cursor))[1]['matches'][0]['preview'] == 'new target'
    await manager.state.update_metadata(key, {WEBUI_PRESET_DRAFT_KEY: True})
    assert await post('target', [alias], channelCursor=cursor) == (200, {'matches': []})


async def test_channel_body_cache_tracks_canonical_edits_and_session_lifetime(search_api):
    manager, post = search_api
    key = 'telegram:mutable'
    alias = channel_session_chat_id(key)
    writer = SessionManager(manager.workspace)
    session = writer.get_or_create(key)
    session.add_message('assistant', 'original needle')
    writer.save(session)
    first, = (await post('needle', [alias]))[1]['matches']
    assert not (await post('second', [alias]))[1]['matches']
    session.add_message('assistant', 'second needle')
    writer.save(session)
    second, = (await post('second', [alias]))[1]['matches']
    assert second['preview'] == 'second needle' and second['generation'] == first['generation']
    session.messages[-1]['content'] = 'edited answer'
    writer.save(session)
    assert not (await post('second', [alias]))[1]['matches']
    assert (await post('needle', [alias]))[1]['matches'] == [first]
    await manager.state.reset(key)
    assert not (await post('needle', [alias]))[1]['matches']
    await manager.state.delete(key)
    session = writer.get_or_create(key)
    session.add_message('assistant', 'replacement needle')
    writer.save(session)
    replaced, = (await post('needle', [alias]))[1]['matches']
    assert replaced['generation'] != first['generation'] and replaced['messageId'] != first['messageId']
    assert replaced['preview'] == 'replacement needle'


async def test_recovered_turn_does_not_return_a_withdrawn_answer(search_api, monkeypatch):
    manager, post = search_api
    key = 'websocket:recovered'
    rows = [
        {'event': 'user', 'text': 'original visible needle'}, {'event': 'turn_end'},
        {'event': 'user', 'text': 'unique question'},
        {'event': 'stream_end', 'text': 'withdrawn needle'},
        {'event': 'turn_end', 'transcript_incomplete': True},
    ]
    messages = [{'role': 'user', 'content': 'unique question'},
                {'role': 'assistant', 'content': 'canonical replacement'}]
    session = manager.get_or_create(key)
    for message in messages:
        session.add_message(message['role'], message['content'])
    manager.save(session)
    for session_key in (key, 'websocket:display-only'):
        append_session_history(manager, session_key, [fact_from_record(row) for row in rows])
    monkeypatch.setattr('nanobot.webui.transcript._MAX_TRANSCRIPT_PAGE_RECORDS', 3)
    page = manager._store.project_history(key, lambda history: build_webui_thread_response(
        key, history=history, session_messages=messages, limit=24))
    assert [event['text'] for event in page['events'] if event['event'] == 'message'] == ['canonical replacement']
    match, = (await post('needle', ['recovered']))[1]['matches']
    assert match['preview'] == 'original visible needle'
    assert (await post('canonical replacement', ['recovered'])) == (200, {'matches': []})
    assert (await post('unique question', ['recovered']))[1]['matches'][0]['preview'] == 'unique question'

    # With no canonical history replay must retain the partial display answer.
    match, = (await post('needle', ['display-only']))[1]['matches']
    assert match['preview'] == 'withdrawn needle'


async def test_search_requires_auth_checks_catalog_scope_before_body_reads(search_api, monkeypatch):
    manager, post = search_api
    for key, metadata in [('websocket:shown', {}), ('websocket:other', {}), ('websocket:private', {'session_type': 'unknown'}),
                          ('websocket:draft', {WEBUI_PRESET_DRAFT_KEY: True}), ('slack:foreign', {})]:
        session = manager.get_or_create(key)
        session.metadata.update(metadata)
        session.add_message('assistant', 'not a persisted display body')
        manager.save(session)
        append_session_history(manager, key, [fact_from_record({'event': 'user', 'text': 'first needle'}),
                                     fact_from_record({'event': 'message', 'text': 'second needle'})])
    scope = ['private', 'slack:foreign', 'draft', 'missing', 'shown', 'shown']
    reads = []
    original = HistoryReader.message_bodies

    def record(self, *args):
        reads.append(self.key)
        return original(self, *args)

    monkeypatch.setattr(HistoryReader, 'message_bodies', record)
    assert (await post('needle', scope, auth=False))[0] == 401
    assert (await post('needle', ['shown'] * 4097))[0] == 400
    assert (await post('x' * 257, scope))[0] == 400
    assert (await post('', scope))[0] == 400
    assert (await post('needle', ['../foreign']))[0] == 400
    assert (await post('needle', []))[1] == {'matches': []}
    assert not reads
    match, = (await post('needle', scope))[1]['matches']
    assert (match['preview'], match['chatId']) == ('second needle', 'shown')
    assert (await post('persisted display', scope))[1] == {'matches': []}
    assert reads == ['websocket:shown']


async def test_search_order_result_bound_and_early_exit(search_api, monkeypatch):
    manager, post = search_api
    ids = [f'scope-{i}' for i in range(111)]
    for chat in reversed(ids):
        append_session_history(manager, 'websocket:' + chat, [fact_from_record({'event': 'user', 'text': 'x' * 800 + 'NEEDLE' + 'z' * 800})])
    original = HistoryReader.message_bodies

    def bounded(self, *args):
        assert self.key != 'websocket:scope-100', 'continued searching after result limit'
        yield from original(self, *args)

    monkeypatch.setattr(HistoryReader, 'message_bodies', bounded)
    status, data = await post('needle', ids)
    assert status == 200
    assert [match['chatId'] for match in data['matches']] == ids[:100]
    assert all('NEEDLE' in match['preview'] and len(match['preview']) <= 162 for match in data['matches'])
    phrase = 'NEEDLE' + 'z' * 194
    match, = (await post(phrase, ids[:1]))[1]['matches']
    assert phrase in match['preview']  # The dialog must be able to highlight the whole search term.


async def test_invalidate_on_append_reset_and_delete(search_api):
    manager, post = search_api
    key = 'websocket:history'
    fact = fact_from_record({'event': 'message', 'text': 'first version'})
    append_session_history(manager, key, [fact])
    first, = (await post('version', ['history']))[1]['matches']
    await manager.state.append_history(key, [fact_from_record({'event': 'message', 'text': 'second version'})], expected_generation=None)
    second, = (await post('version', ['history']))[1]['matches']
    assert second['preview'] == 'second version' and second['generation'] == first['generation']
    await manager.state.reset(key)
    assert (await post('version', ['history']))[1]['matches'] == []
    await manager.state.append_history(key, [fact_from_record({'event': 'message', 'text': 'replacement'})], expected_generation=None)
    replacement, = (await post('replacement', ['history']))[1]['matches']
    assert replacement['messageId'] == first['messageId'] and replacement['generation'] != first['generation']
    await manager.state.delete(key)
    assert (await post('replacement', ['history']))[1]['matches'] == []


@pytest.mark.parametrize('stop', ['cancel', 'disconnect', 'timeout'])
async def test_stop_worker_before_releasing_admission(search_api, monkeypatch, stop):
    manager, post = search_api
    append_session_history(manager, 'websocket:slow', [fact_from_record({'event': 'user', 'text': 'hello'})])
    started, drained = threading.Event(), threading.Event()
    transport = Mock()
    transport.is_closing.return_value = False

    def find(self, query, stopped, histories, *, resume, messages):
        started.set()
        assert stopped.wait(3), 'orphaned search worker'
        drained.set()
        return []

    monkeypatch.setattr(MessageBodyIndex, 'find', find)
    if stop == 'timeout':
        monkeypatch.setattr('nanobot.webui.session_search._SEARCH_SECONDS', .15)
    task = asyncio.create_task(post('hello', ['slow'], transport=transport))
    assert await asyncio.to_thread(started.wait, 2)
    if stop == 'cancel':
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    else:
        transport.is_closing.return_value = stop == 'disconnect'
        assert (await task)[0] == 503
    assert drained.is_set()


async def test_over_capacity_filters_reject_without_skipping_new_or_unicode_bodies(search_api, monkeypatch):
    manager, post = search_api
    ids = [f'filter-{i}' for i in range(8)]
    for chat in ids:
        append_session_history(manager, 'websocket:' + chat, [fact_from_record({'event': 'user', 'text': '旧匹配 İSTANBUL v1'})])
    monkeypatch.setattr('nanobot.webui.session_search._CACHE_BYTES', 2048)
    assert (await post('first miss', ids))[1]['matches'] == []
    assert (await post('second miss', ids))[1]['matches'] == []
    original = HistoryReader.message_bodies

    def no_decodes(*args):
        pytest.fail('A definite trigram miss must not read history bodies')

    with monkeypatch.context() as mp:
        mp.setattr(HistoryReader, 'message_bodies', no_decodes)
        assert (await post('xyz unseen query', ids))[1]['matches'] == []
    for query in ['旧匹配', 'i\u0307s', 'v1']:
        assert [hit['chatId'] for hit in (await post(query, ids))[1]['matches']] == ids
    assert HistoryReader.message_bodies is original
    await manager.state.append_history('websocket:' + ids[2], [fact_from_record({'event': 'user', 'text': 'xyz unseen query'})], expected_generation=None)
    assert [hit['chatId'] for hit in (await post('xyz unseen query', ids))[1]['matches']] == [ids[2]]


async def test_refining_search_does_not_reread_evicted_newer_pages(search_api, monkeypatch):
    manager, post = search_api
    ids = ['long']
    rows = [{'event': 'user', 'text': text} for text in
            ['目标完整', '目标旧', 'different at the top', 'latest']]
    append_session_history(manager, 'websocket:long', [fact_from_record(row) for row in rows])
    monkeypatch.setattr('nanobot.webui.session_search._PAGE_ROWS', 1)
    monkeypatch.setattr('nanobot.webui.session_search._CACHE_BYTES', 1024)
    assert (await post('目', ids))[1]['matches'][0]['preview'] == '目标旧'
    reads = []
    original = HistoryReader.message_bodies

    def record(self, before, limit):
        reads.append(before)
        return original(self, before, limit)

    monkeypatch.setattr(HistoryReader, 'message_bodies', record)
    assert (await post('目标完整', ids))[1]['matches'][0]['preview'] == '目标完整'
    assert len(reads) <= 2  # The two newer, unrelated pages need not be decoded again.
    assert not (await post('目标完整无', ids))[1]['matches']
    # The suffix-only scan above is not a complete trigram filter for this chat.
    assert (await post('different', ids))[1]['matches'][0]['preview'] == 'different at the top'
