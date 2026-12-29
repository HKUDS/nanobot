from __future__ import annotations

import asyncio
import json
import re
import secrets
import threading
from collections import OrderedDict
from collections.abc import Iterator
from dataclasses import dataclass
from functools import partial
from time import monotonic
from typing import TYPE_CHECKING, NamedTuple, cast

from aiohttp import web

from nanobot.session.display_history import HistoryFact, HistoryKind, HistoryReader
from nanobot.session.state import SessionOperationQueueFullError
from nanobot.webui.channel_history import (
    channel_message_record,
    channel_replay_identity,
    external_session_title,
)
from nanobot.webui.http_utils import bearer_token, read_bounded_json_body, trusted_proxy_peer
from nanobot.webui.metadata import WEBUI_SYSTEM_COMMAND_TURN_PREFIX
from nanobot.webui.session_identity import (
    WEBUI_SESSION_STORAGE_PREFIX,
    channel_session_chat_id,
    channel_session_key,
    is_channel_chat_reference,
    is_valid_webui_chat_id,
    session_catalog_key_patterns,
    webui_chat_id,
    webui_session_key,
)
from nanobot.webui.session_list_index import is_listed_webui_session
from nanobot.webui.transcript import markdown_image_labels
from nanobot.webui.transcript_replay import (
    WEBUI_REPLAY_IDENTITY_KEY,
    encode_page_cursor,
    projection_event_id,
)

if TYPE_CHECKING:
    from nanobot.channels.websocket.runtime import WebSocketConfig
    from nanobot.session.manager import SessionManager
    from nanobot.webui.gateway_tokens import GatewayTokenStore

SESSION_SEARCH_PATH = '/api/session-search'
SEARCH_BODY_BYTES = 320 * 1024
_MAX_CHATS = 4096
_MAX_MATCHES = 100
_MAX_QUERY = 256
_SEARCH_SECONDS = 10
_CHANNEL_SLICE_SECONDS = 0.25
_PAGE_ROWS = 64
_PAGE_BYTES = 256 * 1024
_CACHE_BYTES = 32 * 1024 * 1024
_NEWEST = (2**63 - 1, 0)
_Position = tuple[int, int]
_Revision = tuple[str, int]
_PageKey = tuple[str, _Revision, _Position]

class _Checkpoint(NamedTuple):
    revision: _Revision
    before: _Position
    messages: bool = False

class _Body(NamedTuple):
    text: str
    folded: str
    position: _Position
    is_input: bool
    input_id: str | None
    created_at_ms: int

@dataclass(frozen=True, slots=True)
class _Page:
    bodies: list[_Body]
    before: _Position | None
    weight: int
_TRIGRAMS = re.compile(r'...', re.DOTALL)
_FILTER_BYTES = 4096
_MAX_FILTERS = 1024

