"""Routes that move, delete and restore notes and folders, and preview what a move rewrites."""

from datetime import datetime
from functools import partial
from pathlib import Path
from typing import Annotated
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from starlette.status import HTTP_503_SERVICE_UNAVAILABLE

from kasten_backend import db
from kasten_backend.change import vault_change, vault_write
from kasten_backend.config import Settings, get_settings
from kasten_backend.folders import prune_empty_folders, rename_folder, rename_note
from kasten_backend.frontmatter import reserved, stamp
from kasten_backend.indexes import carries, drop_entries, rehome_entry
from kasten_backend.links import move_asset_beside, plan_move, relink_move
from kasten_backend.routes.notes import Note
from kasten_backend.todos import Writes, follow_move
from kasten_backend.trash import (
    Entry,
    list_trash,
    move_to_trash,
    resolve_entry,
    restore,
)
from kasten_backend.vault import (
    read_settled,
    relative_path,
    resolve_folder,
    resolve_folder_path,
    resolve_note,
    resolve_path,
    write_note,
)

router = APIRouter()
_text = partial(Path.read_text, encoding="utf-8")


class NoteMove(BaseModel):
    """Where a note should live from now on. Where it lives today comes from the URL."""

    path: str


class Folder(BaseModel):
    """One folder, as the vault spells it.

    No content beside the path. A folder is the prefix of the notes under it and
    holds nothing of its own, so there is nothing else to answer with.
    """

    path: str


class FolderMove(BaseModel):
    """Where a folder should live from now on, and every note under it with it."""

    path: str


class TrashEntry(BaseModel):
    """One deleted note or folder, waiting in the trash."""

    entry: str
    """Where it sits under `.trash`, which is the name a restore takes.

    Its own field rather than something the client builds out of the two below,
    because the spelling is the backend's: it is a path in the vault's own
    trash, and a client that assembled it would be a second copy of that rule.
    """

    path: str
    """Where it lived in the vault, and where a restore puts it back."""

    deleted: datetime
    """When it was deleted, UTC, off the entry's own name."""

    @classmethod
    def of(cls, found: Entry) -> TrashEntry:
        """Read one off what the trash answered with."""
        return cls(entry=found.entry, path=found.path, deleted=found.deleted)


class Restored(BaseModel):
    """Where a restored note or folder landed, which is where it was."""

    path: str


@router.patch("/api/files/{path:path}")
async def move_file(
    path: str,
    move: NoteMove,
    settings: Annotated[Settings, Depends(get_settings)],
) -> Note:
    """Give one note a new path, between folders or by a rename; the books beside it go too."""
    async with vault_write():
        note = resolve_note(settings.vault_path, path)
        if note is None:
            raise HTTPException(status_code=404, detail="No such note")

        target = resolve_path(settings.vault_path, move.path)
        if target is None:
            raise HTTPException(status_code=400, detail="The vault will not take that path")
        if target.exists():
            raise HTTPException(status_code=409, detail="A note is already there")

        source = relative_path(settings.vault_path, note)
        relative = relative_path(settings.vault_path, target)

        async with vault_change(settings.vault_path, relative):
            # Before the move, since a bare `[[borges]]` names this note only where it still is.
            # Inside the jj bracket, so the rewritten links belong to the move.
            await relink_move(settings.vault_path, source, relative, folder=False)
            rename_note(note, target)
            # A file exempt by its name is a note under any other, so it is stamped where it lands.
            # Renamed onto a reserved name, a note keeps its block: deleting it would lose its id.
            if reserved(source) and not reserved(relative):
                # Settled when empty: an outside writer may have just truncated it (#2358).
                held = target.read_text(encoding="utf-8") or await read_settled(target, _text)
                if held is not None:
                    write_note(target, stamp(held))
            # After the note and before the prune, so a folder the pair has both
            # left is one the prune can take.
            move_asset_beside(note, target)
            # After the links, which point the old index's entry at the new path.
            # Before the prune, which would take an index left holding nothing with its folder.
            rehome_entry(settings.vault_path, source, relative)
            # A folder the move emptied is gone, and so is the line naming it.
            drop_entries(settings.vault_path, prune_empty_folders(settings.vault_path, note.parent))
        await _carry_todos(settings, source, relative, folder=False)

    return Note(path=relative, content=target.read_text(encoding="utf-8"))


