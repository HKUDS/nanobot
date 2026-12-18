"""Read-only literal body search over the persisted, visible WebUI and channel transcript projections."""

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


def _visible_body(fact: HistoryFact, position: _Position) -> _Body | None:
    text = fact.content.get('text')
    if not isinstance(text, str) or not text or (fact.turn_id or '').startswith(WEBUI_SYSTEM_COMMAND_TURN_PREFIX):
        return None
    is_input = fact.kind == HistoryKind.INPUT
    input_id = fact.content.get('input_id') if is_input else None
    return _Body(text, text.lower(), position, is_input, input_id if isinstance(input_id, str) else None, fact.created_at_ms)


def _channel_bodies(history: HistoryReader, chat_id: str, generation: str,
                    before: _Position) -> Iterator[tuple[int, int, _Body | None]]:
    for index, position, message in history.canonical_messages(before=None if before == _NEWEST else before,
                                                               limit=_PAGE_ROWS):
        row = channel_message_record(history.key, chat_id, generation, index, message)
        body = None
        if row and (text := row['text']) and not (row.get('turn_id') or '').startswith(WEBUI_SYSTEM_COMMAND_TURN_PREFIX):
            is_input = row['event'] == 'user'
            if not is_input:
                text = markdown_image_labels(text)
            body = _Body(text, text.lower(), (index, 0), is_input, row.get('input_id'), row.get('created_at_ms', 0))
        yield index, position, body


@dataclass(frozen=True, slots=True)
class _Page:
    bodies: list[_Body]
    before: _Position | None
    weight: int


def _read_page(history: HistoryReader, chat_id: str, generation: str, before: _Position, stopped: threading.Event) -> _Page:
    bodies: list[_Body] = []
    weight = 512
    rows = (_channel_bodies(history, chat_id, generation, before) if is_channel_chat_reference(chat_id)
            else history.message_bodies(before, _PAGE_ROWS))
    for count, (turn, pos, record) in enumerate(rows, 1):
        if stopped.is_set():
            raise TimeoutError
        before = turn, pos
        body = _visible_body(record, before) if isinstance(record, HistoryFact) else record
        if body is not None:
            bodies.append(body)
            # Conservative accounting: two Python Unicode strings (up to 4 bytes per codepoint).
            weight += 384 + 4 * (len(body.text) + len(body.folded) + len(body.input_id or ''))
        if weight >= _PAGE_BYTES or count == _PAGE_ROWS:
            return _Page(bodies, before, weight)
    return _Page(bodies, None, weight)


def _match(chat_id: str, body: _Body, offset: int, query_length: int, identity: str, *, lead: int) -> dict[str, str]:
    text = body.text
    if len(text) != len(body.folded):
        # Lowercasing may expand codepoints before a match (e.g. dotted capital I).
        folded_offset = 0
        for index, char in enumerate(text):
            folded_offset += len(char.lower())
            if folded_offset > offset:
                offset = index
                break
    start = max(0, offset - lead)
    end = min(len(text), max(start + 160, offset + query_length))
    preview = ('…' if start else '') + ' '.join(text[start:end].split()) + ('…' if end < len(text) else '')
    turn, pos = body.position
    message_id = projection_event_id({WEBUI_REPLAY_IDENTITY_KEY: identity,
                                      'chat_id': chat_id, 'event': 'user' if body.is_input else 'message',
                                      'input_id': body.input_id})
    return {'chatId': chat_id, 'preview': preview, 'messageId': message_id, 'cursor': encode_page_cursor(turn, pos)}


