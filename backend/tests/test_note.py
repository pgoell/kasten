import asyncio
import hashlib
import os
import re
import threading
import time
from datetime import date
from pathlib import Path
from typing import TYPE_CHECKING, Any

import pytest

from backend.tests.test_mcp import ENDPOINT, RPC, call, payload
from kasten_backend import done_log
from kasten_backend import vault as vault_module
from kasten_backend.config import get_settings
from kasten_backend.periodic import daily_note

if TYPE_CHECKING:
    from collections.abc import Callable

    from httpx import AsyncClient


async def test_reads_a_note_at_the_vault_root(client: AsyncClient, vault: Path) -> None:
    (vault / "index.md").write_text("# index\n\nWith a trailing newline.\n")

    response = await client.get("/api/files/index.md")

    assert response.status_code == 200
    assert response.json() == {
        "path": "index.md",
        "content": "# index\n\nWith a trailing newline.\n",
    }


async def test_reads_a_note_inside_a_folder(client: AsyncClient, vault: Path) -> None:
    (vault / "daily").mkdir()
    (vault / "daily" / "2026-08-05.md").write_text("# today")

    response = await client.get("/api/files/daily/2026-08-05.md")

    assert response.status_code == 200
    assert response.json()["content"] == "# today"


async def test_keeps_the_bytes_a_note_was_written_with(client: AsyncClient, vault: Path) -> None:
    # The vault is the source of truth, so what comes back is what is on disk.
    (vault / "unicode.md").write_text("# Grüße\n\nEmdash free, ✅ and 日本語.\n", encoding="utf-8")

    response = await client.get("/api/files/unicode.md")

    assert response.json()["content"] == "# Grüße\n\nEmdash free, ✅ and 日本語.\n"


async def test_reports_a_note_that_is_not_there(client: AsyncClient, vault: Path) -> None:
    response = await client.get("/api/files/missing.md")

    assert response.status_code == 404


async def test_refuses_to_climb_out_of_the_vault(client: AsyncClient, vault: Path) -> None:
    # Encoded, because httpx folds a literal `../` away before it is ever sent.
    (vault.parent / "secret.md").write_text("# not yours")

    response = await client.get("/api/files/%2E%2E%2Fsecret.md")

    assert response.status_code == 404
    assert "not yours" not in response.text


async def test_refuses_an_absolute_path(client: AsyncClient, vault: Path) -> None:
    (vault.parent / "secret.md").write_text("# not yours")

    response = await client.get(f"/api/files/{vault.parent}/secret.md")

    assert response.status_code == 404
    assert "not yours" not in response.text


async def test_refuses_a_symlink_that_points_out_of_the_vault(
    client: AsyncClient, vault: Path
) -> None:
    (vault.parent / "secret.md").write_text("# not yours")
    (vault / "innocent.md").symlink_to(vault.parent / "secret.md")

    response = await client.get("/api/files/innocent.md")

    assert response.status_code == 404
    assert "not yours" not in response.text


async def test_refuses_a_file_that_is_not_markdown(client: AsyncClient, vault: Path) -> None:
    (vault / "notes.txt").write_text("plain")

    response = await client.get("/api/files/notes.txt")

    assert response.status_code == 404


async def test_refuses_a_hidden_file(client: AsyncClient, vault: Path) -> None:
    # Hidden files stay out of the listing, so they stay unreadable too.
    (vault / ".obsidian.md").write_text("# hidden")

    response = await client.get("/api/files/.obsidian.md")

    assert response.status_code == 404


async def test_refuses_a_null_byte_rather_than_raising(client: AsyncClient, vault: Path) -> None:
    # Every filesystem call raises on an embedded null, which would turn a
    # hostile path into a 500.
    (vault / "note.md").write_text("# note")

    response = await client.get("/api/files/%00note.md")

    assert response.status_code == 404


async def test_refuses_a_directory(client: AsyncClient, vault: Path) -> None:
    (vault / "daily.md").mkdir()

    response = await client.get("/api/files/daily.md")

    assert response.status_code == 404


async def test_still_lists_the_vault_at_the_bare_path(client: AsyncClient, vault: Path) -> None:
    # The read route hangs off the same prefix, so guard the listing against it.
    (vault / "index.md").write_text("# index")

    response = await client.get("/api/files")

    assert response.status_code == 200
    assert response.json() == ["index.md"]


def _sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