@router.patch("/api/folders/{path:path}")
async def move_folder(
    path: str,
    move: FolderMove,
    settings: Annotated[Settings, Depends(get_settings)],
) -> Folder:
    """Give one folder a new path, and every note under it a new path with it."""
    async with vault_write():
        folder = resolve_folder(settings.vault_path, path)
        if folder is None:
            raise HTTPException(status_code=404, detail="No such folder")

        target = resolve_folder_path(settings.vault_path, move.path)
        if target is None or target.is_relative_to(folder):
            raise HTTPException(status_code=400, detail="The vault will not take that path")
        if target.exists():
            raise HTTPException(status_code=409, detail="Something is already there")

        relative = relative_path(settings.vault_path, target)

        # The trailing slash is what tells one of these apart from a note's
        # change in `jj log`, where the two would otherwise read the same.
        async with vault_change(settings.vault_path, f"{relative}/"):
            # Before the move, as a note's rewrite is, since links here often sit inside the folder.
            # After a rename none of them is at the path the rewrite would write to.
            source = relative_path(settings.vault_path, folder)
            await relink_move(settings.vault_path, source, relative, folder=True)
            rename_folder(folder, target)
            # Where a note's move does it, and for the same reasons.
            rehome_entry(settings.vault_path, source, relative)
            drop_entries(
                settings.vault_path, prune_empty_folders(settings.vault_path, folder.parent)
            )
        await _carry_todos(settings, source, relative, folder=True)

    return Folder(path=relative)


async def _carry_todos(settings: Settings, source: str, target: str, *, folder: bool) -> None:
    """The todos of what moved follow it, so their note opens and their project lane holds.

    With no database there is no store to follow, and the move stands without it.
    """
    try:
        async with db.session() as session:
            writes = Writes(session, "move", datetime.now(ZoneInfo(settings.timezone)).date())
            await follow_move(writes, source, target, folder=folder)
            await writes.done()
            await session.commit()
    except HTTPException as refused:
        if refused.status_code != HTTP_503_SERVICE_UNAVAILABLE:
            raise


class MovePreview(BaseModel):
    """What a move would rewrite, asked before it is made."""

    rewrites: list[str]
    """Every file whose text the move changes, by the path it has today, sorted."""


@router.get("/api/move-preview")
async def preview_move(
    source: str, target: str, settings: Annotated[Settings, Depends(get_settings)]
) -> MovePreview:
    """Which files moving `source` to `target` would rewrite, and nothing written."""
    async with vault_write():
        note = resolve_note(settings.vault_path, source)
        found = note or resolve_folder(settings.vault_path, source)
        if found is None:
            raise HTTPException(status_code=404, detail="Nothing is there")

        resolve = resolve_path if note else resolve_folder_path
        landing = resolve(settings.vault_path, target)
        if landing is None or (note is None and landing.is_relative_to(found)):
            raise HTTPException(status_code=400, detail="The vault will not take that path")

        old = relative_path(settings.vault_path, found)
        new = relative_path(settings.vault_path, landing)
        rewrites = set(await plan_move(settings.vault_path, old, new, folder=note is None))
        index = carries(settings.vault_path, old, new)

    return MovePreview(rewrites=sorted(rewrites | ({index} if index else set())))


@router.delete("/api/files/{path:path}")
async def delete_file(
    path: str, settings: Annotated[Settings, Depends(get_settings)]
) -> TrashEntry:
    """Take one note out of the vault, and hold it in the trash."""
    async with vault_write():
        note = resolve_note(settings.vault_path, path)
        if note is None:
            raise HTTPException(status_code=404, detail="No such note")

        relative = relative_path(settings.vault_path, note)

        return TrashEntry.of(await move_to_trash(settings.vault_path, note, relative))


@router.delete("/api/folders/{path:path}")
async def delete_folder(
    path: str, settings: Annotated[Settings, Depends(get_settings)]
) -> TrashEntry:
    """Take one folder out of the vault, and every note under it with it, as one trash entry."""
    async with vault_write():
        folder = resolve_folder(settings.vault_path, path)
        if folder is None:
            raise HTTPException(status_code=404, detail="No such folder")

        relative = relative_path(settings.vault_path, folder)

        return TrashEntry.of(await move_to_trash(settings.vault_path, folder, relative))


@router.get("/api/trash")
async def read_trash(settings: Annotated[Settings, Depends(get_settings)]) -> list[TrashEntry]:
    """Everything the trash is holding, newest first, read off the entry names in `.trash`."""
    return [TrashEntry.of(found) for found in list_trash(settings.vault_path)]


@router.patch("/api/trash/{entry:path}")
async def restore_entry(
    entry: str, settings: Annotated[Settings, Depends(get_settings)]
) -> Restored:
    """Put one entry back where it was deleted from, the place its own name records."""
    async with vault_write():
        found = resolve_entry(settings.vault_path, entry)
        if found is None:
            raise HTTPException(status_code=404, detail="No such entry")

        target = resolve_folder_path(settings.vault_path, found.path)
        if target is None:
            raise HTTPException(status_code=400, detail="The vault will not take that path")
        if target.exists():
            raise HTTPException(status_code=409, detail="Something is already there")

        await restore(settings.vault_path, found)

    return Restored(path=found.path)