# Under LRU pressure a repeated full miss would otherwise evict the next chat's pages
# before reading them. A complete chat's folded trigrams can *reject* later queries;
# positives (including hash collisions) still require an ordinary exact body search.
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
            return False  # Don't build an expensive partial filter for an oversized chat.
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
    """Small gateway-local LRU of visible body pages; revisions include the lifetime generation."""

    def __init__(self) -> None:
        self.pages: OrderedDict[_PageKey, _Page] = OrderedDict()
        self.filters: OrderedDict[tuple[str, _Revision], bytes] = OrderedDict()
        # Per chat, remember where its latest literal first occurred, even if its pages are evicted.
        self.starts: OrderedDict[str, tuple[_Revision, str, _Position | None]] = OrderedDict()
        # The client must not be able to invent a skipped prefix and poison a complete miss.
        self._checkpoints: OrderedDict[tuple[str, str, str], _Checkpoint] = OrderedDict()
        self.under_pressure = False
        self.weight = 0
        self.lock = threading.Lock()

    def _pause(self, key: str, query: str, checkpoint: _Checkpoint) -> str:
        token = secrets.token_urlsafe(18)
        with self.lock:
            self._checkpoints[key, query, token] = checkpoint
            if len(self._checkpoints) > _MAX_CHATS:
                self._checkpoints.popitem(last=False)
        return token

    def checkpoint(self, key: str, query: str, token: str) -> _Checkpoint:
        with self.lock:
            checkpoint = self._checkpoints.get((key, query, token))
        if checkpoint is None:
            raise ValueError('invalid search cursor')
        return checkpoint

    def _page(self, history: HistoryReader, chat_id: str, revision: _Revision, before: _Position,
              stopped: threading.Event) -> _Page:
        key = history.key, revision, before
        with self.lock:
            if (page := self.pages.get(key)) is not None:
                self.pages.move_to_end(key)
                return page
        page = _read_page(history, chat_id, revision[0], before, stopped)
        if page.weight <= _CACHE_BYTES:
            with self.lock:
                if key not in self.pages:
                    self.pages[key] = page
                    self.weight += page.weight
                    while self.weight > _CACHE_BYTES:
                        self.under_pressure = True
                        self.weight -= self.pages.popitem(last=False)[1].weight
        return page

    def find(self, query: str, stopped: threading.Event, histories: Iterator[HistoryReader], *,
             resume: _Checkpoint | None = None, messages: bool = False) -> dict[str, object]:
        matches: list[dict[str, object]] = []
        slice_end = monotonic() + _CHANNEL_SLICE_SECONDS if messages else None
        bits = {hash(query[i:i + 3]) % (8 * _FILTER_BYTES) for i in range(len(query) - 2)}
        for history in histories:
            chat_id = webui_chat_id(history.key)
            channel = chat_id is None
            if channel:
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
                bloom = self.filters.get(filter_key)
                if bloom is not None:
                    self.filters.move_to_end(filter_key)
                start = self.starts.get(history.key)
                before = start[2] if start and start[0] == revision and start[1] in query else _NEWEST
                # Reauthorize on every read. A rewrite invalidates both the skip and replay indices.
                if resume is not None and resume.revision == revision:
                    before = resume.before
                elif resume is not None and messages:
                    raise ValueError('history changed during search')
                # Only a scan from the beginning can build a complete rejection filter.
                build = self.under_pressure and bloom is None and before == _NEWEST
            if before is None:
                continue
            if bloom is not None and any(not (bloom[bit // 8] & (1 << (bit % 8))) for bit in bits):
                continue
            builder = _TrigramBuilder() if build else None
            skipped_turn: int | None = None
            first_raw_match: _Position | None = None
            while before is not None:
                if stopped.is_set():
                    raise TimeoutError
                page = self._page(history, chat_id, revision, before, stopped)
                for body in page.bodies:
                    if (offset := body.folded.find(query)) >= 0:
                        if first_raw_match is None:
                            first_raw_match = before  # Recovery eligibility can change without a body edit.
                        # Replay can replace all answers of an incomplete turn from canonical
                        # history. Don't search model transcripts to guess which ones survive.
                        turn, pos = body.position
                        if not channel and not body.is_input and (turn == skipped_turn or history.answers_may_be_recovered(turn)):
                            skipped_turn = turn
                            continue
                        identity = (channel_replay_identity(history.key, revision[0], turn) if channel
                                    else f'turn:{turn}:record:{pos}')
                        hit = _match(chat_id, body, offset, len(query), identity, lead=12 if messages else 48)
                        matches.append({**hit, 'generation': revision[0]})
                        if not messages:
                            break
                        matches[-1]['createdAt'] = body.created_at_ms
                else:
                    if builder is not None and not builder.add(page):
                        builder = None
                    before = page.before
                    # Stop between cached pages so a continuation never skips part of a page.
                    full = messages and len(matches) + _PAGE_ROWS > _MAX_MATCHES
                    if before is not None and (full or (slice_end is not None and monotonic() >= slice_end)):
                        # Return before publishing a partial trigram filter or a false complete miss.
                        token = self._pause(history.key, query, _Checkpoint(revision, before, messages))
                        if messages:
                            return {'matches': matches, 'messageCursor': token}
                        return {'matches': matches, 'nextChannel': chat_id, 'channelCursor': token}
                    continue
                break
            else:
                if builder is not None:
                    bloom = builder.finish()
                    with self.lock:
                        self.filters[filter_key] = bloom
                        if len(self.filters) > _MAX_FILTERS:
                            self.filters.popitem(last=False)
            # The last page of a multi-hit search says nothing about earlier matches.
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
                cursor = 'messageCursor' if messages else 'channelCursor'
                if cursor in params:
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
                            # Release native results before starting any canonical channel scan.
                            result['nextChannel'] = channel_session_chat_id(channel_keys[0])
                        response = web.json_response(result)
                finally:
                    # Cancelling an asyncio waiter cannot stop a database worker. Signal both
                    # the row loop and SQLite progress handler, then drain before releasing admission.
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
