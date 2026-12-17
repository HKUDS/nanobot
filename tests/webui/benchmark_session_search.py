"""Non-CI endpoint benchmark: python -m pytest -qs tests/webui/benchmark_session_search.py

Cold = empty gateway body cache, not a flushed OS page cache. Includes auth, scoping,
SQL, Python search, and JSON encoding; excludes network time and fixture construction.
"""

from statistics import median
from time import perf_counter

import pytest
from agent.session_helpers import append_session_history
from webui.test_session_search import search_api  # noqa: F401

from nanobot.webui.history import fact_from_record


@pytest.mark.parametrize('turns', [48, 200])
async def test_session_search_latency(search_api, turns):  # noqa: F811
    manager, post = search_api
    ids = [f'bench-{i}' for i in range(160)]
    for n, chat_id in enumerate(ids):
        rows = []
        for i in range(turns):
            text = f'Question {i} about project {n}: investigate the current configuration in this conversation.'
            if turns == 200:
                text += ' Related configuration, alternatives and observations for this particular environment.' * 2
            if n % 20 == 0 and i == 1:
                text += ' archive-marker'
            rows.extend([{'event': 'user', 'text': text},
                         {'event': 'message', 'kind': 'tool_hint', 'text': 'trace-only ' * 100},
                         {'event': 'stream_end', 'text': f'Here is the resulting explanation for question {i} in project {n}.'},
                         {'event': 'turn_end'}])
        append_session_history(manager, 'websocket:' + chat_id, [fact_from_record(row) for row in rows])

    async def measure(query, expected):
        start = perf_counter()
        status, data = await post(query, ids)
        elapsed = (perf_counter() - start) * 1000
        assert status == 200 and len(data['matches']) == expected
        return elapsed

    cold = await measure('archive-marker', 8)
    warm = [await measure('archive-marker', 8) for _ in range(10)]
    miss = [await measure(f'no-such-term-{i}', 0) for i in range(10)]
    refined = [await measure('archive-marker'[:n], 8) for _ in range(5) for n in range(9, 15)]
    print(f'160 chats / {turns * 160:,} turns / {turns * 640:,} facts: cold {cold:.1f} ms; '
          f'warm median {median(warm):.1f} ms (max {max(warm):.1f}); '
          f'distinct no-match median {median(miss):.1f} ms (max {max(miss):.1f}); '
          f'refined hit median {median(refined):.1f} ms (max {max(refined):.1f})')
