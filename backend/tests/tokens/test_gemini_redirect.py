"""The one Gemini callback `KASTEN_GEMINI_REDIRECT` lets a sign-in code go to."""

from typing import TYPE_CHECKING

import pytest

from backend.tests.test_agent_oauth import code_from, consent, exchange, grants
from kasten_backend.config import get_settings

if TYPE_CHECKING:
    from pathlib import Path

    from httpx import AsyncClient

GEMINI = "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-abc123"


async def test_the_configured_gemini_callback_gets_a_token(
    client: AsyncClient, agent_vault: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("KASTEN_GEMINI_REDIRECT", GEMINI)
    get_settings.cache_clear()

    page = await client.get("/api/oauth/authorize", params={"redirect_uri": GEMINI})
    code = await code_from(client, redirect_uri=GEMINI)
    granted = await client.post("/agent/oauth/token", data=exchange(code, redirect_uri=GEMINI))

    assert page.status_code == 200
    assert granted.status_code == 200
    assert grants() == ["oauth-redirect.googleusercontent.com"]


@pytest.mark.parametrize(
    ("configured", "asked"),
    [("", GEMINI), (GEMINI, GEMINI + "4"), (GEMINI, GEMINI[:-1]), ("", "")],
    ids=["unset", "longer", "another-id", "both-empty"],
)
async def test_any_other_gemini_callback_is_refused(
    client: AsyncClient,
    agent_vault: Path,
    monkeypatch: pytest.MonkeyPatch,
    configured: str,
    asked: str,
) -> None:
    # Every Google account's connectors share this host, so a near match is a stranger's.
    monkeypatch.setenv("KASTEN_GEMINI_REDIRECT", configured)
    get_settings.cache_clear()

    response = await client.post(
        "/api/oauth/authorize", data=consent(redirect_uri=asked), follow_redirects=False
    )

    assert response.status_code == 400
    assert "location" not in response.headers