async def test_1570_a_lone_carriage_return_text_lands_with_carriage_returns_only(
    client: AsyncClient, vault: Path
) -> None:
    (vault / "a.md").write_text("---\nid: a\n---\nbody\n")
    texts = [f"---\rid: a\r---\rbody {n}\r" for n in range(2)]

    first = await client.put("/api/files/a.md", json={"content": texts[0]})
    second = await client.put("/api/files/a.md", json={"content": texts[1], "base": _sha(texts[0])})

    landed = (vault / "a.md").read_bytes()
    assert (first.status_code, second.status_code) == (200, 200)
    assert (
        b"\n" in landed,
        landed.startswith(b"---\rcreated: "),
        landed.endswith(b"\r---\rbody 1\r"),
    ) == (
        False,
        True,
        True,
    )


async def test_1570_a_stale_base_over_a_lone_carriage_return_note_writes_nothing(
    client: AsyncClient, vault: Path
) -> None:
    on_disk = b"---\rid: a\rcreated: c\rtype: Note\rmodified: x\r---\rbody\r"
    (vault / "a.md").write_bytes(on_disk)

    response = await client.put(
        "/api/files/a.md", json={"content": on_disk.decode(), "base": _sha("# a\n\nOlder.\n")}
    )

    assert response.status_code == 200
    assert (vault / "a.md").read_bytes() == on_disk


async def test_1572_a_mixed_text_keeps_one_block_and_its_next_base(
    client: AsyncClient, vault: Path
) -> None:
    (vault / "a.md").write_text("---\nid: a\n---\nbody\n")
    texts = [f"---\rid: a\rcolor: #x\r---\nbody {n}\rmore\n" for n in range(2)]

    first = await client.put("/api/files/a.md", json={"content": texts[0]})
    second = await client.put("/api/files/a.md", json={"content": texts[1], "base": _sha(texts[0])})

    landed = (vault / "a.md").read_bytes()
    assert (first.status_code, second.status_code) == (200, 200)
    assert re.fullmatch(
        rb"---\rcreated: [^\r]+\rtype: Note\rid: a\rcolor: #x\r"
        rb"modified: [^\r]+\r---\nbody 1\rmore\n",
        landed,
    )


@pytest.mark.parametrize(
    "block",
    [
        "---\nid: a\rcolor: #x\n---\n",
        "---\rid: a\ncolor: #x\n---\n",
        "---\rid: a\ncolor: #x\r---\n",
    ],
)
async def test_1572_a_block_of_mixed_line_ends_keeps_the_next_base(
    client: AsyncClient, vault: Path, block: str
) -> None:
    (vault / "a.md").write_text("---\nid: a\n---\nbody\n")
    texts = [f"{block}body {n}\rmore\n" for n in range(2)]

    first = await client.put("/api/files/a.md", json={"content": texts[0]})
    second = await client.put("/api/files/a.md", json={"content": texts[1], "base": _sha(texts[0])})

    assert (first.status_code, second.status_code) == (200, 200)
    assert (vault / "a.md").read_bytes().endswith(b"body 1\rmore\n")


# An outside writer truncates a note, then writes it: a read between the two waits for the text,
# whether it is the editor's, the agent's REST twin or its MCP tool (#2353, #2354).

READS = ["files", "agent", "mcp"]


async def read(
    client: AsyncClient, how: str, path: str, bearer: dict[str, str]
) -> tuple[str | None, str | None]:
    """The content and sha one read of `path` answers, (None, None) for no such note."""
    if how == "files":
        response = await client.get(f"/api/files/{path}")
        return (response.json()["content"], None) if response.status_code == 200 else (None, None)
    if how == "agent":
        response = await client.get(f"/agent/notes/{path}", headers=bearer)
        found = response.json() if response.status_code == 200 else {}
    else:
        response = await client.post(
            ENDPOINT, json=call("read_note", {"path": path}), headers={**bearer, **RPC}
        )
        found = payload(response.text)["result"].get("structuredContent") or {}
    return found.get("content"), found.get("sha")


def digest(content: str) -> str:
    return hashlib.sha256(content.encode()).hexdigest()


async def write_later(note: Path, text: str, after: float) -> None:
    await asyncio.sleep(after)
    await asyncio.to_thread(note.write_text, text)


@pytest.mark.parametrize("how", READS)
async def test_a_note_read_while_truncated_answers_with_the_text_written_after(
    client: AsyncClient, agent_vault: Path, bearer: dict[str, str], how: str
) -> None:
    note = agent_vault / "outside.md"
    note.write_text("")

    started = time.monotonic()
    (content, sha), _ = await asyncio.gather(
        read(client, how, "outside.md", bearer), write_later(note, "# The outside text\n", 0.3)
    )

    assert content == "# The outside text\n"
    assert sha in {None, digest(content)}
    assert time.monotonic() - started < vault_module.SETTLE_S


