---
type: How-to Guide
title: Connect an agent
description: Mint, list and revoke a token, then point Claude Code, codex, claude.ai, chatgpt.com, Gemini, another MCP client or curl at the vault, or install the skill where MCP is off.
tags: [agent, mcp, tokens, oauth, claude]
status: stable
---

# Connect an agent

An agent on another machine reaches the vault through `/agent/`, with a token
and nothing else. A client that can send a header is given one. claude.ai,
chatgpt.com and Gemini cannot, so they go through an OAuth flow that hands them the same
kind of token. What either grants, and what neither does, is
[The agent boundary](/explanation/the-agent-boundary.md).

`notes.example.com` below stands for your own host, the `KASTEN_DOMAIN` of
[the self-host stack](/how-to/self-host-kasten.md).

## Before you start

The server needs three things. The self-host stack does all three; on another
setup, check them.

* `/agent/*` and `/.well-known/*` reach the backend with no login gate in front,
  and every other route stays behind it.
  [Reverse-proxy routes](/reference/reverse-proxy-routes.md) lists them.
* [`KASTEN_AGENT_HOST`](/reference/configuration.md#kasten_agent_host) is the
  bare hostname the world uses, `notes.example.com`, with no scheme, port or
  slash. The self-host stack copies it from `KASTEN_DOMAIN`.
* [`KASTEN_TOKENS_PATH`](/reference/configuration.md#kasten_tokens_path) names a
  file in a directory mounted from the host, or every redeploy forgets the
  tokens. The self-host stack keeps it at `data/agent/tokens.json`.

## Mint, list and revoke a token

In the browser:

1. Open `https://notes.example.com/tokens`. It has no key and no menu entry;
   type the URL.
2. Type a name for the machine or job that will hold it, `laptop` or `nightly`,
   and press **Mint**.
3. Copy the secret. It is shown once and never again: the vault keeps only the
   digest, so you replace a lost secret rather than find it.

The same screen lists every token by name, the date it was made and when it was
last used. Under a fresh secret it
shows the `claude mcp add` line with the secret and this host filled in; if
Claude Code is the client, that line is the whole of the next section. Each row
has a **Revoke** button, which asks once and takes effect on the next request
the token makes.

With curl, call the three routes the screen calls. They sit under `/api/`, so
they need the login. Behind basic auth, give curl your user name and it asks
for the password:

```sh
curl -u you -X POST -H 'content-type: application/json' \
  -d '{"name": "laptop"}' https://notes.example.com/api/tokens
curl -u you https://notes.example.com/api/tokens
curl -u you -X DELETE https://notes.example.com/api/tokens/laptop
```

Behind Tailscale, drop `-u you`: a machine in the tailnet needs no login.
Behind oauth2-proxy, curl has no session. Open the terminal pane in kasten and
send the same requests to the backend from there, which needs no login:

```sh
curl -X POST -H 'content-type: application/json' \
  -d '{"name": "laptop"}' "$KASTEN_API/api/tokens"
```

A mint answers `201` with the secret, a name already taken `409`, and a revoke
of a name the store does not hold `404`. The shapes are in
[HTTP API](/reference/http-api/system.md#get-apitokens).

## What kasten records

Every request a token makes under `/agent/`, except the sign-in under
`/agent/oauth/`, writes one row to the `token_action` table in Postgres: the
time, the token's name, the client's address, the MCP tool or the HTTP method
and path, the note path the request named, the status, and the outcome. The outcome is `ok`, or `error` when the status is `400` or worse or a
tool reports a failure, or `revoked` when the token has been revoked.

The client's address is the `Cf-Connecting-Ip` header when one is sent, else the
last hop of `X-Forwarded-For`, else the address that connected. It is the address
Caddy saw. A caller inside the server can set those headers, so an address from
there proves nothing. The path, the note and the tool are each cut to 1024
characters.

A row never holds a secret, a token value, a query string or a note's
contents. Rows older than 90 days are deleted. A row is never written to a file
or to the vault, so no agent reading notes can search them.

A revoked token's rows stay for those 90 days. They show in the actions list of a
token later minted under the same name, such as a reconnect through OAuth, marked
`revoked`. `/tokens` lists live tokens only.

Open `/tokens` to read them. Each token shows its last use, and a token unused
for 30 days is marked. Last use counts only the live token's own requests, so a
token minted under a used name starts with none. Open a token for its recent
actions, newest first, up to 50. The self-host stack runs no Postgres, so it
records nothing, logs one warning per agent request, and no token shows a last
use.

## Claude Code

An `http` server with the token in a header:

```sh
claude mcp add --transport http kasten https://notes.example.com/agent/mcp \
  --header "Authorization: Bearer kasten_xxxxxxxx"
```

Check it with `/mcp` inside Claude Code. The tools are `list_notes`,
`read_note`, `search_notes`, `search_meaning`, `query_graph`, `save_note`,
`append_note`, `dump` and `save_file`. `read_guide` hands back how the vault is
filed, and `list_skills` and `read_skill` read the Claude Code skills in the
vault, which no tool writes. `search_notes` also finds lines in the vault's pdf,
epub and html files, and answers each with the place it sits. `search_meaning`
ranks the notes by meaning and words together, and with `like` finds the notes
like one note. Claude Code reads a server's instructions at the handshake, so
it holds that text already and those
instructions tell it to skip the call.

`save_file` takes a public URL, because a tool call cannot carry a file, or the
text of an HTML page as `content`. To file a [file of any kind the vault takes](/reference/agent-api/routes.md#post-agentfilespath)
from your own disk, Claude Code sends the bytes with curl instead: install the plugin and set the two variables as in
[Claude Code where MCP is off](#claude-code-where-mcp-is-off). The skill loads
for an upload even with the MCP server connected.

## codex

In `~/.codex/config.toml`, with the secret in the environment rather than in the
file:

```toml
[mcp_servers.kasten]
url = "https://notes.example.com/agent/mcp"
bearer_token_env_var = "KASTEN_TOKEN"
```

Then `export KASTEN_TOKEN=kasten_xxxxxxxx` where codex will see it.

## Claude Desktop

Claude Desktop speaks stdio, not HTTP, so it needs the `mcp-remote` bridge in
front. In its `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "kasten": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "https://notes.example.com/agent/mcp",
        "--header",
        "Authorization: Bearer kasten_xxxxxxxx"
      ]
    }
  }
}
```

The bridge supplies the header, which is the thing Desktop itself cannot send.

## Other MCP clients

Any client that speaks MCP over streamable HTTP and can send a header works the
way Claude Code does: the URL is `https://notes.example.com/agent/mcp`, the
header is `Authorization: Bearer <secret>`, and every request is a `POST`.

Do not expect such a client to sign in through OAuth. kasten sends a code only
to the claude.ai, claude.com and chatgpt.com callbacks and your own Gemini one,
[listed in the Agent API](/reference/agent-api/oauth.md#get-and-post-apioauthauthorize),
and it has no endpoint for a client to register itself. A client that offers
a sign-in button fails there; give it a token instead.

## curl

The REST routes are the same eleven capabilities and need no MCP client at all.
Every shape is in [the Agent API](/reference/agent-api.md). Write a space in
a path as `%20`.

```sh
export KASTEN_TOKEN=kasten_xxxxxxxx
export KASTEN_AGENT=https://notes.example.com/agent

curl -s -H "Authorization: Bearer $KASTEN_TOKEN" "$KASTEN_AGENT/notes"
curl -s -H "Authorization: Bearer $KASTEN_TOKEN" "$KASTEN_AGENT/search?q=forking"
curl -s -H "Authorization: Bearer $KASTEN_TOKEN" "$KASTEN_AGENT/search/meaning?q=forking"
curl -s -G -H "Authorization: Bearer $KASTEN_TOKEN" \
  --data-urlencode 'q=?paper supports [[GraphRAG]]' "$KASTEN_AGENT/graph"
curl -s -H "Authorization: Bearer $KASTEN_TOKEN" "$KASTEN_AGENT/notes/reading/borges.md"
curl -s -H "Authorization: Bearer $KASTEN_TOKEN" "$KASTEN_AGENT/skills"

curl -s -X POST -H "Authorization: Bearer $KASTEN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"text": "A line to file."}' \
  "$KASTEN_AGENT/notes/reading/borges.md/append"

curl -s -X POST -H "Authorization: Bearer $KASTEN_TOKEN" \
  -H 'content-type: application/json' \
  -d "{\"text\": \"answer Jonas\", \"date\": \"$(date +%F)\"}" \
  "$KASTEN_AGENT/dump"

curl -s -X POST -H "Authorization: Bearer $KASTEN_TOKEN" \
  --data-binary @ddia.pdf "$KASTEN_AGENT/files/reading/ddia.pdf"
```

The routes describe themselves, so an agent that lands with a token and no
documentation can read the shapes off the schema:

```sh
curl -s -H "Authorization: Bearer $KASTEN_TOKEN" "$KASTEN_AGENT/openapi.json"
```

That document names the agent routes and nothing else. The one at the root
describes the browser's API and is behind the login gate.

An append needs no digest. A whole-note save does: read the note first and
present the `sha` that read returned, not a digest of the text you are sending.
[What a digest is of](/reference/agent-api/routes.md#what-a-digest-is-of-and-why-it-is-never-the-digest-of-what-you-sent)
says why those two differ.

## Claude Code where MCP is off

Some machines run Claude Code with MCP servers turned off by policy. The
`kasten` plugin in this repository gives it the same eleven capabilities as a
skill that drives the curl routes above, so no MCP client is involved.

Add this repository as a marketplace and install the plugin, inside Claude Code:

```
/plugin marketplace add pgoell/kasten
/plugin install kasten@kasten
```

Mint a token named for the machine, `work-laptop`, and set both variables in
`~/.claude/settings.json`:

```json
{
  "env": {
    "KASTEN_TOKEN": "kasten_xxxxxxxx",
    "KASTEN_AGENT": "https://notes.example.com/agent"
  }
}
```

`KASTEN_AGENT` ends in `/agent`, with no slash after it. Claude Code hands its
`env` to every command it runs, so this works in whatever shell the machine
has. A shell profile works too, when Claude Code starts from that shell.

The skill loads when a request names kasten, the vault or your notes, or by
hand as `/kasten:vault`. It carries the rules the MCP server's instructions
carry, and reads `reading-this-vault.md` before its first write for the same
reason.

It needs curl 8.3 or newer, which `curl --version` shows. `--variable` and its
`:url` and `:json` functions are what encode a path holding spaces and escape a
note's body, so the machine needs no `jq` and no Python.

The plugin carries no version number. Claude Code reads the commit instead, so
every merge to `main` counts as a new version, and
`/plugin marketplace update kasten` fetches it.

## claude.ai and chatgpt.com

Neither has a field for a header, so neither can be given a token. Both instead
find an authorization server and send you through it, and kasten carries one for
this. What it issues is an ordinary row in the same store, so you revoke the
connector's token at `/tokens` beside every other one.

On top of [Before you start](#before-you-start), these two need:

* A host the internet can reach on port 443. Their servers fetch kasten from
  outside, so the Tailscale gate rules them out. The issuer is
  `https://notes.example.com` with no port, so a stack on another port fails
  the flow.
* A login gate that works in a browser tab, which basic auth and oauth2-proxy
  both do. The consent page sits behind it.

**claude.ai**: Settings, Connectors, Add custom connector. The URL is
`https://notes.example.com/agent/mcp`. Leave the OAuth Client ID and Client
Secret fields empty. The same connector reaches Claude Desktop and the phone,
which is the reason to prefer it to the `mcp-remote` bridge above.

**chatgpt.com**: turn on Developer mode under Settings, Security and login, then
add the server at `https://chatgpt.com/plugins`. Same URL. Developer mode wants
a Plus, Pro, Business, Enterprise or Education account, and works on the web
only.

Both then open a kasten page, `/api/oauth/authorize`, with one button on it. The
login gate asks who you are first if you have no session, so the button is the
whole of the consent. Pressing it hands the product a token named for its
callback host, `claude.ai`, `claude.com` or `chatgpt.com`, which is what `/tokens` lists and what `jj log`
records against every note that arrives that way.

The page refuses a press that did not come from itself. A `403` there means the
browser said the request came from another site, which an extension or a
privacy tool that rewrites headers can also cause; press the button on the page
itself, in a plain tab.

Connecting a second time replaces that token rather than adding one. The old one
stops working on the next request.

Either product files a [file of any kind the vault takes](/reference/agent-api/routes.md#post-agentfilespath) with `save_file`, which takes a
public URL and has the server download it. An HTML page it writes goes in as `content`, the
page's text. A file attached to the chat has no
URL, and the model sees only its text, so it cannot be filed this way. Save it
from the browser instead.

## Gemini

Gemini signs in the same way and needs the same two things as
[claude.ai and chatgpt.com](#claudeai-and-chatgptcom), plus one setting: Google
gives each connector a callback bound to your account, so kasten has to be told
yours.

1. In the Gemini web app, add a custom app with the URL
   `https://notes.example.com/agent/mcp`. Leave the client ID and secret empty.
2. Gemini opens a kasten page that answers `400`. Copy the `redirect_uri` value
   out of its address, up to the next `&`, with any `%3A` written as `:` and
   `%2F` as `/`.
3. Set [`KASTEN_GEMINI_REDIRECT`](/reference/configuration.md#kasten_gemini_redirect)
   to it and recreate the backend container.
4. Connect again in Gemini, and press the button on the kasten page.

`/tokens` lists the token as `oauth-redirect.googleusercontent.com`. If a later
connect answers `400` again, compare the decoded `redirect_uri` with the
setting.

Google decides who gets custom apps:
[its help page](https://support.google.com/gemini/answer/17209137) lists the
conditions.

## When it does not work

| What you see | What it means |
| --- | --- |
| `401` | The token is wrong or revoked, or the header is not `Authorization: Bearer …` |
| `421` on `/agent/mcp` | The request's `Host` is not the one `KASTEN_AGENT_HOST` names: the MCP SDK refuses it as DNS rebinding. Set the variable to the bare hostname clients use |
| `403` on `/agent/mcp` with a valid token | The client sent an `Origin` the SDK does not accept. Only your own host, claude.ai, claude.com and chatgpt.com pass |
| `405` on `/agent/mcp` | Something sent a `GET` or `DELETE`. The endpoint takes `POST` |
| `409` on a save | The note changed since you read it. Read it again and present the new `sha` |
| `413` | A note write would leave more than 1MiB on disk, or a file is over 100MiB |
| `400` `That file is not what its name says` | The bytes are not the format the suffix names. A URL that answers with a login page does this |
| A sign-in page or a `401` from the gate on `/agent/*` or `/.well-known/*` | The proxy gates a route it must leave open. See [Reverse-proxy routes](/reference/reverse-proxy-routes.md) |
| A connector fails at once, with no consent page | The issuer does not match. Check that `curl https://notes.example.com/.well-known/oauth-authorization-server` names `https://notes.example.com` exactly |
| `403` after pressing Connect | The consent `POST` looked cross-site. See above |
| `400` instead of the consent page | The client's callback is not one kasten sends codes to. Only claude.ai, claude.com, chatgpt.com and the one in `KASTEN_GEMINI_REDIRECT` are |
| `option --variable: is unknown` from the skill | curl is older than 8.3 |
| Every token gone after an upgrade | `KASTEN_TOKENS_PATH` is not on a host mount. Mount its directory and mint again |
| A mint that fails with a `500` | The token file itself is bind-mounted rather than its directory. Mount the directory |
| A connector that will not save, with no request in the proxy's log | Something in front of the proxy, a CDN or firewall, refused it. Read its logs for the host |
| `Couldn't register` in a connector dialog | The client wanted to register itself. kasten has no registration endpoint, so leave the Client ID field empty |
| A connector that connects and then finds no tools | The token is minted but the tool call was refused. Read `docker compose logs backend` for the `401` or the `403` |

## Related

* [Agent API](/reference/agent-api.md): every route, every shape and the digest rules
* [The agent boundary](/explanation/the-agent-boundary.md): what a token grants and what it never will
* [Security model](/explanation/security-model.md): what the gate covers and what the backend checks itself
* [Configuration](/reference/configuration.md): `KASTEN_TOKENS_PATH` and `KASTEN_AGENT_HOST`
* [Back up and restore](/how-to/back-up-and-restore.md): the token file is one of the three things to keep
