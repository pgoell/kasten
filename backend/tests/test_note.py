import asyncio
import hashlib
import os
import re
import time
from typing import TYPE_CHECKING

import pytest

from kasten_backend.routes import notes

if TYPE_CHECKING:
    from pathlib import Path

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


# An outside writer truncates a note, then writes it: a read between the two waits (#2353).


async def test_a_note_read_while_truncated_answers_with_the_text_written_after(
    client: AsyncClient, vault: Path
) -> None:
    note = vault / "outside.md"
    note.write_text("")

    async def write_later() -> None:
        await asyncio.sleep(0.3)
        note.write_text("# The outside text\n")

    started = time.monotonic()
    response, _ = await asyncio.gather(client.get("/api/files/outside.md"), write_later())

    assert response.json()["content"] == "# The outside text\n"
    assert time.monotonic() - started < notes.SETTLE_S


async def test_a_note_that_stays_empty_answers_empty_once_it_settles(
    client: AsyncClient, vault: Path
) -> None:
    (vault / "cleared.md").write_text("")

    started = time.monotonic()
    response = await client.get("/api/files/cleared.md")

    assert response.json()["content"] == ""
    assert time.monotonic() - started >= notes.SETTLE_S - 0.1


async def test_an_empty_note_written_long_ago_answers_at_once(
    client: AsyncClient, vault: Path
) -> None:
    note = vault / "empty.md"
    note.write_text("")
    os.utime(note, (time.time() - 60, time.time() - 60))

    started = time.monotonic()
    response = await client.get("/api/files/empty.md")

    assert response.json()["content"] == ""
    assert time.monotonic() - started < notes.POLL_S * 4


async def test_a_note_deleted_while_it_settles_is_a_404(client: AsyncClient, vault: Path) -> None:
    note = vault / "going.md"
    note.write_text("")

    async def delete_later() -> None:
        await asyncio.sleep(0.2)
        note.unlink()

    response, _ = await asyncio.gather(client.get("/api/files/going.md"), delete_later())

    assert response.status_code == 404


async def test_an_empty_note_with_a_future_mtime_answers_within_the_settle(
    client: AsyncClient, vault: Path
) -> None:
    # Sync tools and rsync -t copy a fast clock's mtime; the wait must not follow it.
    note = vault / "ahead.md"
    note.write_text("")
    os.utime(note, (time.time() + 3600, time.time() + 3600))

    started = time.monotonic()
    response = await asyncio.wait_for(client.get("/api/files/ahead.md"), timeout=5)

    assert response.json()["content"] == ""
    assert time.monotonic() - started < notes.SETTLE_S + 0.5