@pytest.mark.parametrize("how", READS)
async def test_a_truncate_between_the_read_and_its_stat_still_waits(
    client: AsyncClient,
    agent_vault: Path,
    bearer: dict[str, str],
    how: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The truncate lands after the read looked at an old mtime, and before it reads the text.
    note = agent_vault / "old.md"
    note.write_text("# Before\n")
    os.utime(note, (time.time() - 60, time.time() - 60))
    cut: list[bool] = []

    def truncated_first(read_it: Callable[..., Any]) -> Callable[..., Any]:
        def first_cut(self: Path, *args: object, **kwargs: object) -> Any:
            if self == note and not cut:
                cut.append(True)
                note.write_text("")
                threading.Timer(0.3, note.write_text, ["# The outside text\n"]).start()
            return read_it(self, *args, **kwargs)

        return first_cut

    monkeypatch.setattr(Path, "read_text", truncated_first(Path.read_text))
    monkeypatch.setattr(Path, "read_bytes", truncated_first(Path.read_bytes))

    content, sha = await read(client, how, "old.md", bearer)

    assert content == "# The outside text\n"
    assert sha in {None, digest(content)}


@pytest.mark.parametrize("how", READS)
async def test_a_note_that_stays_empty_answers_empty_once_it_settles(
    client: AsyncClient, agent_vault: Path, bearer: dict[str, str], how: str
) -> None:
    (agent_vault / "cleared.md").write_text("")

    started = time.monotonic()
    content, sha = await read(client, how, "cleared.md", bearer)

    assert content == ""
    assert sha in {None, digest("")}
    assert time.monotonic() - started >= vault_module.SETTLE_S - 0.1


@pytest.mark.parametrize("how", READS)
async def test_an_empty_note_written_long_ago_answers_at_once(
    client: AsyncClient,
    agent_vault: Path,
    bearer: dict[str, str],
    how: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    note = agent_vault / "empty.md"
    note.write_text("")
    os.utime(note, (time.time() - 60, time.time() - 60))
    # Polls, not the clock: a loaded CI runner took 0.54 s over a read that never polled.
    polls: list[float] = []
    sleep = asyncio.sleep

    async def counted(delay: float, *args: Any) -> Any:
        if delay == vault_module.POLL_S:
            polls.append(delay)
        return await sleep(delay, *args)

    monkeypatch.setattr(vault_module.asyncio, "sleep", counted)

    content, _ = await read(client, how, "empty.md", bearer)

    assert content == ""
    assert polls == []


@pytest.mark.parametrize("how", READS)
async def test_a_note_deleted_while_it_settles_reads_as_absent(
    client: AsyncClient, agent_vault: Path, bearer: dict[str, str], how: str
) -> None:
    note = agent_vault / "going.md"
    note.write_text("")

    async def delete_later() -> None:
        await asyncio.sleep(0.2)
        note.unlink()

    (content, sha), _ = await asyncio.gather(read(client, how, "going.md", bearer), delete_later())

    assert (content, sha) == (None, None)


@pytest.mark.parametrize("how", READS)
async def test_an_empty_note_with_a_future_mtime_answers_within_the_settle(
    client: AsyncClient, agent_vault: Path, bearer: dict[str, str], how: str
) -> None:
    # Sync tools and rsync -t copy a fast clock's mtime; the wait must not follow it.
    note = agent_vault / "ahead.md"
    note.write_text("")
    os.utime(note, (time.time() + 3600, time.time() + 3600))

    started = time.monotonic()
    content, _ = await asyncio.wait_for(read(client, how, "ahead.md", bearer), timeout=5)

    assert content == ""
    assert time.monotonic() - started < vault_module.SETTLE_S + 0.5


async def test_the_agent_read_of_a_settled_crlf_note_keeps_its_bytes_and_their_sha(
    client: AsyncClient, agent_vault: Path, bearer: dict[str, str]
) -> None:
    note = agent_vault / "windows.md"
    note.write_text("")

    async def write_crlf() -> None:
        await asyncio.sleep(0.3)
        note.write_bytes(b"# one\r\n# two\r\n")

    (content, sha), _ = await asyncio.gather(
        read(client, "agent", "windows.md", bearer), write_crlf()
    )

    assert (content, sha) == ("# one\r\n# two\r\n", digest("# one\r\n# two\r\n"))


# A dump, an append with no sha and the done log build on the note's bytes: they wait the same
# way, or an outside writer's text written into the replaced file is lost (#2357).

WRITES = ["api-dump", "agent-dump", "mcp-dump", "agent-append", "mcp-append", "done-log"]
DAY = "2026-11-29"
DAILY = f"01 Periodic/00 Daily/{DAY}.md"


async def write(client: AsyncClient, how: str, bearer: dict[str, str]) -> None:
    """Add `the dump` to the daily note the way `how` does, and check it was taken."""
    body = {"text": "the dump", "date": DAY}
    if how == "done-log":
        await done_log.rewrite(get_settings(), DAILY, lambda text: f"{text}\nthe dump\n", "")
        return
    if how.startswith("mcp"):
        tool = "dump" if how == "mcp-dump" else "append_note"
        args = body if tool == "dump" else {"path": DAILY, "text": "the dump"}
        response = await client.post(ENDPOINT, json=call(tool, args), headers={**bearer, **RPC})
        assert "error" not in payload(response.text)
        assert not payload(response.text)["result"].get("isError")
        return
    url = {"api-dump": "/api/dump", "agent-dump": "/agent/dump"}.get(how)
    path = url or f"/agent/notes/{DAILY}/append"
    response = await client.post(path, json=body, headers=bearer)
    assert response.status_code == 200


async def outside(note: Path, text: str, after: float) -> None:
    """Truncate `note` now and write `text` into the same open file `after` seconds later."""
    held = note.open("w", encoding="utf-8")
    await asyncio.sleep(after)
    held.write(text)
    held.close()


def body(note: Path) -> str:
    """The note's text below the frontmatter a write stamps, stripped."""
    return re.sub(r"\A---\n.*?\n---\n", "", note.read_text(), flags=re.DOTALL).strip()


def daily(vault: Path, text: str, age: float = 0) -> Path:
    note = vault / DAILY
    note.parent.mkdir(parents=True, exist_ok=True)
    note.write_text(text)
    os.utime(note, (time.time() - age, time.time() - age))
    return note


@pytest.mark.parametrize("how", WRITES)
async def test_a_write_inside_a_truncate_keeps_the_outside_text(
    client: AsyncClient, agent_vault: Path, bearer: dict[str, str], how: str
) -> None:
    note = daily(agent_vault, "# Day\n\nold\n", age=60)

    started = time.monotonic()
    await asyncio.gather(write(client, how, bearer), outside(note, "# Day\n\nnew\n", 0.3))

    assert body(note).startswith("# Day\n\nnew")
    assert body(note).endswith("the dump")
    assert time.monotonic() - started < vault_module.SETTLE_S


@pytest.mark.parametrize("how", WRITES)
async def test_a_write_to_a_note_that_stays_empty_lands_once_it_settles(
    client: AsyncClient, agent_vault: Path, bearer: dict[str, str], how: str
) -> None:
    note = daily(agent_vault, "")

    started = time.monotonic()
    await write(client, how, bearer)

    assert body(note) in {"the dump", "## Dump\nthe dump"}
    assert time.monotonic() - started >= vault_module.SETTLE_S - 0.1


@pytest.mark.parametrize("how", WRITES)
async def test_a_write_to_an_old_empty_note_lands_at_once(
    client: AsyncClient, agent_vault: Path, bearer: dict[str, str], how: str
) -> None:
    note = daily(agent_vault, "", age=60)

    started = time.monotonic()
    await write(client, how, bearer)

    assert body(note) in {"the dump", "## Dump\nthe dump"}
    assert time.monotonic() - started < vault_module.POLL_S * 4


@pytest.mark.parametrize("how", WRITES)
async def test_a_write_to_a_missing_daily_note_makes_it_at_once(
    client: AsyncClient, agent_vault: Path, bearer: dict[str, str], how: str
) -> None:
    started = time.monotonic()
    await write(client, how, bearer)

    note = agent_vault / DAILY
    if how.endswith("dump"):
        template = daily_note(date.fromisoformat(DAY)).split("---\n", 2)[2].strip()
        assert body(note).startswith(template)
    assert body(note).endswith("the dump")
    assert time.monotonic() - started < vault_module.POLL_S * 4


@pytest.mark.parametrize("how", WRITES)
async def test_a_note_deleted_while_a_write_waits_is_made_afresh(
    client: AsyncClient, agent_vault: Path, bearer: dict[str, str], how: str
) -> None:
    note = daily(agent_vault, "")

    async def delete_later() -> None:
        await asyncio.sleep(0.2)
        note.unlink()

    await asyncio.gather(write(client, how, bearer), delete_later())

    assert body(note).endswith("the dump")


@pytest.mark.parametrize("route", ["save", "append"])
async def test_a_sha_meets_the_settled_text_not_the_empty_moment(
    client: AsyncClient, agent_vault: Path, bearer: dict[str, str], route: str
) -> None:
    note = daily(agent_vault, "# Day\n", age=60)
    sha = digest("# Day\n")
    url = f"/agent/notes/{DAILY}" + ("/append" if route == "append" else "")
    sent = {"content": "# Day\n\nsaved\n", "text": "saved", "sha": sha}
    send = client.put if route == "save" else client.post

    response, _ = await asyncio.gather(
        send(url, json=sent, headers=bearer), outside(note, "# Day\n", 0.3)
    )

    assert response.status_code == 200
    assert body(note) == "# Day\n\nsaved"