class _TrigramBuilder:
    def __init__(self) -> None:
        self.grams: set[str] = set()
        self.characters = 0

    def add(self, page: _Page) -> bool:
        self.characters += sum(len(body.folded) + 1 for body in page.bodies)
        if self.characters > 1024 * 1024 or page.weight > 2 * _PAGE_BYTES:
            return False
        text = '\0'.join(body.folded for body in page.bodies)
        for offset in range(3):
            self.grams.update(_TRIGRAMS.findall(text, offset))
        return len(self.grams) <= 8192

    def finish(self) -> bytes:
        bits = bytearray(_FILTER_BYTES)
        for gram in self.grams:
            bit = hash(gram) % (8 * _FILTER_BYTES)
            bits[bit // 8] |= 1 << (bit % 8)
        return bytes(bits)

class MessageBodyIndex:
    def __init__(self) -> None:
        self.pages: OrderedDict[_PageKey, _Page] = OrderedDict()
        self.filters: OrderedDict[tuple[str, _Revision], bytes] = OrderedDict()
        self.starts: OrderedDict[str, tuple[_Revision, str, _Position | None]] = OrderedDict()
        self._checkpoints: OrderedDict[tuple[str, str, str], _Checkpoint] = OrderedDict()
        self.under_pressure = False
        self.weight = 0
        self.lock = threading.Lock()

    def checkpoint(self, key: str, query: str, token: str) -> _Checkpoint:
        with self.lock:
            if (checkpoint := self._checkpoints.get((key, query, token))) is None:
                raise ValueError('invalid search cursor')
            return checkpoint

    def find(self, query: str, stopped: threading.Event, histories: Iterator[HistoryReader], *,
             resume: _Checkpoint | None = None, messages: bool = False) -> dict[str, object]:
        matches: list[dict[str, object]] = []
        slice_end = monotonic() + _CHANNEL_SLICE_SECONDS if messages else None
        bits = {hash(query[i:i + 3]) % (8 * _FILTER_BYTES) for i in range(len(query) - 2)}
        for history in histories:
            chat_id = webui_chat_id(history.key)
            if channel := (chat_id is None):
                chat_id = channel_session_chat_id(history.key)
                if chat_id is not None and not messages:
                    if slice_end is None:
                        slice_end = monotonic() + _CHANNEL_SLICE_SECONDS
                    elif monotonic() >= slice_end:
                        return {'matches': matches, 'nextChannel': chat_id}
                revision = history.session_version
            else:
                revision = history.revision
            if chat_id is None or revision is None:
                continue
            filter_key = history.key, revision
            with self.lock:
                if (bloom := self.filters.get(filter_key)) is not None:
                    self.filters.move_to_end(filter_key)
                start = self.starts.get(history.key)
                before = start[2] if start and start[0] == revision and start[1] in query else _NEWEST
                if resume is not None and resume.revision == revision:
                    before = resume.before
                elif resume is not None and messages:
                    raise ValueError('history changed during search')
                build = self.under_pressure and bloom is None and before == _NEWEST
            if before is None or (bloom is not None and any(not (bloom[bit // 8] & (1 << (bit % 8))) for bit in bits)):
                continue
            builder = _TrigramBuilder() if build else None
            skipped_turn: int | None = None
            first_raw_match: _Position | None = None
            while before is not None:
                if stopped.is_set():
                    raise TimeoutError
                page_key = history.key, revision, before
                with self.lock:
                    if (cached_page := self.pages.get(page_key)) is not None:
                        self.pages.move_to_end(page_key)
                if cached_page is None:
                    bodies: list[_Body] = []
                    weight = 512
                    if is_channel_chat_reference(chat_id):
                        rows: Iterator[tuple[int, int, _Body | HistoryFact | None]] = ((idx, pos, (_Body(rendered,
                            rendered.lower(), (idx, 0), is_in, row.get('input_id'), row.get('created_at_ms',
                            0)) if (row := channel_message_record(history.key, chat_id, revision[0], idx,
                            msg)) and (txt := row['text']) and not (row.get('turn_id') or '').startswith(WEBUI_SYSTEM_COMMAND_TURN_PREFIX) and (rendered := txt if (is_in := row['event'] == 'user') else markdown_image_labels(txt)) is not None else None)) for idx,
                            pos, msg in history.canonical_messages(before=None if before == _NEWEST else before,
                            limit=_PAGE_ROWS))
                    else:
                        rows = history.message_bodies(before, _PAGE_ROWS)
                    next_before: _Position | None = None
                    for count, (turn, pos, rec) in enumerate(rows, 1):
                        if stopped.is_set():
                            raise TimeoutError
                        cur_pos = turn, pos
                        if isinstance(rec, HistoryFact):
                            txt = rec.content.get('text')
                            if isinstance(txt, str) and txt and not (rec.turn_id or '').startswith(WEBUI_SYSTEM_COMMAND_TURN_PREFIX):
                                is_in = rec.kind == HistoryKind.INPUT
                                iid = rec.content.get('input_id') if is_in else None
                                body: _Body | None = _Body(txt, txt.lower(), cur_pos, is_in,
                                    iid if isinstance(iid, str) else None, rec.created_at_ms)
                            else:
                                body = None
                        else:
                            body = rec
                        if body is not None:
                            bodies.append(body)
                            weight += 384 + 4 * (len(body.text) + len(body.folded) + len(body.input_id or ''))
                        if weight >= _PAGE_BYTES or count == _PAGE_ROWS:
                            next_before = cur_pos
                            break
                    page = _Page(bodies, next_before, weight)
                    if page.weight <= _CACHE_BYTES:
                        with self.lock:
                            if page_key not in self.pages:
                                self.pages[page_key] = page
                                self.weight += page.weight
                                while self.weight > _CACHE_BYTES:
                                    self.under_pressure = True
                                    self.weight -= self.pages.popitem(last=False)[1].weight
                else:
                    page = cached_page
                for body in page.bodies:
                    if (offset := body.folded.find(query)) >= 0:
                        if first_raw_match is None:
                            first_raw_match = before
                        turn, pos = body.position
                        if not channel and not body.is_input and (turn == skipped_turn or history.answers_may_be_recovered(turn)):
                            skipped_turn = turn
                            continue
                        text = body.text
                        if len(text) != len(body.folded):
                            folded_offset = 0
                            for idx, ch in enumerate(text):
                                if (folded_offset := folded_offset + len(ch.lower())) > offset:
                                    offset = idx
                                    break
                        s = max(0, offset - (12 if messages else 48))
                        e = min(len(text), max(s + 160, offset + len(query)))
                        preview = ('…' if s else '') + ' '.join(text[s:e].split()) + ('…' if e < len(text) else '')
                        identity = channel_replay_identity(history.key, revision[0], turn) if channel else f'turn:{turn}:record:{pos}'
                        message_id = projection_event_id({WEBUI_REPLAY_IDENTITY_KEY: identity,
                            'chat_id': chat_id, 'event': 'user' if body.is_input else 'message', 'input_id': body.input_id})
                        hit: dict[str, object] = {'chatId': chat_id, 'preview': preview, 'messageId': message_id,
                            'cursor': encode_page_cursor(turn, pos), 'generation': revision[0]}
                        if messages:
                            hit['createdAt'] = body.created_at_ms
                        matches.append(hit)
                        if not messages:
                            break
                else:
                    if builder is not None and not builder.add(page):
                        builder = None
                    before = page.before
                    full = messages and len(matches) + _PAGE_ROWS > _MAX_MATCHES
                    if before is not None and (full or (slice_end is not None and monotonic() >= slice_end)):
                        token = secrets.token_urlsafe(18)
                        with self.lock:
                            self._checkpoints[history.key, query, token] = _Checkpoint(revision, before, messages)
                            if len(self._checkpoints) > _MAX_CHATS:
                                self._checkpoints.popitem(last=False)
                        return ({'matches': matches, 'messageCursor': token} if messages
                            else {'matches': matches, 'nextChannel': chat_id, 'channelCursor': token})
                    continue
                break
            else:
                if builder is not None:
                    bloom = builder.finish()
                    with self.lock:
                        self.filters[filter_key] = bloom
                        if len(self.filters) > _MAX_FILTERS:
                            self.filters.popitem(last=False)
            if messages and resume is not None:
                break
            with self.lock:
                self.starts[history.key] = revision, query, first_raw_match
                self.starts.move_to_end(history.key)
                if len(self.starts) > _MAX_CHATS:
                    self.starts.popitem(last=False)
            if len(matches) == _MAX_MATCHES:
                break
        return {'matches': matches}

class SessionSearchHTTP:
    def __init__(self, tokens: GatewayTokenStore, config: WebSocketConfig, sessions: SessionManager | None) -> None:
        self.tokens = tokens
        self.config = config
        self.sessions = sessions
        self.index = MessageBodyIndex()
        self.slots = asyncio.Semaphore(2)

    async def handle(self, request: web.BaseRequest) -> web.Response:
        try:
            if request.method != 'POST':
                raise web.HTTPMethodNotAllowed(request.method, ['POST'])
            if not (self.tokens.valid_api_token(bearer_token(request.headers))
                    or trusted_proxy_peer(request.remote, request.headers, self.config)):
                raise web.HTTPUnauthorized()
            if self.sessions is None:
                raise web.HTTPServiceUnavailable()
            if self.slots.locked():
                raise web.HTTPTooManyRequests()
            async with self.slots:
                data = json.loads(await read_bounded_json_body(request, SEARCH_BODY_BYTES))
                if not isinstance(data, dict):
                    raise web.HTTPBadRequest()
                params = cast(dict[str, object], data)
                query, ids = params.get('query'), params.get('chatIds')
                if (not isinstance(query, str) or not 0 < len(query.strip()) <= _MAX_QUERY
                        or not isinstance(ids, list) or len(cast(list[object], ids)) > _MAX_CHATS):
                    raise web.HTTPBadRequest()
                chat_ids = cast(list[object], ids)
                mode = params.get('mode', 'sessions')
                messages = mode == 'messages'
                if (mode not in ('sessions', 'messages') or (messages and len(chat_ids) != 1)
                        or ('messageCursor' in params and not messages) or ('channelCursor' in params and messages)):
                    raise web.HTTPBadRequest()
                native_keys: list[str] = []
                channel_keys: list[str] = []
                for value in chat_ids:
                    if is_valid_webui_chat_id(value):
                        native_keys.append(webui_session_key(value))
                    elif (key := channel_session_key(value)) is not None and external_session_title(key) is not None:
                        channel_keys.append(key)
                    else:
                        raise web.HTTPBadRequest()
                stopped = threading.Event()
                literal = query.strip().lower()
                resume = None
                keys = list(dict.fromkeys(native_keys or channel_keys))
                if (cursor := ('messageCursor' if messages else 'channelCursor')) in params:
                    token = params[cursor]
                    if len(keys) != 1 or (native_keys and not messages) or not isinstance(token, str):
                        raise web.HTTPBadRequest()
                    resume = self.index.checkpoint(keys[0], literal, token)
                    if resume.messages != messages:
                        raise web.HTTPBadRequest()
                task = asyncio.create_task(self.sessions.state.project_webui_histories(
                    keys, partial(self.index.find, literal, stopped, resume=resume, messages=messages),
                    key_patterns=(WEBUI_SESSION_STORAGE_PREFIX + '*',) if native_keys else session_catalog_key_patterns(),
                    listed=partial(is_listed_webui_session, self.sessions), cancelled=stopped))
                try:
                    async with asyncio.timeout(_SEARCH_SECONDS):
                        while not task.done():
                            if request.transport is None or request.transport.is_closing():
                                raise TimeoutError
                            await asyncio.wait((task,), timeout=.05)
                        result = task.result()
                        if native_keys and channel_keys:
                            result['nextChannel'] = channel_session_chat_id(channel_keys[0])
                        response = web.json_response(result)
                finally:
                    # Cancelling the waiter doesn't stop SQLite. Releasing the slot now can overbook workers.
                    stopped.set()
                    await asyncio.gather(task, return_exceptions=True)
        except web.HTTPException as exc:
            response = web.json_response({'error': exc.reason}, status=exc.status)
        except (ValueError, RecursionError, asyncio.IncompleteReadError):
            response = web.json_response({'error': 'Invalid search request'}, status=400)
        except (TimeoutError, SessionOperationQueueFullError):
            response = web.json_response({'error': 'Search unavailable; narrow the scope or retry'}, status=503)
        response.headers['Cache-Control'] = 'no-store'
        response.force_close()
        return response
